import * as vscode from "vscode";
import fs from "node:fs/promises";
import path from "node:path";
import { GitService, inside, type Buffers, type Operation } from "../host/git";
import { run } from "../host/process";
import type { Change } from "../shared";
import { debounce, posix } from "./util";

export interface RepoSnapshot {
  root: string;
  name: string;
  branch: string;
  head: string;
  changes: Change[];
  /** Initialized submodules, nested ones included, relative to the root. */
  submodules: string[];
  /** A merge or rebase waiting for conflicts to be resolved, or to be concluded. */
  operation?: Operation;
}

/** Folders whose churn (build output, IDE files) never changes what Git reports. */
const NOISE = new Set([
  "build",
  ".gradle",
  "node_modules",
  ".idea",
  "out",
  "target",
  ".cxx",
  ".kotlin",
  ".externalNativeBuild",
  "dist",
]);
const GIT_FILES = new Set(["HEAD", "index", "packed-refs", "MERGE_HEAD", "ORIG_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]);

/** One repository: its Git service and the last status read, refreshed only when someone looks. */
export class Repo implements vscode.Disposable {
  readonly git: GitService;
  snapshot?: RepoSnapshot;
  private stale = true;
  private loading?: Promise<RepoSnapshot>;
  private again = false;
  private watchers: vscode.Disposable[] = [];
  private readonly emitter = new vscode.EventEmitter<{
    head: boolean;
  }>();
  /** Fires after a refresh; `head` is true when the branch or HEAD commit moved. */
  readonly onDidChange = this.emitter.event;
  /** Watchers say something changed; listeners decide whether a refresh is worth it now. */
  private readonly staleEmitter = new vscode.EventEmitter<void>();
  readonly onDidGoStale = this.staleEmitter.event;

  constructor(
    readonly root: string,
    buffers: () => Buffers,
    private memento: vscode.Memento,
  ) {
    this.git = new GitService(root, buffers);
    const cached = memento.get<RepoSnapshot>(`repo:${root}`);
    if (cached?.root === root) this.snapshot = cached;
    const touched = debounce(() => {
      this.stale = true;
      this.staleEmitter.fire();
    }, 300);
    const work = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, "**/*"),
    );
    const onWork = (uri: vscode.Uri) => {
      const rel = posix(path.relative(root, uri.fsPath));
      const parts = rel.split("/");
      if (parts[0] === ".git") {
        const name = parts.at(-1)!;
        if (parts[1] === "objects" || parts.includes("logs")) return;
        if (GIT_FILES.has(name) || parts.includes("refs") || parts[1] === "rebase-merge" || parts[1] === "rebase-apply") touched();
        return;
      }
      if (parts.some((p) => NOISE.has(p))) return;
      touched();
    };
    work.onDidChange(onWork);
    work.onDidCreate(onWork);
    work.onDidDelete(onWork);
    this.watchers.push(work, this.emitter, this.staleEmitter);
  }
  get name() {
    return path.basename(this.root);
  }
  get isStale() {
    return this.stale || !this.snapshot;
  }
  markStale() {
    this.stale = true;
    this.staleEmitter.fire();
  }
  /** The current status; reads Git only when something changed since the last read. */
  async read(force = false): Promise<RepoSnapshot> {
    if (!force && !this.stale && this.snapshot) return this.snapshot;
    if (this.loading) {
      this.again = true;
      return this.loading;
    }
    this.stale = false;
    this.loading = (async () => {
      try {
        const [branch, head, changes, subs, operation] = await Promise.all([
          this.git.branch(),
          this.git.head(),
          this.git.changes("all"),
          this.git.allSubmodules().catch(() => []),
          this.git.operation().catch(() => undefined),
        ]);
        const previous = this.snapshot;
        const snapshot: RepoSnapshot = {
          root: this.root,
          name: this.name,
          branch,
          head,
          changes,
          submodules: subs.map((s) => s.path),
          ...(operation && { operation }),
        };
        this.snapshot = snapshot;
        const headMoved =
          !previous ||
          previous.head !== head ||
          previous.branch !== branch ||
          previous.operation !== operation;
        void this.memento.update(`repo:${this.root}`, snapshot);
        this.emitter.fire({ head: headMoved });
        return snapshot;
      } finally {
        this.loading = undefined;
      }
    })();
    const result = await this.loading;
    if (this.again) {
      this.again = false;
      this.stale = true;
      return this.read();
    }
    return result;
  }
  /** Run Git in this repository (or the submodule that owns `file`). */
  exec(args: string[], options: Parameters<GitService["git"]>[1] = {}) {
    return this.git.git(args, options);
  }
  dispose() {
    for (const d of this.watchers) d.dispose();
  }
}

