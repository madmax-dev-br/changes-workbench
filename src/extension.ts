import * as vscode from "vscode";
import { Apps } from "./native/apps";
import { BlameController } from "./native/blame";
import { ChangesView } from "./native/changes";
import { CommitsView } from "./native/commits";
import { GitContent, SCHEME } from "./native/content";
import { Devices } from "./native/devices";
import { Logcat } from "./native/logcat";
import { Network } from "./native/network";
import { ExplorerDecorations } from "./native/explorer";
import { Navigator } from "./native/nav";
import { Navigation } from "./native/navigation";
import { Repos } from "./native/repos";
import { Vcs } from "./native/vcs";

/**
 * Everything is native VS Code UI (trees, diff editor, decorations, debug): nothing to load in a
 * webview, nothing to reload when a view comes back. Git is read only when a view needs it, and
 * what was read last is cached in workspace state so views fill instantly on the next start.
 */
export function activate(context: vscode.ExtensionContext) {
  const state = context.workspaceState;
  const repos = new Repos(state);
  const nav = new Navigator();
  const content = new GitContent(repos);
  const devices = new Devices(state);
  const apps = new Apps(context, repos, devices);
  const logcat = new Logcat(devices, state, () => apps.applicationIds());
  const api = {
    repos,
    changes: new ChangesView(repos, nav, state),
    commits: new CommitsView(repos, nav, state),
    blame: new BlameController(repos),
    devices,
    apps,
    logcat,
    network: new Network(logcat, devices, () => apps.applicationIds()),
    navigation: new Navigation(context),
    explorer: new ExplorerDecorations(repos),
    vcs: new Vcs(repos),
  };
  context.subscriptions.push(
    repos,
    nav,
    content,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, content),
    ...Object.values(api).filter((v) => v !== repos && v !== devices),
    devices,
    vscode.commands.registerCommand("changesWorkbench.open", () =>
      vscode.commands.executeCommand("changesWorkbench.changes.focus"),
    ),
    vscode.commands.registerCommand("changesWorkbench.openCommits", () =>
      vscode.commands.executeCommand("changesWorkbench.commits.focus"),
    ),
  );
  // Used by the integration tests.
  return api;
}

export function deactivate() {}
