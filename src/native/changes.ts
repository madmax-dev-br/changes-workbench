import * as vscode from "vscode";
import path from "node:path";
import type { Change } from "../shared";
import { gitUri } from "./content";
import type { Navigator, NavEntry } from "./nav";
import { STATUS_NAME as STATUS, statusColor } from "./colors";
import type { Repo, Repos } from "./repos";
import { safe } from "./util";
import { conflictDescription, operationName } from "./vcs";

export const CHANGE_SCHEME = "cwchange";
/** A tree resource: keeps the file name (for icons) and carries the status (for colors). */
const resource = (file: string, status: string) =>
  vscode.Uri.file(file).with({ scheme: CHANGE_SCHEME, query: status });

type Node =
  | { kind: "repo"; repo: Repo }
  | { kind: "group"; repo: Repo; group: "conflicts" | "changes" | "unversioned"; changes: Change[] }
  | {
      kind: "folder";
      repo: Repo;
      group: string;
      path: string;
      label: string;
      submodule: boolean;
      children: Node[];
    }
  | { kind: "file"; repo: Repo; change: Change; label?: string };

/** The diff of one change: HEAD on the left, the editable working file (unsaved edits included) on the right. */
export function changeEntry(repo: Repo, change: Change): NavEntry {
  const file = path.join(repo.root, change.path);
  const added = change.status === "A" || change.status === "?";
  const deleted = change.status === "D";
  const left = gitUri({
    root: repo.root,
    path: change.oldPath ?? change.path,
    ref: added ? "" : "HEAD",
  });
  const right = deleted
    ? gitUri({ root: repo.root, path: change.path, ref: "" })
    : change.submodule
      ? gitUri({ root: repo.root, path: change.path, ref: "WORKTREE" })
      : vscode.Uri.file(file);
  const name = change.submodule ? `${path.basename(change.path)} (submodule commit)` : path.basename(change.path);
  return {
    key: right.toString(),
    open: (preview) =>
      change.status === "U"
        ? vscode.window.showTextDocument(vscode.Uri.file(file), { preview })
        : vscode.commands.executeCommand(
            "vscode.diff",
            left,
            right,
            `${name} (${added ? "new" : deleted ? "deleted" : "HEAD ↔ Local"})`,
            { preview },
          ),
  };
}

/** Local changes, IntelliJ style: folders, submodules as folders, and unversioned files apart. */
export class ChangesView implements vscode.TreeDataProvider<Node>, vscode.FileDecorationProvider, vscode.Disposable {
  private emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private decoEmitter = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.decoEmitter.event;
  readonly view: vscode.TreeView<Node>;
  private subs: vscode.Disposable[] = [];
  private flat: boolean;

