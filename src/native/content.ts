import * as vscode from "vscode";
import path from "node:path";
import { route } from "../host/gitlog";
import { run } from "../host/process";
import type { Repo, Repos } from "./repos";
import { Lru, posix } from "./util";

export const SCHEME = "cwgit";
/**
 * A file at a revision: a commit SHA, `HEAD`, `:` for the index, `""` for "no file" (one side of
 * an addition or deletion), or `WORKTREE` for a submodule's checked-out commit.
 */
export interface GitRef {
  root: string;
  /** Path relative to `root`, `/`-separated. */
  path: string;
  ref: string;
}
export function gitUri(ref: GitRef) {
  const file = path.join(ref.root, ref.path);
  const label = ref.ref && /^[0-9a-f]{40,64}$/.test(ref.ref) ? ref.ref.slice(0, 8) : ref.ref;
  return vscode.Uri.from({
    scheme: SCHEME,
    // The path keeps the real file name, so language and file icon follow it.
    path: posix(file),
    query: JSON.stringify(ref),
    fragment: label,
  });
}
export function parseGitUri(uri: vscode.Uri): GitRef {
  return JSON.parse(uri.query) as GitRef;
}

/** Serves file contents at a revision; immutable revisions are cached in memory. */
export class GitContent implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private cache = new Lru<string, string>(400);
  private emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  /** Open documents whose content depends on HEAD or the index, refreshed as the repository moves. */
  private live = new Map<string, vscode.Uri>();
  private subs: vscode.Disposable[] = [];
  constructor(private repos: Repos) {
    this.subs.push(
      this.emitter,
      repos.onDidChange(({ repo }) => {
        for (const uri of this.live.values())
          if (parseGitUri(uri).root === repo.root) this.emitter.fire(uri);
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (doc.uri.scheme === SCHEME) this.live.delete(doc.uri.toString());
      }),
    );
  }
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const ref = parseGitUri(uri);
    if (!ref.ref) return "";
    const repo = this.repos.of(path.join(ref.root, ref.path));
    if (!repo) return "";
    const immutable = /^[0-9a-f]{40,64}$/.test(ref.ref);
    if (!immutable) this.live.set(uri.toString(), uri);
    const key = `${ref.root}\0${ref.ref}\0${ref.path}`;
    if (immutable) {
      const hit = this.cache.get(key);
      if (hit !== undefined) return hit;
    }
    const text = await read(repo, ref).catch(() => "");
    if (immutable) this.cache.set(key, text);
    return text;
  }
  dispose() {
    for (const s of this.subs) s.dispose();
  }
}

async function read(repo: Repo, ref: GitRef): Promise<string> {
  const subs = repo.snapshot?.submodules ?? (await repo.git.allSubmodules()).map((s) => s.path);
  const base = path.relative(repo.root, ref.root);
  const full = posix(path.join(base, ref.path));
  const at = route(repo.root, full, subs);
  const git = (args: string[]) =>
    run("git", ["--no-optional-locks", ...args], at.dir, {
      maxBytes: 12 * 1024 * 1024,
      env: { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    });
  // A submodule itself: show its recorded commit, as `git diff` does.
  if (at.gitlink) {
    if (ref.ref === "WORKTREE") {
      const sha = (await run("git", ["rev-parse", "HEAD"], path.join(at.dir, at.file))).toString().trim();
      return `Subproject commit ${sha}\n`;
    }
    const listing = (await git(["ls-tree", ref.ref, "--", at.file])).toString();
    const sha = /^160000 commit ([0-9a-f]+)/m.exec(listing)?.[1];
    return sha ? `Subproject commit ${sha}\n` : "";
  }
  // In a submodule, HEAD means the submodule's HEAD; a commit SHA belongs to the repository it was read from.
  const out = await git(["cat-file", "blob", `${ref.ref === ":" ? "" : ref.ref}:${at.file}`]);
  if (out.subarray(0, 8000).includes(0)) return "(binary file)";
  return out.toString("utf8");
}
