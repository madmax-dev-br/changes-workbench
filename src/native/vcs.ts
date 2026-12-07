import * as vscode from "vscode";
import fs from "node:fs/promises";
import path from "node:path";
import type { Operation } from "../host/git";
import { hasConflictMarkers, mergedText, resultEdits, smartMerge } from "../host/merge";
import { run } from "../host/process";
import type { Change } from "../shared";
import { gitUri } from "./content";
import type { Repo, Repos } from "./repos";
import { debounce, errorMessage, safe } from "./util";

/** Network operations wait for the remote; local ones never take this long. */
const REMOTE = 5 * 60_000;
const AUTH = /could not read (?:Username|Password)|terminal prompts disabled|Authentication failed|Permission denied \(publickey|Host key verification failed|passphrase/i;

const OPERATION: Record<Operation, { name: string; abort: string[]; conclude: string[]; concludeName: string }> = {
  merge: { name: "Merge", abort: ["merge", "--abort"], conclude: ["commit", "--no-edit"], concludeName: "Conclude Merge" },
  rebase: { name: "Rebase", abort: ["rebase", "--abort"], conclude: ["rebase", "--continue"], concludeName: "Continue Rebase" },
  "cherry-pick": { name: "Cherry-pick", abort: ["cherry-pick", "--abort"], conclude: ["cherry-pick", "--continue"], concludeName: "Continue Cherry-pick" },
  revert: { name: "Revert", abort: ["revert", "--abort"], conclude: ["revert", "--continue"], concludeName: "Continue Revert" },
};
export const operationName = (op: Operation) => OPERATION[op].name;

/** A conflicted file of a repository, as the Changes view and the commands pass it around. */
export interface ConflictRef {
  repo: Repo;
  change: Change;
}
/** Both sides changed the file (`UU`, `AA`): the merge window applies; otherwise one side deleted it. */
const mergeable = (c: Change) => c.index + c.worktree === "UU" || c.index + c.worktree === "AA";
const describe = (c: Change) =>
  ({ UU: "both modified", AA: "both added", DU: "deleted by you", UD: "deleted by them", AU: "added by you", UA: "added by them", DD: "both deleted" })[c.index + c.worktree] ??
  "conflict";
export const conflictDescription = describe;
/** The result file of a merge editor tab (its tab input carries base, input1, input2 and result). */
const mergeResult = (tab?: vscode.Tab): vscode.Uri | undefined => {
  const input = tab?.input as { input1?: unknown; input2?: unknown; result?: unknown } | undefined;
  return input?.input1 && input.input2 && input.result instanceof vscode.Uri ? input.result : undefined;
};

/**
 * Android Studio's VCS actions: Update Project (fetch, then merge or rebase), Merge…, Fetch and
 * Push, plus conflicts: the merge window (VS Code's own three-way merge editor), Accept Yours /
 * Theirs, and "Resolve simple conflicts", the magic wand.
 */
export class Vcs implements vscode.Disposable {
  private subs: vscode.Disposable[] = [];
  /** Pull and Push in the status bar, with the incoming and outgoing commits of the active repository. */
  private pullStatus = vscode.window.createStatusBarItem("changesWorkbench.pull", vscode.StatusBarAlignment.Left, 9999.2);
  private pushStatus = vscode.window.createStatusBarItem("changesWorkbench.push", vscode.StatusBarAlignment.Left, 9999.1);
  constructor(private repos: Repos) {
    this.pullStatus.name = "Pull (Update Project)";
    this.pushStatus.name = "Push";
    this.pullStatus.command = "changesWorkbench.git.update";
    this.pushStatus.command = "changesWorkbench.git.push";
    const counts = debounce(() => void this.showCounts(), 300);
    const timer = setInterval(counts, 60_000);
    this.subs.push(
      this.pullStatus,
      this.pushStatus,
      { dispose: () => clearInterval(timer) },
      repos.onDidChange(counts),
      repos.onDidChangeRepos(counts),
      vscode.window.onDidChangeActiveTextEditor(counts),
      vscode.window.onDidChangeWindowState((w) => w.focused && counts()),
    );
    counts();
    const cmd = (id: string, fn: (...args: any[]) => unknown) => vscode.commands.registerCommand(id, safe(fn));
    this.subs.push(
      cmd("changesWorkbench.git.update", () => this.update()),
      cmd("changesWorkbench.git.fetch", () => this.fetch()),
      cmd("changesWorkbench.git.push", () => this.push()),
      cmd("changesWorkbench.git.merge", (node?: { repo?: Repo }) => this.mergeBranch(node?.repo)),
      cmd("changesWorkbench.git.abort", (node?: { repo?: Repo }) => this.abort(node?.repo)),
      cmd("changesWorkbench.git.conclude", (node?: { repo?: Repo }) => this.conclude(node?.repo)),
      cmd("changesWorkbench.conflicts.merge", (node?: ConflictRef) => this.openMerge(node)),
      cmd("changesWorkbench.conflicts.acceptYours", (node?: ConflictRef, nodes?: ConflictRef[]) => this.accept("ours", nodes?.length ? nodes : node)),
      cmd("changesWorkbench.conflicts.acceptTheirs", (node?: ConflictRef, nodes?: ConflictRef[]) => this.accept("theirs", nodes?.length ? nodes : node)),
      cmd("changesWorkbench.conflicts.resolveSimple", (node?: { repo?: Repo; change?: Change }) => this.resolveSimple(node)),
      cmd("changesWorkbench.conflicts.markResolved", () => this.markResolved()),
    );
  }

  // ── Running Git ────────────────────────────────────────────────────────────────────────────
  private git(repo: Repo, args: string[], timeout = 60_000, env?: NodeJS.ProcessEnv) {
    return repo.exec(args, { timeout, env: { GIT_EDITOR: "true", ...env } }).then((b) => b.toString());
  }
  /** Runs Git where a file lives, so files of submodules go to their own repository. */
  private gitAt(file: string, args: string[]) {
    return run("git", ["--literal-pathspecs", ...args], path.dirname(file), { timeout: 60_000, env: { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" } }).then((b) => b.toString());
  }
  /** Offers the same command in a terminal when the remote asks for credentials. */
  private async remoteFailed(repo: Repo, e: unknown, command: string) {
    const message = errorMessage(e);
    if (AUTH.test(message)) {
      const pick = await vscode.window.showErrorMessage(`${repo.name}: the remote asked for credentials. ${message.split("\n")[0]}`, "Run in Terminal");
      if (pick) {
        const terminal = vscode.window.createTerminal({ name: `git · ${repo.name}`, cwd: repo.root });
        terminal.show();
        terminal.sendText(command);
      }
      return true;
    }
    return false;
  }
  private async pickRepo(title: string): Promise<Repo | undefined> {
    const repos = await this.repos.all();
    if (repos.length <= 1) return repos[0];
    const active = await this.repos.active();
    const pick = await vscode.window.showQuickPick(
      repos.map((r) => ({ label: r.name, description: r.snapshot?.branch, detail: r.root, repo: r, picked: r === active })),
      { title },
    );
    return pick?.repo;
  }
  private async upstream(repo: Repo) {
    return (await this.git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).catch(() => "")).trim();
  }
  private async head(repo: Repo) {
    return (await this.git(repo, ["rev-parse", "HEAD"]).catch(() => "")).trim();
  }
  private async conflicts(repo: Repo) {
    const snapshot = await repo.read(true);
    return snapshot.changes.filter((c) => c.status === "U");
  }

  private async showCounts() {
    const repo = await this.repos.active();
    if (!repo) {
      this.pullStatus.hide();
      this.pushStatus.hide();
      return;
    }
    const upstream = await this.upstream(repo);
    let ahead = 0,
      behind = 0;
    if (upstream)
      [ahead, behind] = (await this.git(repo, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]).catch(() => "0 0")).trim().split(/\s+/).map(Number);
    const where = this.repos.known().length > 1 ? `${repo.name} · ` : "";
    this.pullStatus.text = behind ? `$(arrow-down) ${behind}` : "$(arrow-down)";
    this.pullStatus.tooltip = upstream
      ? `Pull (Update Project) · ${where}${behind ? `${behind} incoming commit${behind === 1 ? "" : "s"} from ${upstream}` : `up to date with ${upstream} as of the last fetch`}`
      : `Pull (Update Project) · ${where}no tracked branch`;
    this.pushStatus.text = ahead ? `$(arrow-up) ${ahead}` : "$(arrow-up)";
    this.pushStatus.tooltip = upstream
      ? `Push · ${where}${ahead ? `${ahead} outgoing commit${ahead === 1 ? "" : "s"} to ${upstream}` : "nothing to push"}`
      : `Push · ${where}branch not published yet`;
    this.pullStatus.show();
    this.pushStatus.show();
  }

  // ── Update Project, Fetch, Push ───────────────────────────────────────────────────────────
  /** IntelliJ's Update Project (⌘T): fetch, then merge or rebase every repository onto its tracked branch. */
  private async update() {
    const repos = await this.repos.all();
    if (!repos.length) return;
    const method = vscode.workspace.getConfiguration("changesWorkbench.git").get<"merge" | "rebase">("updateMethod", "merge");
    const results: { repo: Repo; before: string; after: string; note: string }[] = [];
    const conflicted: Repo[] = [];
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Update Project", cancellable: false },
      async (progress) => {
        for (const repo of repos) {
          if (repo.snapshot?.operation) {
            results.push({ repo, before: "", after: "", note: `${operationName(repo.snapshot.operation)} in progress: finish or abort it first` });
            continue;
          }
          progress.report({ message: `${repo.name}: fetching…` });
          try {
            await this.git(repo, ["fetch", "--prune"], REMOTE);
          } catch (e) {
            if (await this.remoteFailed(repo, e, "git pull")) continue;
            throw new Error(`${repo.name}: ${errorMessage(e)}`);
          }
          const upstream = await this.upstream(repo);
          if (!upstream) {
            results.push({ repo, before: "", after: "", note: "no tracked branch" });
            continue;
          }
          const behind = Number((await this.git(repo, ["rev-list", "--count", "HEAD..@{u}"])).trim());
          if (!behind) {
            results.push({ repo, before: "", after: "", note: "up to date" });
            continue;
          }
          progress.report({ message: `${repo.name}: ${method === "rebase" ? "rebasing onto" : "merging"} ${upstream}…` });
          const before = await this.head(repo);
          try {
            await this.git(repo, method === "rebase" ? ["rebase", "--autostash", "@{u}"] : ["merge", "--no-edit", "--autostash", "@{u}"], REMOTE);
          } catch (e) {
            if ((await this.conflicts(repo)).length) {
              conflicted.push(repo);
              continue;
            }
            throw new Error(`${repo.name}: ${errorMessage(e)}`);
          }
          await this.updateSubmodules(repo, before);
          results.push({ repo, before, after: await this.head(repo), note: "" });
        }
      },
    );
    for (const r of repos) r.markStale();
    void this.showCounts();
    if (conflicted.length) return this.showConflicts(conflicted[0]);
    const updated = results.filter((r) => r.after && r.after !== r.before);
    const many = repos.length > 1;
    if (!updated.length) {
      const notes = results.filter((r) => r.note && r.note !== "up to date");
      void vscode.window.showInformationMessage(
        notes.length ? `Update Project: ${notes.map((r) => `${r.repo.name}: ${r.note}`).join(" · ")}` : "Already up to date: no new commits.",
      );
      return;
    }
    const summaries = await Promise.all(
      updated.map(async (u) => ({
        ...u,
        files: await this.changedFiles(u.repo, u.before, u.after),
        commits: Number((await this.git(u.repo, ["rev-list", "--count", `${u.before}..${u.after}`])).trim()),
      })),
    );
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const commits = summaries.reduce((n, s) => n + s.commits, 0);
    const files = summaries.reduce((n, s) => n + s.files.length, 0);
    const detail = many ? ` (${summaries.map((s) => `${s.repo.name}: ${s.commits}`).join(", ")})` : "";
    const pick = await vscode.window.showInformationMessage(
      `Pulled ${plural(commits, "commit")}, ${plural(files, "file")} changed${detail}.`,
      "View Changes",
    );
    if (pick) for (const s of summaries) await this.showRange(s.repo, s.before, s.after, s.files, `Updated · ${s.repo.name}`);
  }
  /** After a pull, check out the submodule commits it recorded (as `git pull --recurse-submodules`). */
  private async updateSubmodules(repo: Repo, before: string) {
    const subs = repo.snapshot?.submodules ?? [];
    if (!subs.length || !before) return;
    const moved = (await this.git(repo, ["diff", "--name-only", before, "HEAD"])).split("\n").filter((f) => subs.includes(f));
    if (moved.length) await this.git(repo, ["submodule", "update", "--init", "--recursive", "--", ...moved], REMOTE).catch(() => {});
  }
  private async changedFiles(repo: Repo, before: string, after: string) {
    const out = await this.git(repo, ["diff", "--name-status", "-z", "--no-renames", before, after]);
    const fields = out.split("\0");
    const files: { status: string; path: string }[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) files.push({ status: fields[i], path: fields[i + 1] });
    return files;
  }
  /** What a range of commits changed, in VS Code's multi-file diff. */
  private async showRange(repo: Repo, before: string, after: string, files: { status: string; path: string }[], title: string) {
    if (!files.length) return;
    await vscode.commands.executeCommand(
      "vscode.changes",
      title,
      files.map((f) => [
        vscode.Uri.file(path.join(repo.root, f.path)),
        f.status === "A" ? undefined : gitUri({ root: repo.root, path: f.path, ref: before }),
        f.status === "D" ? undefined : gitUri({ root: repo.root, path: f.path, ref: after }),
      ]),
    );
  }
  private async fetch() {
    const repos = await this.repos.all();
    const lines: string[] = [];
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Fetch" }, async (progress) => {
      for (const repo of repos) {
        progress.report({ message: repo.name });
        try {
          await this.git(repo, ["fetch", "--all", "--prune"], REMOTE);
        } catch (e) {
          if (await this.remoteFailed(repo, e, "git fetch --all --prune")) continue;
          throw new Error(`${repo.name}: ${errorMessage(e)}`);
        }
        if (!(await this.upstream(repo))) continue;
        const [ahead, behind] = (await this.git(repo, ["rev-list", "--left-right", "--count", "HEAD...@{u}"])).trim().split(/\s+/).map(Number);
        if (ahead || behind) lines.push(`${repo.name}: ${behind} incoming, ${ahead} outgoing`);
      }
    });
    for (const r of repos) r.markStale();
    void this.showCounts();
    const pick = await vscode.window.showInformationMessage(lines.length ? `Fetched. ${lines.join(" · ")}` : "Fetched. Nothing incoming.", ...(lines.some((l) => !/: 0 incoming/.test(l)) ? ["Update Project"] : []));
    if (pick) await this.update();
  }
  /** IntelliJ's Push (⇧⌘K): lists the outgoing commits first. */
  private async push() {
    const repo = await this.pickRepo("Push");
    if (!repo) return;
    const snapshot = await repo.read();
    const upstream = await this.upstream(repo);
    const remotes = (await this.git(repo, ["remote"])).split("\n").filter(Boolean);
    if (!upstream && !remotes.length) throw new Error(`${repo.name} has no remote to push to.`);
    const remote = remotes.includes("origin") ? "origin" : remotes[0];
    const target = upstream || `${remote}/${snapshot.branch}`;
    const range = upstream ? "@{u}..HEAD" : (await this.git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/${target}`]).catch(() => "")).trim() ? `${target}..HEAD` : "HEAD";
    const log = (await this.git(repo, ["log", "--format=%h %s", "-n", "50", range])).trim().split("\n").filter(Boolean);
    if (!log.length) {
      void vscode.window.showInformationMessage(`Nothing to push: ${snapshot.branch} is up to date with ${target}.`);
      return;
    }
    const go = await vscode.window.showInformationMessage(
      `Push ${log.length}${log.length === 50 ? "+" : ""} commit${log.length === 1 ? "" : "s"} to ${target}?`,
      { modal: true, detail: log.slice(0, 15).join("\n") + (log.length > 15 ? `\n…and ${log.length - 15} more` : "") },
      "Push",
    );
    if (!go) return;
    const args = upstream ? ["push"] : ["push", "--set-upstream", remote, "HEAD"];
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Pushing to ${target}…` }, () => this.git(repo, args, REMOTE));
    } catch (e) {
      if (await this.remoteFailed(repo, e, `git ${args.join(" ")}`)) return;
      if (/rejected|fetch first|non-fast-forward/i.test(errorMessage(e))) {
        const pick = await vscode.window.showWarningMessage(`Push was rejected: ${target} has commits you don't have. Update the project first.`, "Update Project");
        if (pick) await this.update();
        return;
      }
      throw e;
    }
    repo.markStale();
    void this.showCounts();
    void vscode.window.showInformationMessage(`Pushed ${log.length} commit${log.length === 1 ? "" : "s"} to ${target}.`);
  }

  // ── Merge… ─────────────────────────────────────────────────────────────────────────────────
  /** IntelliJ's Git › Merge…: a branch, local or remote, into the current one. */
  private async mergeBranch(chosen?: Repo) {
    const repo = chosen ?? (await this.pickRepo("Merge into which repository?"));
    if (!repo) return;
    const snapshot = await repo.read();
    if (snapshot.operation) throw new Error(`A ${operationName(snapshot.operation).toLowerCase()} is in progress in ${repo.name}. Finish or abort it first.`);
    const out = await this.git(repo, [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname)%00%(refname:short)%00%(committerdate:relative)%00%(subject)",
      "refs/heads",
      "refs/remotes",
    ]);
    type Item = vscode.QuickPickItem & { ref?: string };
    const local: Item[] = [],
      remote: Item[] = [];
    for (const line of out.split("\n")) {
      const [full, short, when, subject] = line.split("\0");
      if (!full || full.endsWith("/HEAD") || short === snapshot.branch) continue;
      const item = { label: `${full.startsWith("refs/heads/") ? "$(git-branch)" : "$(cloud)"} ${short}`, description: when, detail: subject, ref: short };
      (full.startsWith("refs/heads/") ? local : remote).push(item);
    }
    const sep = (label: string): Item => ({ label, kind: vscode.QuickPickItemKind.Separator });
    const pick = await vscode.window.showQuickPick<Item>(
      [...(local.length ? [sep("Local Branches"), ...local] : []), ...(remote.length ? [sep("Remote Branches"), ...remote] : [])],
      { title: `Merge into ${snapshot.branch}`, placeHolder: "Branch to merge", matchOnDetail: true },
    );
    if (!pick?.ref) return;
    const before = await this.head(repo);
    let output = "";
    try {
      output = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Merging ${pick.ref} into ${snapshot.branch}…` }, () =>
        this.git(repo, ["merge", "--no-edit", "--autostash", pick.ref!], REMOTE),
      );
    } catch (e) {
      if ((await this.conflicts(repo)).length) return this.showConflicts(repo);
      throw e;
    }
    repo.markStale();
    if (/Already up to date/i.test(output)) {
      void vscode.window.showInformationMessage(`${snapshot.branch} already contains ${pick.ref}.`);
      return;
    }
    const after = await this.head(repo);
    const files = await this.changedFiles(repo, before, after);
    const done = await vscode.window.showInformationMessage(
      `Merged ${pick.ref} into ${snapshot.branch}${/Fast-forward/.test(output) ? " (fast-forward)" : ""}: ${files.length} file${files.length === 1 ? "" : "s"} changed.`,
      "View Changes",
    );
    if (done) await this.showRange(repo, before, after, files, `Merged ${pick.ref}`);
  }
  private async operationRepo(repo?: Repo) {
    if (repo?.snapshot?.operation) return repo;
    const repos = (await this.repos.all()).filter((r) => r.snapshot?.operation);
    if (!repos.length) throw new Error("No merge or rebase in progress.");
    return repos.length === 1 ? repos[0] : this.pickRepo("Which repository?");
  }
  private async abort(chosen?: Repo) {
    const repo = await this.operationRepo(chosen);
    const op = repo?.snapshot?.operation;
    if (!repo || !op) return;
    const go = await vscode.window.showWarningMessage(
      `Abort the ${OPERATION[op].name.toLowerCase()} in ${repo.name}?`,
      { modal: true, detail: "Files go back to how they were before it started; conflict resolutions are lost." },
      "Abort",
    );
    if (!go) return;
    await this.git(repo, OPERATION[op].abort);
    await repo.read(true);
  }
  private async conclude(chosen?: Repo) {
    const repo = await this.operationRepo(chosen);
    const op = repo?.snapshot?.operation;
    if (!repo || !op) return;
    if ((await this.conflicts(repo)).length) throw new Error("Resolve the remaining conflicts first.");
    try {
      await this.git(repo, OPERATION[op].conclude, REMOTE);
    } catch (e) {
      // A rebase can stop again on the next commit.
      if ((await this.conflicts(repo)).length) return this.showConflicts(repo);
      throw e;
    }
    const after = await repo.read(true);
    if (after.operation) return this.showConflicts(repo);
    void vscode.window.showInformationMessage(`${OPERATION[op].name} finished on ${after.branch}.`);
  }

  // ── Conflicts ──────────────────────────────────────────────────────────────────────────────
  /** After a merge or update stops: the Changes view, and a way into the first file. */
  private async showConflicts(repo: Repo) {
    const files = await this.conflicts(repo);
    await vscode.commands.executeCommand("changesWorkbench.changes.focus");
    if (!files.length) return;
    const pick = await vscode.window.showWarningMessage(
      `${repo.name}: ${files.length} file${files.length === 1 ? " has" : "s have"} conflicts.`,
      "Resolve Simple Conflicts",
      "Merge…",
    );
    if (pick === "Resolve Simple Conflicts") await this.resolveSimple({ repo });
    else if (pick === "Merge…") await this.openMerge({ repo, change: files[0] });
  }
  /** Names of both sides, as the merge window titles them. */
  private async sides(repo: Repo) {
    const op = repo.snapshot?.operation ?? (await repo.git.operation());
    const dir = await repo.git.gitDir();
    const read = (name: string) => fs.readFile(path.join(dir, name), "utf8").then((t) => t.trim(), () => "");
    const nameOf = async (rev: string) =>
      rev ? (await this.git(repo, ["name-rev", "--name-only", "--exclude=refs/tags/*", rev]).catch(() => "")).trim().replace(/^remotes\//, "") || rev.slice(0, 8) : "";
    const branch = repo.snapshot?.branch ?? "HEAD";
    if (op === "rebase") {
      const sub = (await read("rebase-merge/onto")) ? "rebase-merge" : "rebase-apply";
      const onto = await nameOf(await read(`${sub}/onto`));
      const commit = (await read("REBASE_HEAD")) || (await read(`${sub}/stopped-sha`));
      const subject = commit ? (await this.git(repo, ["log", "-1", "--format=%h %s", commit]).catch(() => "")).trim() : "";
      const head = (await read(`${sub}/head-name`)).replace(/^refs\/heads\//, "");
      return { ours: { title: "Upstream", description: onto }, theirs: { title: "Your commit", description: subject || head } };
    }
    if (op === "cherry-pick" || op === "revert") {
      const sha = await read(op === "cherry-pick" ? "CHERRY_PICK_HEAD" : "REVERT_HEAD");
      const subject = (await this.git(repo, ["log", "-1", "--format=%h %s", sha]).catch(() => "")).trim();
      return { ours: { title: "Yours", description: branch }, theirs: { title: op === "revert" ? "Reverted" : "Cherry-picked", description: subject } };
    }
    const message = await read("MERGE_MSG");
    const theirs = /^Merge (?:remote-tracking )?branch '([^']+)'/.exec(message)?.[1] ?? (await nameOf(await read("MERGE_HEAD")));
    return { ours: { title: "Yours", description: branch }, theirs: { title: "Theirs", description: theirs } };
  }
  /** The file's conflict, from a tree node, a URI or the active editor. */
  private async resolveRef(node?: ConflictRef | vscode.Uri): Promise<ConflictRef | undefined> {
    if (node && "change" in node && node.change) return node;
    const uri = node instanceof vscode.Uri ? node : vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme !== "file") return;
    const repo = this.repos.of(uri.fsPath);
    if (!repo) return;
    const rel = path.relative(repo.root, uri.fsPath).split(path.sep).join("/");
    const change = (await this.conflicts(repo)).find((c) => c.path === rel);
    return change && { repo, change };
  }
  /** The merge window: yours on the left, theirs on the right, the result below. */
  private async openMerge(node?: ConflictRef) {
    const ref = await this.resolveRef(node);
    if (!ref) {
      void vscode.window.showInformationMessage("Pick a file with conflicts in Changes.");
      return;
    }
    const { repo, change } = ref;
    const file = path.join(repo.root, change.path);
    const sides = await this.sides(repo);
    if (!mergeable(change)) {
      const yours = change.index === "D" ? "Delete the file (yours)" : "Keep yours";
      const theirs = change.worktree === "D" ? "Delete the file (theirs)" : "Take theirs";
      const pick = await vscode.window.showQuickPick([{ label: yours, side: "ours" as const }, { label: theirs, side: "theirs" as const }], {
        title: `${path.basename(change.path)}: ${describe(change)}`,
        placeHolder: `${sides.ours.title}: ${sides.ours.description} · ${sides.theirs.title}: ${sides.theirs.description}`,
      });
      if (pick) await this.accept(pick.side, ref);
      return;
    }
    const at = (stage: number) => gitUri({ root: repo.root, path: change.path, ref: `:${stage}` });
    const output = vscode.Uri.file(file);
    try {
      await vscode.commands.executeCommand("_open.mergeEditor", {
        base: at(1),
        input1: { uri: at(2), title: sides.ours.title, description: sides.ours.description, detail: describe(change) },
        input2: { uri: at(3), title: sides.theirs.title, description: sides.theirs.description },
        output,
      });
    } catch {
      // Editors without the three-way merge editor: Git's own command, then the file with its markers.
      await vscode.commands.executeCommand("git.openMergeEditor", output).then(undefined, () => vscode.window.showTextDocument(output));
    }
  }
  /** Accept Yours / Accept Theirs: one side for the whole file, then mark it resolved. */
  private async accept(side: "ours" | "theirs", nodes?: ConflictRef | ConflictRef[]) {
    const list = Array.isArray(nodes) ? nodes : nodes ? [nodes] : [];
    if (!list.length) {
      const ref = await this.resolveRef();
      if (ref) list.push(ref);
    }
    for (const { repo, change } of list.filter((n) => n.change?.status === "U")) {
      const file = path.join(repo.root, change.path);
      const name = path.basename(file);
      // In a rebase "ours" is the branch being rebased onto; Git's words, not the person's.
      const deleted = side === "ours" ? change.index === "D" : change.worktree === "D";
      if (deleted) await this.gitAt(file, ["rm", "--quiet", "--", name]);
      else {
        await this.gitAt(file, ["checkout", `--${side}`, "--", name]);
        await this.gitAt(file, ["add", "--", name]);
      }
      await this.closeMergeEditors(file);
      repo.markStale();
      await repo.read(true);
    }
  }
  private async closeMergeEditors(file: string) {
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => mergeResult(t)?.fsPath === file);
    if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
  }
  private async stages(file: string) {
    const name = path.basename(file);
    const show = (n: number) =>
      run("git", ["show", `:${n}:./${name}`], path.dirname(file), { maxBytes: 16 * 1024 * 1024, env: { LC_ALL: "C" } }).then(
        (b) => b,
        () => Buffer.alloc(0),
      );
    const [base, ours, theirs] = await Promise.all([show(1), show(2), show(3)]);
    const binary = [base, ours, theirs].some((b) => b.subarray(0, 8000).includes(0));
    return binary ? undefined : { base: base.toString("utf8"), ours: ours.toString("utf8"), theirs: theirs.toString("utf8") };
  }
  /**
   * The magic wand. In the merge window it fills in the conflicts it can; on files or a group it
   * resolves every file whose conflicts are all simple, and leaves the rest for the merge window.
   */
  private async resolveSimple(node?: { repo?: Repo; change?: Change }) {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const inEditor = mergeResult(tab);
    if (!node && inEditor) return this.resolveInMergeEditor(inEditor);
    const repo = node?.repo ?? (await this.operationRepo().catch(() => undefined)) ?? (await this.repos.active());
    if (!repo) return;
    const all = await this.conflicts(repo);
    const files = node?.change ? all.filter((c) => c.path === node.change!.path) : all;
    let resolved = 0,
      simple = 0;
    const left: Change[] = [];
    for (const change of files) {
      const file = path.join(repo.root, change.path);
      const stages = mergeable(change) ? await this.stages(file) : undefined;
      const result = stages && smartMerge(stages.base, stages.ours, stages.theirs);
      if (!result || result.resolved < result.total) {
        left.push(change);
        continue;
      }
      await fs.writeFile(file, mergedText(result));
      await this.gitAt(file, ["add", "--", path.basename(file)]);
      await this.closeMergeEditors(file);
      resolved++;
      simple += result.total;
    }
    await repo.read(true);
    const summary = resolved
      ? `Resolved ${resolved} file${resolved === 1 ? "" : "s"} (${simple} simple conflict${simple === 1 ? "" : "s"}).`
      : "No file had only simple conflicts.";
    if (!left.length) {
      void vscode.window.showInformationMessage(`${summary} No conflicts left.`, ...(repo.snapshot?.operation ? [OPERATION[repo.snapshot.operation].concludeName] : [])).then((p) => {
        if (p) void vscode.commands.executeCommand("changesWorkbench.git.conclude", { repo });
      });
      return;
    }
    const pick = await vscode.window.showInformationMessage(`${summary} ${left.length} file${left.length === 1 ? " needs" : "s need"} the merge window.`, "Merge…");
    if (pick) await this.openMerge({ repo, change: left[0] });
  }
  private async resolveInMergeEditor(result: vscode.Uri) {
    const stages = await this.stages(result.fsPath);
    if (!stages) throw new Error("Binary files can't be merged here.");
    const merge = smartMerge(stages.base, stages.ours, stages.theirs);
    const doc = await vscode.workspace.openTextDocument(result);
    // The merge window replaces Git's markers with its own result a moment after it opens.
    if (hasConflictMarkers(doc.getText()))
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, 3000);
        const sub = vscode.workspace.onDidChangeTextDocument((e) => {
          if (e.document === doc && !hasConflictMarkers(doc.getText())) done();
        });
        function done() {
          clearTimeout(timer);
          sub.dispose();
          resolve();
        }
      });
    const edits = resultEdits(merge, doc.getText());
    if (edits.length) {
      const edit = new vscode.WorkspaceEdit();
      for (const e of edits)
        edit.replace(result, new vscode.Range(e.start, 0, e.end, 0), e.text);
      await vscode.workspace.applyEdit(edit);
    }
    const how = [...new Set(merge.chunks.flatMap((c) => (c.kind === "conflict" && c.how ? [c.how] : [])))].join(", ");
    void vscode.window.showInformationMessage(
      merge.total === 0
        ? "No conflicts: the changes don't overlap."
        : edits.length
          ? `Resolved ${edits.length} of ${merge.total} conflict${merge.total === 1 ? "" : "s"} (${how}).${edits.length < merge.total ? " The rest need you." : ""}`
          : merge.resolved
            ? "The simple conflicts were already resolved."
            : "None of the conflicts is simple: pick a side or edit the result.",
    );
  }
  /** Saves the merge window's result and marks the file resolved. */
  private async markResolved() {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const uri = mergeResult(tab) ?? vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme !== "file") return;
    const doc = await vscode.workspace.openTextDocument(uri);
    if (hasConflictMarkers(doc.getText())) {
      const go = await vscode.window.showWarningMessage(`${path.basename(uri.fsPath)} still has conflict markers.`, { modal: true }, "Mark Resolved Anyway");
      if (!go) return;
    }
    await doc.save();
    await this.gitAt(uri.fsPath, ["add", "--", path.basename(uri.fsPath)]);
    await this.closeMergeEditors(uri.fsPath);
    const repo = this.repos.of(uri.fsPath);
    if (!repo) return;
    const left = await this.conflicts(repo);
    if (left.length) {
      const pick = await vscode.window.showInformationMessage(`${left.length} file${left.length === 1 ? "" : "s"} with conflicts left.`, "Merge Next");
      if (pick) await this.openMerge({ repo, change: left[0] });
    } else if (repo.snapshot?.operation) {
      const name = OPERATION[repo.snapshot.operation].concludeName;
      const pick = await vscode.window.showInformationMessage("All conflicts are resolved.", name);
      if (pick) await this.conclude(repo);
    }
  }
  dispose() {
    for (const s of this.subs) s.dispose();
  }
}
