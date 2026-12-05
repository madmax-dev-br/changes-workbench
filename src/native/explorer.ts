import * as vscode from "vscode";
import path from "node:path";
import type { Change } from "../shared";
import type { Repos } from "./repos";

const COLORS: Record<string, string> = {
  M: "gitDecoration.modifiedResourceForeground",
  A: "gitDecoration.addedResourceForeground",
  D: "gitDecoration.deletedResourceForeground",
  R: "gitDecoration.renamedResourceForeground",
  U: "gitDecoration.conflictingResourceForeground",
  "?": "gitDecoration.untrackedResourceForeground",
};
const NAMES: Record<string, string> = {
  M: "Modified",
  A: "Added",
  D: "Deleted",
  R: "Renamed",
  U: "Merge conflict",
  "?": "Unversioned",
};

/**
 * Changed files colored in the Explorer (and editor tabs), with their folders colored too, as in
 * IntelliJ. Submodule files included. When VS Code's Git extension already decorates, only the
 * color is added, so badges are not shown twice.
 */
export class ExplorerDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private emitter = new vscode.EventEmitter<vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private status = new Map<string, Change>();
  private subs: vscode.Disposable[] = [];
  constructor(private repos: Repos) {
    this.subs.push(
      this.emitter,
      vscode.window.registerFileDecorationProvider(this),
      repos.onDidChange(() => this.update()),
      // The Explorer is always there: keep its colors current even with the Changes view closed.
      repos.onDidGoStale((repo) => this.enabled() && void repo.read()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("changesWorkbench.explorerColors") || e.affectsConfiguration("git.decorations.enabled")) {
          this.update();
          this.emitter.fire(undefined);
        }
      }),
    );
    // Shown from the last known state at once, then read fresh shortly after startup.
    this.update();
    setTimeout(() => {
      if (this.enabled()) void repos.all().then((all) => all.forEach((r) => void r.read()));
    }, 1500);
  }
  private enabled() {
    return vscode.workspace.getConfiguration("changesWorkbench").get("explorerColors", true);
  }
  private gitBadges() {
    return (
      vscode.extensions.getExtension("vscode.git")?.isActive === true &&
      vscode.workspace.getConfiguration("git").get("enabled", true) &&
      vscode.workspace.getConfiguration("git.decorations").get("enabled", true)
    );
  }
  private update() {
    const next = new Map<string, Change>();
    if (this.enabled())
      for (const repo of this.repos.known())
        for (const c of repo.snapshot?.changes ?? []) next.set(vscode.Uri.file(path.join(repo.root, c.path)).toString(), c);
    const touched = new Set([...this.status.keys(), ...next.keys()]);
    const changed = [...touched].filter((k) => this.status.get(k)?.status !== next.get(k)?.status);
    this.status = next;
    if (changed.length) this.emitter.fire(changed.map((k) => vscode.Uri.parse(k)));
  }
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== "file") return;
    const c = this.status.get(uri.toString());
    if (!c) return;
    const badge = this.gitBadges() ? undefined : c.status === "?" ? "U" : c.status;
    return {
      color: new vscode.ThemeColor(COLORS[c.status]),
      badge,
      tooltip: NAMES[c.status],
      // Parent folders take the color, as in IntelliJ's project tree.
      propagate: c.status !== "D",
    };
  }
  dispose() {
    for (const s of this.subs) s.dispose();
  }
}
