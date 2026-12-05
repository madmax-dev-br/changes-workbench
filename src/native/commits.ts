import * as vscode from "vscode";
import path from "node:path";
import { GitService } from "../host/git";
import {
  LOG_FORMAT,
  commitFilesArgs,
  parseLog,
  parseNameStatus,
  refLabel,
  type Commit,
  type CommitFile,
} from "../host/gitlog";
import { gitUri } from "./content";
import type { Navigator, NavEntry } from "./nav";
import type { Repos } from "./repos";
import { Lru, ago, longDate, posix, safe } from "./util";

const PAGE = 150;
interface Filter {
  /** Message text (`--grep`, case-insensitive). */
  text?: string;
  author?: string;
  /** File history: a path relative to the log's repository, followed across renames. */
  path?: string;
}
interface Target {
  /** Repository the log is read from: an open repository or one of its submodules. */
  dir: string;
  /** `HEAD`, a branch/tag name, or `--all`. */
  ref: string;
  filter: Filter;
}
type Node =
  | { kind: "commit"; commit: Commit; dir: string }
  | { kind: "file"; commit: Commit; dir: string; file: CommitFile; files: CommitFile[] }
  | { kind: "more" }
  | { kind: "message"; text: string };

const services = new Map<string, GitService>();
export const gitAt = (dir: string) => {
  let s = services.get(dir);
  if (!s) services.set(dir, (s = new GitService(dir)));
  return s;
};
const filesCache = new Lru<string, CommitFile[]>(500);
/** The files a commit changed; commits never change, so this is read once. */
export async function commitFiles(dir: string, commit: Pick<Commit, "sha" | "parents">) {
  const key = `${dir}\0${commit.sha}`;
  const hit = filesCache.get(key);
  if (hit) return hit;
  const out = await gitAt(dir).git(commitFilesArgs(commit), { timeout: 30000 });
  return filesCache.set(key, parseNameStatus(out.toString()));
}
export async function readCommit(dir: string, sha: string): Promise<Commit> {
  const out = await gitAt(dir).git(["log", "-1", `--format=${LOG_FORMAT}`, sha]);
  const commit = parseLog(out.toString())[0];
  if (!commit) throw new Error(`Commit ${sha.slice(0, 8)} not found`);
  return commit;
}
function fileEntry(dir: string, commit: Commit, file: CommitFile): NavEntry {
  const parent = commit.parents[0] ?? "";
  const left = gitUri({
    root: dir,
    path: file.oldPath ?? file.path,
    ref: file.status === "A" ? "" : parent,
  });
  const right = gitUri({ root: dir, path: file.path, ref: file.status === "D" ? "" : commit.sha });
  return {
    key: right.toString(),
    open: (preview) =>
      vscode.commands.executeCommand(
        "vscode.diff",
        left,
        right,
        `${path.basename(file.path)} (${commit.sha.slice(0, 8)})`,
        { preview },
      ),
  };
}
/** A whole commit in VS Code's multi-file diff editor. */
export async function showCommit(dir: string, sha: string, first?: string) {
  const commit = await readCommit(dir, sha);
  const files = await commitFiles(dir, commit);
  const ordered = first ? [...files.filter((f) => f.path === first), ...files.filter((f) => f.path !== first)] : files;
  const parent = commit.parents[0] ?? "";
  await vscode.commands.executeCommand(
    "vscode.changes",
    `${commit.sha.slice(0, 8)} ${commit.subject}`,
    ordered.map((f) => [
      gitUri({ root: dir, path: f.path, ref: commit.sha }),
      f.status === "A" ? undefined : gitUri({ root: dir, path: f.oldPath ?? f.path, ref: parent }),
      f.status === "D" ? undefined : gitUri({ root: dir, path: f.path, ref: commit.sha }),
    ]),
  );
}