/** The repositories of the open folders, discovered lazily and shared by every view. */
export class Repos implements vscode.Disposable {
  private repos = new Map<string, Repo>();
  private discovery?: Promise<Repo[]>;
  private dirty = new Set<string>();
  private disposables: vscode.Disposable[] = [];
  private readonly added = new vscode.EventEmitter<void>();
  readonly onDidChangeRepos = this.added.event;
  private readonly changed = new vscode.EventEmitter<{
    repo: Repo;
    head: boolean;
  }>();
  /** Any repository finished a refresh. */
  readonly onDidChange = this.changed.event;
  private readonly staled = new vscode.EventEmitter<Repo>();
  readonly onDidGoStale = this.staled.event;

  constructor(private memento: vscode.Memento) {
    for (const doc of vscode.workspace.textDocuments)
      if (doc.isDirty && doc.uri.scheme === "file") this.dirty.add(doc.uri.fsPath);
    this.disposables.push(
      this.added,
      this.changed,
      this.staled,
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.discovery = undefined;
        void this.all();
      }),
      // Unsaved edits count as changes, as in IntelliJ; only a flip of the dirty flag matters.
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.scheme !== "file") return;
        const file = e.document.uri.fsPath;
        if (e.document.isDirty === this.dirty.has(file)) return;
        if (e.document.isDirty) this.dirty.add(file);
        else this.dirty.delete(file);
        this.of(file)?.markStale();
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (this.dirty.delete(doc.uri.fsPath)) this.of(doc.uri.fsPath)?.markStale();
      }),
    );
  }
  private buffers = (): Buffers =>
    new Map([...this.dirty].map((f) => [f, { text: "", version: 0 }]));

  /** Every repository: each open folder's, and Git repositories directly inside it. */
  all(): Promise<Repo[]> {
    this.discovery ??= (async () => {
      const roots = new Set<string>();
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        if (folder.uri.scheme !== "file") continue;
        const dir = folder.uri.fsPath;
        const top = await run("git", ["rev-parse", "--show-toplevel"], dir, {
          timeout: 5000,
        })
          .then((b) => path.resolve(b.toString().trim()))
          .catch(() => "");
        // Git reports the real path (/private/var/… on macOS); editors use the folder's own path.
        const real = await fs.realpath(dir).catch(() => dir);
        if (top) roots.add(top === real ? dir : path.relative(real, top).startsWith("..") ? top : path.join(dir, path.relative(real, top)));
        else
          for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
            if (entry.isDirectory() && !entry.name.startsWith("."))
              await fs
                .stat(path.join(dir, entry.name, ".git"))
                .then(() => roots.add(path.join(dir, entry.name)))
                .catch(() => {});
      }
      for (const [root, repo] of this.repos)
        if (!roots.has(root)) {
          repo.dispose();
          this.repos.delete(root);
        }
      for (const root of roots)
        if (!this.repos.has(root)) {
          const repo = new Repo(root, this.buffers, this.memento);
          repo.onDidChange((e) => this.changed.fire({ repo, ...e }));
          repo.onDidGoStale(() => this.staled.fire(repo));
          this.repos.set(root, repo);
        }
      this.added.fire();
      return [...this.repos.values()].sort((a, b) => a.root.localeCompare(b.root));
    })();
    return this.discovery;
  }
  /** Known repositories without waiting for discovery. */
  known() {
    return [...this.repos.values()];
  }
  /** The repository that holds a file (the outer one for a submodule's file: it routes). */
  of(file: string) {
    return [...this.repos.values()]
      .filter((r) => inside(r.root, file))
      .sort((a, b) => b.root.length - a.root.length)[0];
  }
  /** The repository of the active editor, else the one last chosen, else the first. */
  async active(): Promise<Repo | undefined> {
    const repos = await this.all();
    const editor = vscode.window.activeTextEditor?.document.uri;
    const file = editor?.scheme === "file" ? editor.fsPath : undefined;
    const chosen = this.memento.get<string>("activeRepo");
    return (
      (file && this.of(file)) ||
      repos.find((r) => r.root === chosen) ||
      repos[0]
    );
  }
  choose(repo: Repo) {
    void this.memento.update("activeRepo", repo.root);
  }
  dispose() {
    for (const r of this.repos.values()) r.dispose();
    for (const d of this.disposables) d.dispose();
  }
}