  constructor(
    private repos: Repos,
    private nav: Navigator,
    private memento: vscode.Memento,
  ) {
    this.flat = memento.get("changes.flat", false);
    this.view = vscode.window.createTreeView("changesWorkbench.changes", {
      treeDataProvider: this,
      showCollapseAll: true,
      canSelectMany: true,
    });
    void vscode.commands.executeCommand("setContext", "changesWorkbench.changesFlat", this.flat);
    const refreshIfVisible = (repo?: Repo) => {
      if (this.view.visible) void (repo ? repo.read() : this.readAll());
    };
    this.subs.push(
      this.view,
      this.emitter,
      this.decoEmitter,
      vscode.window.registerFileDecorationProvider(this),
      this.view.onDidChangeVisibility(() => refreshIfVisible()),
      repos.onDidGoStale((repo) => refreshIfVisible(repo)),
      repos.onDidChange(() => this.render()),
      repos.onDidChangeRepos(() => this.render()),
      vscode.commands.registerCommand("changesWorkbench.changes.refresh", safe(() => this.readAll(true))),
      vscode.commands.registerCommand("changesWorkbench.changes.flat", () => this.setFlat(true)),
      vscode.commands.registerCommand("changesWorkbench.changes.tree", () => this.setFlat(false)),
      vscode.commands.registerCommand("changesWorkbench.changes.open", safe((node: Node) => this.open(node))),
      vscode.commands.registerCommand(
        "changesWorkbench.changes.openFile",
        safe((node?: Node, nodes?: Node[]) => this.openFiles(nodes?.length ? nodes : node ? [node] : this.view.selection)),
      ),
      vscode.commands.registerCommand("changesWorkbench.changes.showAll", safe((node?: Node) => this.showAll(node))),
      vscode.commands.registerCommand("changesWorkbench.nextFile", safe(() => this.nav.step(1))),
      vscode.commands.registerCommand("changesWorkbench.previousFile", safe(() => this.nav.step(-1))),
      vscode.commands.registerCommand("changesWorkbench.changes.copyPath", (node: Node) => {
        if (node.kind === "file") void vscode.env.clipboard.writeText(node.change.path);
        else if (node.kind === "folder") void vscode.env.clipboard.writeText(node.path);
      }),
    );
    this.render();
  }
  private async readAll(force = false) {
    await Promise.all((await this.repos.all()).map((r) => r.read(force)));
  }
  private setFlat(flat: boolean) {
    this.flat = flat;
    void this.memento.update("changes.flat", flat);
    void vscode.commands.executeCommand("setContext", "changesWorkbench.changesFlat", flat);
    this.emitter.fire(undefined);
  }
  private render() {
    const repos = this.repos.known();
    const count = repos.reduce((n, r) => n + (r.snapshot?.changes.length ?? 0), 0);
    this.view.badge = count ? { value: count, tooltip: `${count} changed files` } : undefined;
    this.view.description =
      repos.length === 1 && repos[0].snapshot ? repos[0].snapshot.branch : undefined;
    void vscode.commands.executeCommand("setContext", "changesWorkbench.gitOperation", repos.some((r) => r.snapshot?.operation));
    this.emitter.fire(undefined);
    this.decoEmitter.fire(undefined);
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      const repos = await this.repos.all();
      if (!repos.length) return [];
      // Show what was cached at once; a fresh read follows when it differs.
      for (const r of repos) if (r.isStale && this.view.visible) void r.read();
      if (repos.length > 1) return repos.map((repo) => ({ kind: "repo", repo }));
      return this.groups(repos[0]);
    }
    if (node.kind === "repo") return this.groups(node.repo);
    if (node.kind === "group") return this.build(node.repo, node.group, node.changes);
    if (node.kind === "folder") return node.children;
    return [];
  }
  private groups(repo: Repo): Node[] {
    const changes = repo.snapshot?.changes ?? [];
    const conflicts = changes.filter((c) => c.status === "U");
    const tracked = changes.filter((c) => c.status !== "?" && c.status !== "U");
    const unversioned = changes.filter((c) => c.status === "?");
    const groups: Node[] = [];
    // Android Studio's Conflicts: on top while a merge or rebase waits, with Merge…, the wand and Abort.
    if (conflicts.length || repo.snapshot?.operation) groups.push({ kind: "group", repo, group: "conflicts", changes: conflicts });
    groups.push({ kind: "group", repo, group: "changes", changes: tracked });
    if (unversioned.length) groups.push({ kind: "group", repo, group: "unversioned", changes: unversioned });
    return groups;
  }
  /** Folders (compacted like IntelliJ's "a/b/c"), submodules as folders, files sorted by name. */
  private build(repo: Repo, group: string, changes: Change[]): Node[] {
    if (this.flat)
      return changes
        .slice()
        .sort((a, b) => path.basename(a.path).localeCompare(path.basename(b.path)))
        .map((change) => ({ kind: "file", repo, change }));
    const submodules = new Set(repo.snapshot?.submodules ?? []);
    type Dir = { dirs: Map<string, Dir>; files: Change[]; path: string };
    const top: Dir = { dirs: new Map(), files: [], path: "" };
    for (const change of changes) {
      // A moved submodule is listed inside its own folder, as "Submodule commit".
      const parts = change.path.split("/");
      const dirs = change.submodule ? parts : parts.slice(0, -1);
      let at = top;
      for (const part of dirs) {
        const p = at.path ? `${at.path}/${part}` : part;
        let next = at.dirs.get(part);
        if (!next) at.dirs.set(part, (next = { dirs: new Map(), files: [], path: p }));
        at = next;
      }
      at.files.push(change);
    }
    const convert = (dir: Dir): Node[] => {
      const folders = [...dir.dirs.values()]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((d): Node => {
          let label = path.basename(d.path);
          let cur = d;
          // Merge single-child chains, but never hide a submodule inside a merged label.
          while (
            !submodules.has(cur.path) &&
            cur.files.length === 0 &&
            cur.dirs.size === 1
          ) {
            const only = [...cur.dirs.values()][0];
            label += `/${path.basename(only.path)}`;
            cur = only;
          }
          return {
            kind: "folder",
            repo,
            group,
            path: cur.path,
            label,
            submodule: submodules.has(cur.path),
            children: convert(cur),
          };
        });
      const files = dir.files
        .slice()
        .sort((a, b) => Number(!a.submodule) - Number(!b.submodule) || a.path.localeCompare(b.path))
        .map((change): Node => ({
          kind: "file",
          repo,
          change,
          label: change.submodule ? "Submodule commit" : undefined,
        }));
      return [...folders, ...files];
    };
    return convert(top);
  }
  getParent() {
    return undefined;
  }
  getTreeItem(node: Node): vscode.TreeItem {
    switch (node.kind) {
      case "repo": {
        const s = node.repo.snapshot;
        const item = new vscode.TreeItem(node.repo.name, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `repo:${node.repo.root}`;
        item.iconPath = new vscode.ThemeIcon("repo");
        item.description = s ? `${s.branch} · ${s.changes.length}` : "";
        item.contextValue = "repo";
        return item;
      }
      case "group": {
        if (node.group === "conflicts") {
          const op = node.repo.snapshot?.operation;
          const n = node.changes.length;
          const item = new vscode.TreeItem(
            n ? "Merge Conflicts" : `${op ? operationName(op) : "Merge"} in Progress`,
            n ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
          );
          item.id = `group:${node.repo.root}:conflicts`;
          item.iconPath = new vscode.ThemeIcon(n ? "warning" : "git-merge", new vscode.ThemeColor(n ? "list.warningForeground" : "gitDecoration.modifiedResourceForeground"));
          item.description = n ? `${n} file${n === 1 ? "" : "s"}${op ? ` · ${operationName(op).toLowerCase()}` : ""}` : "all conflicts resolved";
          item.tooltip = n
            ? "Click a file to open the merge window. The wand resolves the simple conflicts of every file."
            : `Every conflict is resolved: ${op === "rebase" ? "continue the rebase" : "conclude the merge"}, or abort it.`;
          item.contextValue = `conflicts.${op ?? "none"}.${n ? "open" : "done"}`;
          return item;
        }
        const label = node.group === "changes" ? "Changes" : "Unversioned Files";
        const item = new vscode.TreeItem(
          label,
          node.group === "changes" ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = `group:${node.repo.root}:${node.group}`;
        item.description = node.changes.length
          ? `${node.changes.length} file${node.changes.length === 1 ? "" : "s"}`
          : "no changes";
        item.contextValue = "group";
        return item;
      }
      case "folder": {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `folder:${node.repo.root}:${node.group}:${node.path}`;
        if (node.submodule) {
          item.iconPath = new vscode.ThemeIcon("repo");
          item.description = "submodule";
        } else {
          item.iconPath = vscode.ThemeIcon.Folder;
          item.resourceUri = vscode.Uri.file(path.join(node.repo.root, node.path));
        }
        item.tooltip = node.path;
        item.contextValue = "folder";
        return item;
      }
      case "file": {
        const c = node.change;
        const file = path.join(node.repo.root, c.path);
        const item = new vscode.TreeItem(resource(file, c.status + (c.dirty ? "*" : "")));
        item.id = `file:${node.repo.root}:${c.status === "?" ? "u" : "c"}:${c.path}`;
        if (node.label) {
          item.label = node.label;
          item.iconPath = new vscode.ThemeIcon("git-commit");
        }
        const dir = path.dirname(c.path);
        const parts: string[] = [];
        if (this.flat && dir !== ".") parts.push(dir);
        if (c.oldPath) parts.push(`← ${path.basename(c.oldPath)}`);
        if (c.dirty) parts.push("unsaved");
        if (c.status === "U") parts.push(conflictDescription(c));
        item.description = parts.join(" · ") || undefined;
        item.tooltip = `${c.path}${c.oldPath ? `\nRenamed from ${c.oldPath}` : ""}\n${STATUS[c.status]}${c.dirty ? " · unsaved" : ""}`;
        item.command = { command: "changesWorkbench.changes.open", title: "Show Diff", arguments: [node] };
        item.contextValue = c.status === "D" || c.submodule ? "change" : "change.file";
        if (c.status === "U") {
          const both = c.index + c.worktree === "UU" || c.index + c.worktree === "AA";
          item.contextValue = both ? "conflict.merge" : "conflict";
          item.command = { command: "changesWorkbench.conflicts.merge", title: "Merge…", arguments: [node] };
        }
        return item;
      }
    }
  }
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== CHANGE_SCHEME) return;
    const status = uri.query[0] as Change["status"];
    return {
      badge: status === "?" ? undefined : status,
      color: statusColor(status),
      tooltip: STATUS[status],
    };
  }
  /** Files of a node in display order, for Alt+Left / Alt+Right. */
  private files(nodes: Node[]): { repo: Repo; change: Change }[] {
    const out: { repo: Repo; change: Change }[] = [];
    const walk = (n: Node) => {
      if (n.kind === "file") out.push(n);
      else if (n.kind === "folder") n.children.forEach(walk);
      else if (n.kind === "group") this.build(n.repo, n.group, n.changes).forEach(walk);
      else this.groups(n.repo).forEach(walk);
    };
    nodes.forEach(walk);
    return out;
  }
  private async open(node: Node) {
    if (node.kind !== "file") return;
    if (node.change.status === "U") return vscode.commands.executeCommand("changesWorkbench.conflicts.merge", node);
    const all = this.files(this.groups(node.repo).filter((g) => g.kind === "group" && g.group === "changes"));
    const list = all.some((f) => f.change === node.change) ? all : [node];
    const entries = list.map((f) => changeEntry(f.repo, f.change));
    await this.nav.open(entries, list.findIndex((f) => f.change === node.change));
  }
  private async openFiles(nodes: readonly Node[]) {
    for (const { repo, change } of this.files([...nodes]))
      if (change.status !== "D" && !change.submodule)
        await vscode.window.showTextDocument(vscode.Uri.file(path.join(repo.root, change.path)), {
          preview: nodes.length === 1,
        });
  }
  /** Every change in one scrolling multi-file diff. */
  private async showAll(node?: Node) {
    const repo = node && "repo" in node ? node.repo : await this.repos.active();
    if (!repo) return;
    const snapshot = await repo.read();
    const files = node && node.kind !== "repo" ? this.files([node]) : snapshot.changes.map((change) => ({ repo, change }));
    if (!files.length) {
      void vscode.window.showInformationMessage("No local changes.");
      return;
    }
    await vscode.commands.executeCommand(
      "vscode.changes",
      `Local Changes · ${repo.name}`,
      files.map(({ change }) => {
        const added = change.status === "A" || change.status === "?";
        const file = vscode.Uri.file(path.join(repo.root, change.path));
        return [
          file,
          added ? undefined : gitUri({ root: repo.root, path: change.oldPath ?? change.path, ref: "HEAD" }),
          change.status === "D" ? undefined : change.submodule ? gitUri({ root: repo.root, path: change.path, ref: "WORKTREE" }) : file,
        ];
      }),
    );
  }
  dispose() {
    for (const s of this.subs) s.dispose();
  }
}