/** The Git log: paged, filterable, per branch, and file history; commit contents load on expand. */
export class CommitsView implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<Node>;
  private subs: vscode.Disposable[] = [];
  private target?: Target;
  private commits: Commit[] = [];
  private complete = false;
  private loadedKey = "";
  private loading?: Promise<void>;
  private error = "";

  constructor(
    private repos: Repos,
    private nav: Navigator,
    private memento: vscode.Memento,
  ) {
    this.view = vscode.window.createTreeView("changesWorkbench.commits", {
      treeDataProvider: this,
      showCollapseAll: true,
    });
    this.subs.push(
      this.view,
      this.emitter,
      repos.onDidChange(({ repo, head }) => {
        if (head && this.target && posix(this.target.dir).startsWith(posix(repo.root))) this.invalidate();
      }),
      this.view.onDidChangeVisibility(() => {
        if (this.view.visible && !this.loadedKey) this.emitter.fire(undefined);
      }),
      vscode.commands.registerCommand("changesWorkbench.commits.refresh", () => this.invalidate()),
      vscode.commands.registerCommand("changesWorkbench.commits.more", safe(() => this.more())),
      vscode.commands.registerCommand("changesWorkbench.commits.filter", safe(() => this.askFilter())),
      vscode.commands.registerCommand("changesWorkbench.commits.clearFilter", () => this.setFilter({})),
      vscode.commands.registerCommand("changesWorkbench.commits.branch", safe(() => this.pickBranch())),
      vscode.commands.registerCommand("changesWorkbench.commits.repo", safe(() => this.pickRepo())),
      vscode.commands.registerCommand("changesWorkbench.commits.openFile", safe((n: Node) => this.openDiff(n))),
      vscode.commands.registerCommand(
        "changesWorkbench.commits.showAll",
        safe((n: Node) => n.kind === "commit" && showCommit(n.dir, n.commit.sha)),
      ),
      vscode.commands.registerCommand("changesWorkbench.commits.copySha", (n: Node) => {
        if ("commit" in n) void vscode.env.clipboard.writeText(n.commit.sha);
      }),
      vscode.commands.registerCommand(
        "changesWorkbench.commits.copyMessage",
        safe(async (n: Node) => {
          if (!("commit" in n)) return;
          const body = (await gitAt(n.dir).git(["show", "-s", "--format=%B", n.commit.sha])).toString().trim();
          await vscode.env.clipboard.writeText(body);
        }),
      ),
      vscode.commands.registerCommand(
        "changesWorkbench.commits.openRevision",
        safe(async (n: Node) => {
          if (n.kind !== "file" || n.file.status === "D") return;
          await vscode.window.showTextDocument(gitUri({ root: n.dir, path: n.file.path, ref: n.commit.sha }));
        }),
      ),
      vscode.commands.registerCommand(
        "changesWorkbench.commits.compareLocal",
        safe(async (n: Node) => {
          if (n.kind !== "file") return;
          const local = vscode.Uri.file(path.join(n.dir, n.file.path));
          await vscode.commands.executeCommand(
            "vscode.diff",
            gitUri({ root: n.dir, path: n.file.path, ref: n.commit.sha }),
            local,
            `${path.basename(n.file.path)} (${n.commit.sha.slice(0, 8)} ↔ Local)`,
          );
        }),
      ),
      vscode.commands.registerCommand(
        "changesWorkbench.commits.openLocal",
        safe(async (n: Node) => {
          if (n.kind === "file") await vscode.window.showTextDocument(vscode.Uri.file(path.join(n.dir, n.file.path)));
        }),
      ),
      vscode.commands.registerCommand(
        "changesWorkbench.commits.fileHistory",
        safe((n: Node) => n.kind === "file" && this.history(path.join(n.dir, n.file.path))),
      ),
      vscode.commands.registerCommand(
        "changesWorkbench.fileHistory",
        safe(async (uri?: vscode.Uri) => {
          const file = uri?.scheme === "file" ? uri.fsPath : vscode.window.activeTextEditor?.document.uri.fsPath;
          if (file) await this.history(file);
        }),
      ),
      vscode.commands.registerCommand("changesWorkbench.showCommit", safe((dir: string, sha: string, file?: string) => showCommit(dir, sha, file))),
    );
  }

  /** IntelliJ's Show History: the log of one file, across renames. */
  async history(file: string) {
    await this.repos.all();
    const repo = this.repos.of(file);
    if (!repo) throw new Error("The file is not in a Git repository.");
    const subs = (await repo.read()).submodules;
    const rel = posix(path.relative(repo.root, file));
    const sub = subs.filter((s) => rel.startsWith(`${s}/`)).sort((a, b) => b.length - a.length)[0];
    const dir = sub ? path.join(repo.root, sub) : repo.root;
    this.target = { dir, ref: "HEAD", filter: { path: posix(path.relative(dir, file)) } };
    this.invalidate();
    await vscode.commands.executeCommand("changesWorkbench.commits.focus");
  }
  private setFilter(filter: Filter) {
    if (!this.target) return;
    this.target = { ...this.target, filter };
    this.invalidate();
  }
  private invalidate() {
    this.loadedKey = "";
    this.commits = [];
    this.complete = false;
    this.emitter.fire(undefined);
  }
  private async ensureTarget(): Promise<Target | undefined> {
    if (this.target) return this.target;
    const repo = await this.repos.active();
    if (!repo) return;
    const saved = this.memento.get<Target>(`commits.target:${repo.root}`);
    this.target = saved?.dir ? { ...saved, filter: {} } : { dir: repo.root, ref: "HEAD", filter: {} };
    return this.target;
  }
  private key(t: Target) {
    return JSON.stringify(t);
  }
  private args(t: Target, skip: number) {
    const args = ["log", `--format=${LOG_FORMAT}`, `-n${PAGE}`, `--skip=${skip}`];
    if (t.filter.text) args.push("-i", "-F", `--grep=${t.filter.text}`);
    if (t.filter.author) args.push(`--author=${t.filter.author}`);
    if (t.filter.path) args.push("--follow");
    args.push(t.ref === "--all" ? "--all" : t.ref, "--");
    if (t.filter.path) args.push(t.filter.path);
    return args;
  }
  private async load(t: Target) {
    const key = this.key(t);
    if (this.loadedKey === key) return;
    this.loading ??= (async () => {
      this.error = "";
      // The first page of the plain log is kept between sessions, so the view fills instantly.
      const cacheKey = `log:${t.dir}:${t.ref}`;
      const plain = !t.filter.text && !t.filter.author && !t.filter.path;
      try {
        const out = await gitAt(t.dir).git(this.args(t, 0), { timeout: 60000 });
        this.commits = parseLog(out.toString());
        this.complete = this.commits.length < PAGE;
        if (plain) void this.memento.update(cacheKey, this.commits.slice(0, 60));
      } catch (e) {
        const cached = plain ? this.memento.get<Commit[]>(cacheKey) : undefined;
        this.commits = cached ?? [];
        this.error = /does not have any commits|bad default revision|unknown revision/.test(String(e))
          ? "No commits yet."
          : String(e instanceof Error ? e.message : e).split("\n")[0];
      }
      this.loadedKey = key;
      void this.memento.update(`commits.target:${(await this.repos.active())?.root ?? t.dir}`, { dir: t.dir, ref: t.ref, filter: {} });
    })().finally(() => (this.loading = undefined));
    await this.loading;
  }
  private async more() {
    const t = this.target;
    if (!t || this.complete) return;
    const out = await gitAt(t.dir).git(this.args(t, this.commits.length), { timeout: 60000 });
    const page = parseLog(out.toString());
    this.commits.push(...page);
    this.complete = page.length < PAGE;
    this.emitter.fire(undefined);
  }
  private describe(t: Target) {
    const parts = [path.basename(t.dir), t.ref === "--all" ? "all branches" : t.ref === "HEAD" ? "" : t.ref];
    if (t.filter.path) parts.push(`history: ${path.basename(t.filter.path)}`);
    if (t.filter.text) parts.push(`“${t.filter.text}”`);
    if (t.filter.author) parts.push(`@${t.filter.author}`);
    this.view.description = parts.filter(Boolean).join(" · ");
    void vscode.commands.executeCommand(
      "setContext",
      "changesWorkbench.commitsFiltered",
      Boolean(t.filter.path || t.filter.text || t.filter.author),
    );
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      const t = await this.ensureTarget();
      if (!t) return [{ kind: "message", text: "No Git repository in this window." }];
      this.describe(t);
      // Show the stored first page while Git reads the current one.
      if (this.loadedKey !== this.key(t) && !this.commits.length) {
        const cached = this.memento.get<Commit[]>(`log:${t.dir}:${t.ref}`);
        const plain = !t.filter.text && !t.filter.author && !t.filter.path;
        if (cached?.length && plain) {
          void this.load(t).then(() => this.emitter.fire(undefined));
          return cached.map((commit) => ({ kind: "commit", commit, dir: t.dir }));
        }
      }
      await this.load(t);
      const nodes: Node[] = this.commits.map((commit) => ({ kind: "commit", commit, dir: t.dir }));
      if (this.error) nodes.unshift({ kind: "message", text: this.error });
      else if (!nodes.length) nodes.push({ kind: "message", text: "No matching commits." });
      if (!this.complete && this.commits.length) nodes.push({ kind: "more" });
      return nodes;
    }
    if (node.kind === "commit") {
      const files = await commitFiles(node.dir, node.commit);
      const followed = this.target?.filter.path;
      const sorted = files
        .slice()
        .sort(
          (a, b) =>
            Number(b.path === followed) - Number(a.path === followed) || a.path.localeCompare(b.path),
        );
      if (!sorted.length) return [{ kind: "message", text: node.commit.parents.length > 1 ? "Merge commit (no changes against its first parent)" : "No file changes" }];
      return sorted.map((file) => ({ kind: "file", commit: node.commit, dir: node.dir, file, files: sorted }));
    }
    return [];
  }
  getTreeItem(node: Node): vscode.TreeItem {
    switch (node.kind) {
      case "message": {
        const item = new vscode.TreeItem(node.text);
        item.iconPath = new vscode.ThemeIcon("info");
        return item;
      }
      case "more": {
        const item = new vscode.TreeItem("Load more commits…");
        item.iconPath = new vscode.ThemeIcon("ellipsis");
        item.command = { command: "changesWorkbench.commits.more", title: "Load more" };
        return item;
      }
      case "commit": {
        const c = node.commit;
        const item = new vscode.TreeItem(
          `${refLabel(c.refs)}${c.subject}`,
          vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = `commit:${node.dir}:${c.sha}`;
        item.description = `${c.author}, ${ago(c.time)}`;
        item.iconPath = new vscode.ThemeIcon(
          c.parents.length > 1 ? "git-merge" : c.refs.length ? "git-branch" : "git-commit",
          c.refs.length ? new vscode.ThemeColor("charts.blue") : undefined,
        );
        item.contextValue = "commit";
        return item;
      }
      case "file": {
        const f = node.file;
        const full = path.join(node.dir, f.path);
        const item = new vscode.TreeItem(vscode.Uri.file(full).with({ scheme: "cwchange", query: f.status === "C" ? "A" : f.status }));
        item.id = `cfile:${node.dir}:${node.commit.sha}:${f.path}`;
        const dir = path.dirname(f.path);
        item.description = [dir === "." ? "" : dir, f.oldPath ? `← ${path.basename(f.oldPath)}` : ""].filter(Boolean).join(" · ");
        item.tooltip = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
        item.command = { command: "changesWorkbench.commits.openFile", title: "Show Diff", arguments: [node] };
        item.contextValue = f.status === "D" ? "commitFile.deleted" : "commitFile";
        return item;
      }
    }
  }
  /** The commit's full message and stats, read only when the tooltip is shown. */
  async resolveTreeItem(item: vscode.TreeItem, node: Node) {
    if (node.kind !== "commit") return item;
    const c = node.commit;
    const out = await gitAt(node.dir)
      .git(["show", "-s", "--format=%B", c.sha])
      .then((b) => b.toString().trim())
      .catch(() => c.subject);
    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = { enabledCommands: ["changesWorkbench.showCommit"] };
    md.appendMarkdown(`$(git-commit) \`${c.sha.slice(0, 10)}\` · **${escape(c.author)}** <${escape(c.email)}>\n\n`);
    md.appendMarkdown(`${longDate(c.time)} (${ago(c.time)})\n\n`);
    if (c.refs.length) md.appendMarkdown(`$(git-branch) ${c.refs.map(escape).join(", ")}\n\n`);
    md.appendMarkdown("---\n\n");
    md.appendText(out);
    item.tooltip = md;
    return item;
  }
  private async openDiff(node: Node) {
    if (node.kind !== "file") return;
    const entries = node.files.map((f) => fileEntry(node.dir, node.commit, f));
    await this.nav.open(entries, node.files.indexOf(node.file));
  }
  private async askFilter() {
    const t = await this.ensureTarget();
    if (!t) return;
    const current = [t.filter.text ?? "", t.filter.author ? `@${t.filter.author}` : ""].filter(Boolean).join(" ");
    const value = await vscode.window.showInputBox({
      title: "Filter commits",
      value: current,
      prompt: "Text in the message, @author, or a commit hash. Empty clears the filter.",
      placeHolder: "fix login @maria",
    });
    if (value === undefined) return;
    const authors = [...value.matchAll(/@(\S+)/g)].map((m) => m[1]);
    const text = value.replace(/@\S+/g, "").trim();
    if (/^[0-9a-f]{7,64}$/i.test(text) && !authors.length) {
      const sha = (await gitAt(t.dir).git(["rev-parse", "--verify", `${text}^{commit}`]).catch(() => undefined))?.toString().trim();
      if (sha) return showCommit(t.dir, sha);
    }
    this.setFilter({ ...t.filter, text: text || undefined, author: authors[0] });
  }
  private async pickBranch() {
    const t = await this.ensureTarget();
    if (!t) return;
    const out = await gitAt(t.dir).git([
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)\t%(refname)",
      "refs/heads",
      "refs/remotes",
      "refs/tags",
    ]);
    const refs = out
      .toString()
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"))
      .filter(([short]) => !short.endsWith("/HEAD"));
    const icon = (full: string) => (full.startsWith("refs/tags") ? "tag" : full.startsWith("refs/remotes") ? "cloud" : "git-branch");
    const picked = await vscode.window.showQuickPick(
      [
        { label: "$(target) Current branch (HEAD)", ref: "HEAD" },
        { label: "$(list-tree) All branches", ref: "--all" },
        { label: "", kind: vscode.QuickPickItemKind.Separator, ref: "" },
        ...refs.map(([short, full]) => ({ label: `$(${icon(full)}) ${short}`, ref: short })),
      ],
      { title: "Show the log of", matchOnDescription: true },
    );
    if (!picked?.ref) return;
    this.target = { ...t, ref: picked.ref };
    this.invalidate();
  }
  private async pickRepo() {
    const repos = await this.repos.all();
    const items: (vscode.QuickPickItem & { dir: string })[] = [];
    for (const repo of repos) {
      items.push({ label: `$(repo) ${repo.name}`, description: repo.root, dir: repo.root });
      for (const sub of (await repo.read()).submodules)
        items.push({ label: `$(repo-forked) ${sub}`, description: `submodule of ${repo.name}`, dir: path.join(repo.root, sub) });
    }
    const picked = await vscode.window.showQuickPick(items, { title: "Show the commits of" });
    if (!picked) return;
    const owner = this.repos.of(picked.dir);
    if (owner) this.repos.choose(owner);
    this.target = { dir: picked.dir, ref: "HEAD", filter: {} };
    this.invalidate();
  }
  dispose() {
    for (const s of this.subs) s.dispose();
  }
}
const escape = (s: string) => s.replace(/[\\`*_{}[\]()#+\-.!<>|]/g, "\\$&");
