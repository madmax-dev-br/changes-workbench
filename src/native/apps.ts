import * as vscode from "vscode";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  androidTargets,
  findAdb,
  forwardJdwp,
  jvmTargets,
  removeForward,
  sourcePaths,
  type DebugTarget,
} from "../host/debug";
import { plan, script, windowsScript, type Plan } from "../host/plan";
import { run as exec } from "../host/process";
import {
  INIT_SCRIPT,
  SYNC_SCRIPT,
  buildCommand,
  defaultVariant,
  gradleSync,
  findMavenProfiles,
  findModules,
  mavenSync,
  mergeProfiles,
  parseAllProfiles,
  installWithVariant,
  loadRuns,
  parseBuildOnly,
  parseVariants,
  readApplicationIds,
  withProfiles,
  withVariant,
  type BuildModule,
  type MavenProfile,
  type RunConfiguration,
} from "../host/runs";
import type { Devices } from "./devices";
import type { Repos } from "./repos";
import { debounce, errorMessage, safe } from "./util";

type Mode = "run" | "debug" | "build";
type Node =
  | { kind: "root"; root: string }
  | { kind: "app"; root: string; run: RunConfiguration }
  | { kind: "more"; root: string; runs: RunConfiguration[] }
  | { kind: "profiles"; root: string; profiles: MavenProfile[] }
  | { kind: "step"; label: string; detail?: string; icon: string; tooltip?: string }
  | { kind: "message"; text: string };
interface Usage {
  count: number;
  last: number;
}
const TYPE_LABEL: Record<string, string> = {
  GradleRunConfiguration: "Gradle",
  MavenRunConfiguration: "Maven",
  ShConfigurationType: "Shell",
  "js.build_tools.npm": "npm",
  PythonConfigurationType: "Python",
  Application: "Application",
  JetRunConfigurationType: "Kotlin",
  SpringBootApplicationConfigurationType: "Spring Boot",
  AndroidRunConfigurationType: "Android App",
  CompoundRunConfigurationType: "Compound",
};
const TYPE_ICON: Record<string, string> = {
  AndroidRunConfigurationType: "device-mobile",
  GradleRunConfiguration: "symbol-property",
  MavenRunConfiguration: "symbol-property",
  ShConfigurationType: "terminal",
  "js.build_tools.npm": "package",
  PythonConfigurationType: "symbol-misc",
  CompoundRunConfigurationType: "layers",
};
const win = process.platform === "win32";

/**
 * IntelliJ run configurations and Android apps: the ones you use most on top, Run / Debug /
 * Build on each, "Before launch" steps executed in order, and the target phone or emulator.
 */
export class Apps implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<Node>;
  private configs = new Map<string, RunConfiguration[]>();
  private loads = new Map<string, Promise<RunConfiguration[]>>();
  private modules = new Map<string, Promise<BuildModule[]>>();
  private executions = new Map<string, vscode.TaskExecution>();
  private variantLoads = new Map<string, Promise<string[]>>();
  private profileLists = new Map<string, Promise<MavenProfile[]>>();
  private filter = "";
  private subs: vscode.Disposable[] = [];
  private runStatus = vscode.window.createStatusBarItem("changesWorkbench.run", vscode.StatusBarAlignment.Left, 100);
  private debugStatus = vscode.window.createStatusBarItem("changesWorkbench.debug", vscode.StatusBarAlignment.Left, 99);
  private variantStatus = vscode.window.createStatusBarItem("changesWorkbench.variant", vscode.StatusBarAlignment.Left, 99.5);
  private profileStatus = vscode.window.createStatusBarItem("changesWorkbench.mavenProfiles", vscode.StatusBarAlignment.Left, 99.5);
  private syncStatus = vscode.window.createStatusBarItem("changesWorkbench.gradleSync", vscode.StatusBarAlignment.Left, 100.5);
  private syncing = false;
  private log = vscode.window.createOutputChannel("Changes Workbench", { log: true });

  constructor(
    private context: vscode.ExtensionContext,
    private repos: Repos,
    private devices: Devices,
  ) {
    this.runStatus.name = "Run configuration";
    this.debugStatus.name = "Debug configuration";
    this.variantStatus.name = "Build variant";
    this.variantStatus.command = "changesWorkbench.selectVariant";
    this.profileStatus.name = "Maven profiles";
    this.profileStatus.command = "changesWorkbench.selectProfiles";
    this.debugStatus.text = "$(debug-alt)";
    this.syncStatus.name = "Sync Project with Gradle Files";
    this.syncStatus.text = "$(sync)";
    this.syncStatus.tooltip = "Sync Project with Gradle Files";
    this.syncStatus.command = "changesWorkbench.sync";
    this.debugStatus.command = "changesWorkbench.debug";
    this.view = vscode.window.createTreeView("changesWorkbench.apps", { treeDataProvider: this });
    const reload = debounce(() => {
      for (const root of this.configs.keys()) void this.load(root, true);
    }, 1500);
    const watcher = vscode.workspace.createFileSystemWatcher(
      "**/{.run/*.xml,.idea/runConfigurations/*.xml,.idea/workspace.xml,build.gradle,build.gradle.kts,settings.gradle,settings.gradle.kts,pom.xml}",
    );
    watcher.onDidChange(reload);
    watcher.onDidCreate(reload);
    watcher.onDidDelete(reload);
    this.subs.push(
      this.view,
      this.emitter,
      this.runStatus,
      this.variantStatus,
      this.profileStatus,
      this.debugStatus,
      this.syncStatus,
      this.log,
      watcher,
      devices.onDidChange(() => this.updateStatus()),
      repos.onDidChangeRepos(() => this.emitter.fire(undefined)),
      vscode.tasks.onDidStartTask((e) => this.track(e.execution, true)),
      vscode.tasks.onDidEndTask((e) => this.track(e.execution, false)),
      vscode.commands.registerCommand("changesWorkbench.run", safe((n?: Node) => this.start("run", n))),
      vscode.commands.registerCommand("changesWorkbench.debug", safe((n?: Node) => this.start("debug", n))),
      vscode.commands.registerCommand("changesWorkbench.build", safe((n?: Node) => this.start("build", n))),
      vscode.commands.registerCommand("changesWorkbench.stop", safe((n?: Node) => this.stop(n))),
      vscode.commands.registerCommand("changesWorkbench.selectRun", safe(() => this.pick())),
      vscode.commands.registerCommand("changesWorkbench.apps.select", safe((n: Node) => this.select(n))),
      vscode.commands.registerCommand("changesWorkbench.selectVariant", safe((n?: Node) => this.pickVariant(n))),
      vscode.commands.registerCommand("changesWorkbench.selectProfiles", safe((n?: Node, ids?: string[]) => this.pickProfiles(n, ids))),
      vscode.commands.registerCommand("changesWorkbench.apps.filter", safe(() => this.askFilter())),
      vscode.commands.registerCommand("changesWorkbench.apps.clearFilter", () => this.setFilter("")),
      vscode.commands.registerCommand("changesWorkbench.apps.refresh", safe(() => this.reloadAll())),
      vscode.commands.registerCommand("changesWorkbench.gradle.sync", safe(() => this.gradleSync())),
      vscode.commands.registerCommand("changesWorkbench.maven.sync", safe((n?: Node) => this.mavenSync(n && "root" in n ? n.root : undefined))),
      vscode.commands.registerCommand("changesWorkbench.sync", safe(() => this.syncAll())),
      vscode.commands.registerCommand("changesWorkbench.apps.openConfig", safe((n: Node) => this.openConfig(n))),
      vscode.commands.registerCommand("changesWorkbench.attachDebugger", safe(() => this.attachToProcess())),
    );
    void this.init();
  }
  private async init() {
    const repos = await this.repos.all();
    for (const repo of repos) {
      const cached = this.context.workspaceState.get<RunConfiguration[]>(`apps:${repo.root}`);
      if (cached) this.configs.set(repo.root, cached);
      // Read the configurations again in the background: the cached list shows meanwhile.
      if (cached) setTimeout(() => void this.load(repo.root, true).catch(() => {}), 3000);
      else void this.load(repo.root, true).catch(() => {});
      if (cached?.some((r) => r.android)) {
        this.devices.setAdb(findAdb([...new Set(cached.filter((r) => r.android).map((r) => r.cwd))]));
        this.devices.start();
      }
    }
    this.updateStatus();
  }
  /**
   * The shell that runs configurations (`changesWorkbench.run.shell`, zsh by default), as a login
   * shell so it has the PATH, JAVA_HOME and ANDROID_HOME of the user's profile.
   */
  private shell(): { executable: string; args: string[] } {
    if (win) return { executable: "cmd.exe", args: ["/d", "/s", "/c"] };
    const settings = vscode.workspace.getConfiguration("changesWorkbench.run");
    const chosen = settings.get<string>("shell")?.trim() || "/bin/zsh";
    const executable = [chosen, "/bin/zsh", "/bin/bash", "/bin/sh"].find((s) => existsSync(s)) ?? "/bin/sh";
    return { executable, args: settings.get<boolean>("loginShell", true) ? ["-l", "-c"] : ["-c"] };
  }
  /** zsh fails on a `*` or `?` that matches no file; sh, which the commands are written for, passes it on. */
  private forShell(command: string, executable: string) {
    return /zsh$/.test(executable) ? `setopt NO_NOMATCH; ${command}` : command;
  }
  private get initScript() {
    return path.join(this.context.globalStorageUri.fsPath, "changes-workbench-run.gradle");
  }
  private async load(root: string, fresh = false): Promise<RunConfiguration[]> {
    const have = this.configs.get(root);
    if (have && !fresh) return have;
    let job = this.loads.get(root);
    if (!job) {
      const settings = vscode.workspace.getConfiguration();
      const mavenHome = settings.get<string>("changesWorkbench.maven.home") || settings.get<string>("maven.executable.path") || undefined;
      job = loadRuns(root, this.initScript, { home: mavenHome }, this.shell().executable)
        .then(async (runs) => {
          this.configs.set(root, runs);
          await this.context.workspaceState.update(`apps:${root}`, runs);
          this.modules.delete(root);
          this.profileLists.delete(root);
          if (runs.some((r) => r.android)) {
            this.devices.setAdb(findAdb([...new Set(runs.filter((r) => r.android).map((r) => r.cwd))]));
            this.devices.start();
          }
          this.emitter.fire(undefined);
          this.updateStatus();
          return runs;
        })
        .finally(() => this.loads.delete(root));
      this.loads.set(root, job);
    }
    return have && !fresh ? have : job;
  }
  /** Android Studio's Sync Project with Gradle Files: configure every build, then read it again. */
  private async gradleSync() {
    if (this.syncing) return;
    this.syncing = true;
    this.syncStatus.text = "$(sync~spin)";
    try {
      for (const repo of await this.repos.all()) {
        this.modules.delete(repo.root);
        const modules = await this.moduleList(repo.root);
        const variantOf = (m: { dir: string }) => {
          const variants = this.context.workspaceState.get<string[]>(`variants:${m.dir}`);
          if (!variants?.length) return undefined;
          const saved = this.context.workspaceState.get<string>(`variant:${repo.root}\0${m.dir}`);
          return saved && variants.includes(saved) ? saved : defaultVariant(variants);
        };
        const syncScript = path.join(this.context.globalStorageUri.fsPath, "changes-workbench-sync.gradle");
        const steps = gradleSync(modules, variantOf, undefined, syncScript);
        if (!steps.length) continue;
        await fs.mkdir(path.dirname(syncScript), { recursive: true });
        await fs.writeFile(syncScript, SYNC_SCRIPT);
        const code = await this.execute(repo.root, "Gradle Sync", { steps: steps.map((s) => ({ label: s.label, command: s.command!, cwd: s.cwd!, env: {} })), skipped: [] });
        if (code !== 0) {
          void vscode.window.showErrorMessage(`Gradle sync of ${path.basename(repo.root)} failed: see the Gradle Sync terminal.`);
          return;
        }
        const runs = await this.load(repo.root, true);
        const android = new Map(runs.filter((r) => r.android?.variants).map((r) => [r.android!.module, r]));
        await Promise.all([...android.values()].map((r) => this.loadVariants(r, true).catch(() => {})));
      }
      this.emitter.fire(undefined);
      void vscode.window.showInformationMessage("Gradle sync finished.");
    } finally {
      this.syncing = false;
      this.syncStatus.text = "$(sync)";
      this.updateStatus();
    }
  }
  /** The status bar's sync: Gradle builds, then Maven projects. */
  private async syncAll() {
    const runs = [...this.configs.values()].flat();
    if (runs.some((r) => r.android || r.type === "GradleRunConfiguration" || /gradle/.test(r.command ?? ""))) await this.gradleSync();
    if (runs.some((r) => r.maven)) await this.mavenSync();
  }
  /**
   * IntelliJ's "Reload All Maven Projects": read the modules and .run files again and have Maven
   * list every profile (modules, parents from the repository, settings.xml), as its panel shows.
   */
  private async mavenSync(only?: string) {
    if (this.mavenSyncing) return;
    this.mavenSyncing = true;
    try {
      const roots = only ? [only] : (await this.repos.all()).map((r) => r.root);
      const settings = vscode.workspace.getConfiguration();
      const home = settings.get<string>("changesWorkbench.maven.home") || settings.get<string>("maven.executable.path") || undefined;
      const failed: string[] = [];
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Maven sync", cancellable: true },
        async (progress, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort());
          for (const root of roots) {
            progress.report({ message: `reading ${path.basename(root)}` });
            this.modules.delete(root);
            const steps = await mavenSync(root, { home });
            if (!steps.length) continue;
            const synced: MavenProfile[] = [];
            for (const step of steps) {
              if (token.isCancellationRequested) return;
              progress.report({ message: `${path.basename(step.cwd)}: ${step.command}` });
              this.log.info(`Maven sync: ${step.command} (in ${step.cwd})`);
              const sh = this.shell();
              try {
                const out = (await exec(sh.executable, [...sh.args, this.forShell(step.command, sh.executable)], step.cwd, {
                  env: step.env,
                  timeout: 15 * 60_000,
                  signal: abort.signal,
                })).toString();
                const found = parseAllProfiles(out);
                this.log.info(`Maven sync of ${step.cwd}: ${found.map((p) => p.id).join(", ") || "no profiles"}`);
                synced.push(...found);
              } catch (e) {
                if (token.isCancellationRequested) return;
                this.log.error(`Maven sync of ${step.cwd}: ${errorMessage(e)}`);
                failed.push(path.basename(step.cwd));
              }
            }
            if (synced.length || !failed.length) await this.context.workspaceState.update(`mavenSynced:${root}`, mergeProfiles([], synced));
            this.profileLists.delete(root);
            await this.load(root, true);
          }
        },
      );
      this.emitter.fire(undefined);
      this.updateStatus();
      if (failed.length)
        void vscode.window
          .showWarningMessage(`Maven could not read ${failed.join(", ")}: run configurations and the poms' profiles were reloaded, Maven's own list was not.`, "Show Log")
          .then((c) => c && this.log.show());
      else void vscode.window.showInformationMessage("Maven sync finished.");
    } finally {
      this.mavenSyncing = false;
    }
  }
  private mavenSyncing = false;
  private async reloadAll() {
    await Promise.all((await this.repos.all()).map((r) => this.load(r.root, true)));
  }
  private moduleList(root: string) {
    let m = this.modules.get(root);
    if (!m) this.modules.set(root, (m = findModules(root)));
    return m;
  }

  // ── Usage: the configurations you run most (and most recently) come first ─────────────
  private usage(root: string): Record<string, Usage> {
    return this.context.workspaceState.get(`apps.usage:${root}`, {});
  }
  private score(u?: Usage) {
    if (!u) return 0;
    const days = (Date.now() - u.last) / 86400000;
    return u.count * Math.pow(0.5, days / 14) + (days < 1 ? 5 : 0);
  }
  private async used(root: string, name: string) {
    const all = this.usage(root);
    const u = all[name] ?? { count: 0, last: 0 };
    all[name] = { count: u.count + 1, last: Date.now() };
    await this.context.workspaceState.update(`apps.usage:${root}`, all);
    await this.context.workspaceState.update(`selectedRun:${root}`, name);
  }
  private sorted(root: string, runs: RunConfiguration[]) {
    const usage = this.usage(root);
    return runs
      .slice()
      .sort((a, b) => this.score(usage[b.name]) - this.score(usage[a.name]) || a.name.localeCompare(b.name));
  }

  // ── Selection ─────────────────────────────────────────────────────────────────────────
  private async selection(): Promise<{ root: string; run: RunConfiguration } | undefined> {
    const repo = await this.repos.active();
    const roots = repo ? [repo.root, ...this.configs.keys()] : [...this.configs.keys()];
    for (const root of roots) {
      const name = this.context.workspaceState.get<string>(`selectedRun:${root}`);
      const run = (this.configs.get(root) ?? []).find((r) => r.name === name);
      if (run) return { root, run };
    }
  }
  private async select(n: Node) {
    if (n.kind !== "app") return;
    await this.context.workspaceState.update(`selectedRun:${n.root}`, n.run.name);
    const repo = this.repos.of(n.root);
    if (repo) this.repos.choose(repo);
    this.updateStatus();
    this.emitter.fire(undefined);
    // Flavors may live outside the module's build file (a convention plugin, `apply from`): only
    // the module's own tasks tell, so they are read before `debug` is assumed.
    if (n.run.android && !this.cachedVariants(n.run)) void this.loadVariants(n.run).catch(() => {});
  }
  private updateStatus() {
    void this.selection().then((sel) => {
      const total = [...this.configs.values()].reduce((n, r) => n + r.length, 0);
      void vscode.commands.executeCommand("setContext", "changesWorkbench.hasRuns", total > 0);
      void vscode.commands.executeCommand(
        "setContext",
        "changesWorkbench.hasAndroid",
        [...this.configs.values()].some((runs) => runs.some((r) => r.android)),
      );
      const gradle = [...this.configs.values()].some((runs) =>
        runs.some((r) => r.android || r.type === "GradleRunConfiguration" || /gradle/.test(r.command ?? "")),
      );
      void vscode.commands.executeCommand("setContext", "changesWorkbench.hasGradle", gradle);
      const maven = [...this.configs.values()].some((runs) => runs.some((r) => r.maven));
      void vscode.commands.executeCommand("setContext", "changesWorkbench.hasMaven", maven);
      this.syncStatus.tooltip = [gradle && "Sync Project with Gradle Files", maven && "Sync Maven Projects (modules and profiles)"].filter(Boolean).join(" · ");
      if (gradle || maven) this.syncStatus.show();
      else this.syncStatus.hide();
      if (!total || !sel) {
        this.variantStatus.hide();
        this.profileStatus.hide();
      }
      if (!total) {
        this.runStatus.hide();
        this.debugStatus.hide();
        return;
      }
      if (!sel) {
        this.runStatus.text = "$(play) Select app";
        this.runStatus.command = "changesWorkbench.selectRun";
        this.runStatus.tooltip = "Choose a run configuration";
        this.debugStatus.hide();
      } else {
        const running = this.executions.has(`${sel.root}\0${sel.run.name}`);
        const variant = this.variant(sel.root, sel.run);
        this.runStatus.text = `$(${running ? "debug-restart" : "play"}) ${sel.run.name}`;
        // Android Studio's Build Variants, one click away.
        if (sel.run.android) {
          const shown = variant ?? "debug";
          this.variantStatus.text = `$(versions) ${shown}`;
          this.variantStatus.tooltip = `Build variant of ${path.basename(sel.run.android.module)}: ${shown}. Run, Debug and Build use it. Click to change.`;
          this.variantStatus.show();
        } else this.variantStatus.hide();
        // Maven: IntelliJ's Profiles panel, one click away.
        if (sel.run.maven) {
          const run = sel.run;
          const root = sel.root;
          void this.profiles(root).then((all) => {
            const list = this.profileList(root, run, all);
            this.profileStatus.text = `$(layers) ${list.length ? list.join(", ") : "No profiles"}`;
            this.profileStatus.tooltip = `Maven profiles of ${path.basename(root)}: ${list.length ? `-P ${list.join(",")}` : "none chosen"}. Run, Debug and Build use them. Click to change.`;
            this.profileStatus.show();
          });
        } else this.profileStatus.hide();
        this.runStatus.command = "changesWorkbench.run";
        const md = new vscode.MarkdownString(undefined, true);
        md.isTrusted = { enabledCommands: ["changesWorkbench.selectRun", "changesWorkbench.build", "changesWorkbench.selectVariant", "changesWorkbench.selectProfiles"] };
        md.appendMarkdown(`**${running ? "Rerun" : "Run"} ${sel.run.name}**\n\n`);
        md.appendMarkdown(`[$(list-selection) Change](command:changesWorkbench.selectRun)`);
        if (sel.run.build) md.appendMarkdown(` · [$(tools) Build](command:changesWorkbench.build)`);
        if (sel.run.android) md.appendMarkdown(` · [$(versions) Build Variant](command:changesWorkbench.selectVariant)`);
        if (sel.run.maven) md.appendMarkdown(` · [$(layers) Maven Profiles](command:changesWorkbench.selectProfiles)`);
        this.runStatus.tooltip = md;
        this.debugStatus.tooltip = sel.run.debug ? `Debug ${sel.run.name}` : "Attach debugger to a running app or JVM";
        this.debugStatus.command = sel.run.debug ? "changesWorkbench.debug" : "changesWorkbench.attachDebugger";
        this.debugStatus.show();
      }
      this.runStatus.show();
      void vscode.commands.executeCommand("setContext", "changesWorkbench.androidRun", Boolean(sel?.run.android));
    });
  }

  // ── Tree ──────────────────────────────────────────────────────────────────────────────
  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      const repos = await this.repos.all();
      if (!repos.length) return [{ kind: "message", text: "Open a folder with a Git repository." }];
      if (repos.length > 1) return repos.filter((r) => this.configs.get(r.root)?.length !== 0).map((r) => ({ kind: "root", root: r.root }));
      return this.apps(repos[0].root);
    }
    if (node.kind === "root") return this.apps(node.root);
    if (node.kind === "more") return node.runs.map((run) => ({ kind: "app", root: node.root, run }));
    if (node.kind === "app") return this.steps(node.root, node.run);
    return [];
  }
  private async apps(root: string): Promise<Node[]> {
    const nodes = await this.appNodes(root);
    const runs = this.configs.get(root) ?? [];
    if (!runs.some((r) => r.maven)) return nodes;
    return [{ kind: "profiles", root, profiles: await this.profiles(root) }, ...nodes];
  }
  private async appNodes(root: string): Promise<Node[]> {
    const runs = this.configs.get(root) ?? (await this.load(root));
    if (!runs.length) return [{ kind: "message", text: "No run configurations (.run/*.xml) or Android apps found." }];
    if (this.filter) {
      const f = this.filter.toLowerCase();
      const hits = this.sorted(root, runs).filter((r) => fuzzy(f, r.name.toLowerCase()));
      return hits.length ? hits.map((run) => ({ kind: "app", root, run })) : [{ kind: "message", text: `Nothing matches “${this.filter}”.` }];
    }
    const visible = Math.max(1, vscode.workspace.getConfiguration("changesWorkbench.apps").get("visible", 6));
    const sorted = this.sorted(root, runs);
    if (sorted.length <= visible + 1) return sorted.map((run) => ({ kind: "app", root, run }));
    const rest = sorted.slice(visible).sort((a, b) => a.name.localeCompare(b.name));
    return [...sorted.slice(0, visible).map((run): Node => ({ kind: "app", root, run })), { kind: "more", root, runs: rest }];
  }
  /** What ▶ will do, step by step: IntelliJ's "Before launch" list plus the run itself. */
  private steps(root: string, run: RunConfiguration): Node[] {
    const nodes: Node[] = [];
    for (const step of this.profiled(root, run).before ?? [])
      nodes.push({
        kind: "step",
        label: step.label,
        detail: step.skipped ? (step.skipped.startsWith("Included") ? "included" : "skipped") : undefined,
        icon: step.skipped ? (step.skipped.startsWith("Included") ? "check" : "circle-slash") : "arrow-small-right",
        tooltip: step.skipped ?? step.command,
      });
    if (run.compound) nodes.push({ kind: "step", label: `Starts: ${run.compound.join(", ")}`, icon: "layers" });
    const command = withVariant(this.profiled(root, run), this.variant(root, run), this.variantIds(run));
    if (command) nodes.push({ kind: "step", label: command, icon: "play", tooltip: `${command}\n\nin ${run.cwd}` });
    else if (run.reason) nodes.push({ kind: "step", label: run.reason, icon: "warning" });
    return nodes;
  }
  getTreeItem(node: Node): vscode.TreeItem {
    switch (node.kind) {
      case "root": {
        const item = new vscode.TreeItem(path.basename(node.root), vscode.TreeItemCollapsibleState.Expanded);
        item.iconPath = new vscode.ThemeIcon("repo");
        return item;
      }
      case "message": {
        const item = new vscode.TreeItem(node.text);
        item.iconPath = new vscode.ThemeIcon("info");
        return item;
      }
      case "profiles": {
        const list = this.profileList(node.root, undefined, node.profiles);
        const item = new vscode.TreeItem("Maven Profiles");
        item.id = `profiles:${node.root}`;
        item.description = list.length ? list.join(", ") : node.profiles.length ? "none" : "none found · Sync to ask Maven";
        item.iconPath = new vscode.ThemeIcon("layers");
        item.tooltip = `${node.profiles.map((p) => `${p.id} (${p.source}${p.byDefault ? ", active by default" : ""})`).join("\n")}\n\nClick to choose the profiles Maven runs use.`;
        item.command = { command: "changesWorkbench.selectProfiles", title: "Maven Profiles", arguments: [node] };
        item.contextValue = "profiles";
        return item;
      }
      case "more": {
        const item = new vscode.TreeItem(`More (${node.runs.length})`, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `more:${node.root}`;
        item.iconPath = new vscode.ThemeIcon("ellipsis");
        item.tooltip = "Less used configurations. Use the filter to find one quickly.";
        return item;
      }
      case "step": {
        const item = new vscode.TreeItem(node.label);
        item.description = node.detail;
        item.iconPath = new vscode.ThemeIcon(node.icon);
        item.tooltip = node.tooltip;
        return item;
      }
      case "app": {
        const r = node.run;
        const key = `${node.root}\0${r.name}`;
        const running = this.executions.has(key);
        const selected = this.context.workspaceState.get<string>(`selectedRun:${node.root}`) === r.name;
        const runnable = Boolean(r.command || r.compound?.length);
        const item = new vscode.TreeItem(r.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `app:${key}`;
        const variant = this.variant(node.root, r) ?? (r.android ? "debug" : undefined);
        item.description = [variant, TYPE_LABEL[r.type] ?? r.type.replace(/ConfigurationType$|RunConfiguration$/, ""), running && "running"]
          .filter(Boolean)
          .join(" · ");
        item.iconPath = new vscode.ThemeIcon(
          running ? "sync~spin" : runnable ? (TYPE_ICON[r.type] ?? "play-circle") : "circle-slash",
          selected ? new vscode.ThemeColor("charts.green") : undefined,
        );
        const md = new vscode.MarkdownString(undefined, true);
        md.appendMarkdown(`**${r.name}**${selected ? " (selected)" : ""}\n\n`);
        if (r.before?.length) md.appendMarkdown(`Before launch: ${r.before.map((b) => b.label).join(" → ")}\n\n`);
        md.appendCodeblock(withVariant(this.profiled(node.root, r), variant, this.variantIds(r)) ?? r.reason ?? "", "sh");
        item.tooltip = md;
        item.command = { command: "changesWorkbench.apps.select", title: "Select", arguments: [node] };
        item.contextValue = [
          "app",
          runnable && "runnable",
          r.debug && "debuggable",
          r.build && "buildable",
          running && "running",
          r.android && "variants",
          r.maven && "profiles",
        ]
          .filter(Boolean)
          .join(".");
        return item;
      }
    }
  }

  // ── Build variants (Android Studio's Build Variants: one per app module) ─────────────────
  /** Variant → application ID, read with the variants. */
  private variantIds(run: RunConfiguration) {
    const ids = run.android && this.context.workspaceState.get<Record<string, string> | string[]>(`variantIds:${run.android.module}`);
    return ids && !Array.isArray(ids) ? ids : undefined;
  }
  /** Keeps the application IDs of the variants the module has built (their APK metadata). */
  private async rememberIds(run: RunConfiguration) {
    const module = run.android!.module;
    const ids = { ...this.variantIds(run), ...(await readApplicationIds(module)) };
    await this.context.workspaceState.update(`variantIds:${module}`, ids);
    return ids;
  }
  private cachedVariants(run: RunConfiguration) {
    return run.android?.variants ? this.context.workspaceState.get<string[]>(`variants:${run.android.module}`) : undefined;
  }
  private variantKey(root: string, run: RunConfiguration) {
    return `variant:${root}\0${run.android!.module}`;
  }
  /** The module's chosen variant; without flavors and nothing read yet, undefined means debug. */
  private variant(root: string, run: RunConfiguration) {
    if (!run.android) return undefined;
    const variants = this.cachedVariants(run);
    if (!variants?.length) return undefined;
    // Older versions kept the variant per configuration.
    const saved =
      this.context.workspaceState.get<string>(this.variantKey(root, run)) ?? this.context.workspaceState.get<string>(`variant:${root}\0${run.name}`);
    return saved && variants.includes(saved) ? saved : defaultVariant(variants);
  }
  private loadVariants(run: RunConfiguration, fresh = false): Promise<string[]> {
    const { module, variants: command } = run.android!;
    const cached = this.cachedVariants(run);
    if (cached && !fresh) return Promise.resolve(cached);
    let job = this.variantLoads.get(module);
    if (job) return job;
    job = Promise.resolve(vscode.window
      .withProgress({ location: vscode.ProgressLocation.Window, title: `Reading build variants of ${run.name}` }, async () => {
        const sh = this.shell();
        const out = (await exec(sh.executable, [...sh.args, this.forShell(command!, sh.executable)], run.cwd, {
          env: run.env,
          timeout: 15 * 60_000,
        })).toString();
        const found = parseVariants(out);
        if (!found.length) throw new Error(`No install or assemble tasks of build variants in the output of: ${command}`);
        await this.rememberIds(run);
        await this.context.workspaceState.update(`variantBuildOnly:${module}`, parseBuildOnly(out));
        await this.context.workspaceState.update(`variants:${module}`, found);
        return found;
      })
      .then(
        (v) => v,
        (e) => {
          this.log.error(`Build variants of ${run.name}: ${errorMessage(e)}`);
          void vscode.window.showErrorMessage(`Could not read the build variants of '${run.name}'.`, "Show Log").then((c) => c && this.log.show());
          throw e;
        },
      ));
    this.variantLoads.set(module, job);
    void job!.finally(() => {
      this.variantLoads.delete(module);
      this.emitter.fire(undefined);
      this.updateStatus();
    }).catch(() => {});
    return job!;
  }
  private async pickVariant(n?: Node): Promise<void> {
    const sel = n?.kind === "app" ? { root: n.root, run: n.run } : await this.selection();
    if (!sel?.run.android?.variants) {
      void vscode.window.showInformationMessage("Select an Android app first.");
      return;
    }
    const { module } = sel.run.android;
    const reload = "$(refresh) Reload build variants";
    const current = this.variant(sel.root, sel.run) ?? "debug";
    const variants = await this.loadVariants(sel.run);
    const ids = this.context.workspaceState.get<Record<string, string> | string[]>(`variantIds:${module}`);
    const buildOnly = new Set(this.context.workspaceState.get<string[]>(`variantBuildOnly:${module}`) ?? []);
    const shared = (this.configs.get(sel.root) ?? []).filter((r) => r.android?.module === module).length;
    type Item = vscode.QuickPickItem & { variant?: string };
    const items: Item[] = variants.map((v) => ({
      label: `${v === current ? "$(check)" : "$(blank)"} ${v}`,
      variant: v,
      description: [ids && !Array.isArray(ids) ? ids[v] : undefined, buildOnly.has(v) && "build only: no signing config"].filter(Boolean).join(" · "),
    }));
    const picked = await vscode.window.showQuickPick<Item>([...items, { label: "", kind: vscode.QuickPickItemKind.Separator }, { label: reload }], {
      title: `Build Variant · ${path.basename(module)}${shared > 1 ? ` (${shared} configurations)` : ""}`,
      placeHolder: "Run, Debug and Build use this variant",
      matchOnDescription: true,
    });
    if (!picked) return;
    if (!picked.variant) {
      await this.loadVariants(sel.run, true);
      return this.pickVariant(n);
    }
    await this.context.workspaceState.update(this.variantKey(sel.root, sel.run), picked.variant);
    this.emitter.fire(undefined);
    this.updateStatus();
  }

  // ── Maven profiles (IntelliJ's Maven tool window › Profiles: one choice per project) ─────
  private profiles(root: string) {
    let job = this.profileLists.get(root);
    if (!job) {
      job = findMavenProfiles(root).then(
        (read) => {
          const found = mergeProfiles(read, this.context.workspaceState.get<MavenProfile[]>(`mavenSynced:${root}`));
          this.profileCache.set(root, found);
          return found;
        },
        (e) => {
          this.log.error(`Maven profiles of ${root}: ${errorMessage(e)}`);
          return [] as MavenProfile[];
        },
      );
      this.profileLists.set(root, job);
    }
    return job;
  }
  /** Profiles turned on (true) or off (false) by hand; the others follow the poms. */
  private chosenProfiles(root: string) {
    return this.context.workspaceState.get<Record<string, boolean>>(`mavenProfiles:${root}`, {});
  }
  private defaults(all?: MavenProfile[]) {
    return (all ?? []).filter((p) => p.byDefault).map((p) => p.id);
  }
  /** The `-P` list a run gets: what is shown in the tree and status bar. */
  private profileList(root: string, run: RunConfiguration | undefined, all?: MavenProfile[]) {
    const own = run?.maven?.profiles ?? {};
    const chosen = this.chosenProfiles(root);
    const merged: Record<string, boolean> = { ...chosen, ...own };
    for (const d of this.defaults(all)) merged[d] ??= true;
    return Object.entries(merged).map(([id, on]) => (on ? id : `!${id}`)).filter((p) => !p.startsWith("!"));
  }
  /** The configuration with the chosen profiles in its commands. */
  private profiled(root: string, run: RunConfiguration) {
    if (!run.maven) return run;
    const all = this.profileCache.get(root);
    return withProfiles(run, this.chosenProfiles(root), this.defaults(all));
  }
  private profileCache = new Map<string, MavenProfile[]>();
  /** `ids` checks those profiles without asking (for scripts and keybindings). */
  private async pickProfiles(n?: Node, ids?: string[]) {
    const root = n && "root" in n ? n.root : (await this.selection())?.root ?? (await this.repos.active())?.root;
    if (!root) return;
    this.profileLists.delete(root);
    const all = await this.profiles(root);
    if (!all.length) {
      const sync = "Sync Maven Projects";
      const choice = await vscode.window.showInformationMessage(`No Maven profiles in the pom.xml files of ${path.basename(root)}, their parents or ~/.m2/settings.xml. Sync asks Maven itself.`, sync);
      if (choice === sync) await this.mavenSync(root);
      return;
    }
    const chosen = this.chosenProfiles(root);
    type Item = vscode.QuickPickItem & { profile: MavenProfile };
    const items: Item[] = all.map((p) => ({
      label: p.id,
      description: [p.source, p.byDefault && "active by default"].filter(Boolean).join(" · "),
      picked: chosen[p.id] ?? p.byDefault,
      profile: p,
    }));
    const picked = ids ? items.filter((i) => ids.includes(i.profile.id)) : await vscode.window.showQuickPick<Item>(items, {
      title: `Maven Profiles · ${path.basename(root)}`,
      placeHolder: "Run, Debug and Build pass the checked profiles (-P), as IntelliJ does",
      canPickMany: true,
      matchOnDescription: true,
    });
    if (!picked) return;
    const on = new Set(picked.map((i) => i.profile.id));
    const next: Record<string, boolean> = {};
    for (const p of all) if (on.has(p.id) !== p.byDefault) next[p.id] = on.has(p.id);
    await this.context.workspaceState.update(`mavenProfiles:${root}`, next);
    this.emitter.fire(undefined);
    this.updateStatus();
  }

  // ── Filter and quick pick ─────────────────────────────────────────────────────────────
  private setFilter(text: string) {
    this.filter = text;
    this.view.description = text ? `filter: ${text}` : undefined;
    void vscode.commands.executeCommand("setContext", "changesWorkbench.appsFiltered", Boolean(text));
    this.emitter.fire(undefined);
  }
  private async askFilter() {
    const value = await vscode.window.showInputBox({ title: "Filter apps", value: this.filter, placeHolder: "Part of the name" });
    if (value !== undefined) this.setFilter(value.trim());
  }
  /** Search every configuration (most used first) and run, debug or just select it. */
  private async pick() {
    const repos = await this.repos.all();
    type Item = vscode.QuickPickItem & { root: string; run: RunConfiguration };
    const runButton = { iconPath: new vscode.ThemeIcon("play"), tooltip: "Run" };
    const debugButton = { iconPath: new vscode.ThemeIcon("debug-alt"), tooltip: "Debug" };
    const items: Item[] = [];
    for (const repo of repos)
      for (const run of this.sorted(repo.root, this.configs.get(repo.root) ?? (await this.load(repo.root))))
        items.push({
          label: `$(${TYPE_ICON[run.type] ?? "play-circle"}) ${run.name}`,
          description: [TYPE_LABEL[run.type], repos.length > 1 && repo.name].filter(Boolean).join(" · "),
          detail: run.before?.length ? `Before: ${run.before.map((b) => b.label).join(" → ")}` : undefined,
          root: repo.root,
          run,
          buttons: run.debug ? [runButton, debugButton] : [runButton],
        });
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = "Run configuration";
    qp.placeholder = items.length ? "Type to filter · Enter selects · ▶ runs · 🐞 debugs" : "No run configurations found";
    qp.items = items;
    qp.matchOnDescription = true;
    const done = new Promise<{ item: Item; mode?: Mode } | undefined>((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0] && { item: qp.selectedItems[0] }));
      qp.onDidTriggerItemButton((e) => resolve({ item: e.item, mode: e.button === debugButton ? "debug" : "run" }));
      qp.onDidHide(() => resolve(undefined));
    });
    qp.show();
    const result = await done;
    qp.dispose();
    if (!result) return;
    const node: Node = { kind: "app", root: result.item.root, run: result.item.run };
    await this.select(node);
    if (result.mode) await this.start(result.mode, node);
  }
  private async openConfig(n: Node) {
    if (n.kind !== "app") return;
    const doc = await vscode.workspace.openTextDocument(n.run.file);
    const editor = await vscode.window.showTextDocument(doc);
    const at = doc.getText().indexOf(`name="${n.run.name.split(" · ")[0]}"`);
    if (at >= 0) editor.selection = new vscode.Selection(doc.positionAt(at), doc.positionAt(at));
  }

  // ── Execution ─────────────────────────────────────────────────────────────────────────
  private track(execution: vscode.TaskExecution, started: boolean) {
    const def = execution.task.definition;
    if (def.type !== "changesWorkbench") return;
    const key = `${def.root}\0${def.name}`;
    if (started) this.executions.set(key, execution);
    else if (this.executions.get(key) === execution) this.executions.delete(key);
    this.emitter.fire(undefined);
    this.updateStatus();
  }
  private async stop(n?: Node) {
    const sel = n?.kind === "app" ? { root: n.root, run: n.run } : await this.selection();
    if (!sel) return;
    for (const prefix of ["", "Build ", "Debug "]) await this.terminate(`${sel.root}\0${prefix}${sel.run.name}`);
  }
  private async terminate(key: string) {
    const running = this.executions.get(key);
    if (!running) return;
    const ended = new Promise<void>((resolve) => {
      const sub = vscode.tasks.onDidEndTask((e) => {
        if (e.execution === running) {
          sub.dispose();
          resolve();
        }
      });
      setTimeout(() => {
        sub.dispose();
        resolve();
      }, 3000);
    });
    running.terminate();
    await ended;
  }
  private async writeInitScript() {
    await fs.mkdir(path.dirname(this.initScript), { recursive: true });
    await fs.writeFile(this.initScript, INIT_SCRIPT);
  }
  /** Runs a plan in its own terminal; resolves with the exit code once it ends. */
  private async execute(root: string, name: string, p: Plan, env: Record<string, string> = {}): Promise<number | undefined> {
    if (p.steps.some((s) => s.command.includes(this.initScript))) await this.writeInitScript();
    for (const s of p.steps) Object.assign(s.env, env);
    await this.terminate(`${root}\0${name}`);
    const sh = this.shell();
    const execution = new vscode.ShellExecution(win ? windowsScript(p) : this.forShell(script(p), sh.executable), {
      cwd: root,
      ...(win ? {} : { executable: sh.executable, shellArgs: sh.args }),
    });
    const task = new vscode.Task(
      { type: "changesWorkbench", name, root },
      vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root)) ?? vscode.TaskScope.Workspace,
      name,
      "Changes Workbench",
      execution,
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.Dedicated,
      clear: true,
      focus: false,
      showReuseMessage: false,
    };
    const started = await vscode.tasks.executeTask(task);
    return new Promise((resolve) => {
      const sub = vscode.tasks.onDidEndTaskProcess((e) => {
        if (e.execution === started) {
          sub.dispose();
          resolve(e.exitCode);
        }
      });
    });
  }
  /** Run, Debug or Build the node's configuration, or the selected one. */
  private async start(mode: Mode, n?: Node, seen = new Set<string>()): Promise<void> {
    let sel = n?.kind === "app" ? { root: n.root, run: n.run } : await this.selection();
    if (!sel) return this.pick();
    // Always run what is on disk now.
    const fresh = (await this.load(sel.root, seen.size === 0)).find((r) => r.name === sel!.run.name);
    if (fresh) sel = { root: sel.root, run: fresh };
    if (sel.run.maven) {
      await this.profiles(sel.root);
      sel = { root: sel.root, run: this.profiled(sel.root, sel.run) };
    }
    const { root, run } = sel;
    await this.used(root, run.name);
    this.updateStatus();
    if (run.compound) {
      if (mode !== "run") throw new Error(`'${run.name}' is a compound configuration: it can only be run.`);
      seen.add(run.name);
      const all = this.configs.get(root) ?? [];
      for (const part of run.compound) {
        const other = all.find((r) => r.name === part);
        if (other && !seen.has(part)) await this.start("run", { kind: "app", root, run: other }, seen);
      }
      return;
    }
    if (run.android && !this.cachedVariants(run)) await this.loadVariants(run).catch(() => {});
    let variant = this.variant(root, run);
    if (run.android?.flavors && !variant) {
      await this.pickVariant({ kind: "app", root, run });
      variant = this.variant(root, run);
      if (!variant) return;
    }
    if (run.android && variant && mode !== "build" && this.context.workspaceState.get<string[]>(`variantBuildOnly:${run.android.module}`)?.includes(variant)) {
      const choice = await vscode.window.showWarningMessage(
        `The ${variant} variant has no signing config, so it can be built but not installed.`,
        "Build It",
        "Change Variant",
      );
      if (choice === "Build It") return this.start("build", n, seen);
      if (choice === "Change Variant") await this.pickVariant({ kind: "app", root, run });
      return;
    }
    const all = (this.configs.get(root) ?? []).map((r) => this.profiled(root, r));
    const env: Record<string, string> = {};
    let device;
    if (run.android) {
      device = await this.devices.target();
      if (!device) return;
      env.ANDROID_SERIAL = device.serial;
    }
    if (mode === "build") {
      const command = buildCommand(run, variant);
      if (!command) throw new Error(`'${run.name}' has no separate build step: run it instead.`);
      await this.execute(root, `Build ${run.name}`, { steps: [{ label: `Build ${run.name}`, command, cwd: run.cwd, env: { ...run.env } }], skipped: [] });
      return;
    }
    if (mode === "run") {
      const command = withVariant(run, variant, this.variantIds(run));
      if (!command) throw new Error(run.reason ?? `'${run.name}' cannot run here.`);
      const code = await this.execute(root, run.name, plan(run, all, { command, cwd: run.cwd, env: { ...run.env } }), env);
      // The install task ran without a known application ID: the APK it built tells it, then
      // adb launches the app as Android Studio does.
      if (run.android && code === 0 && device) {
        const name = variant ?? "debug";
        const launched = command !== installWithVariant(run, variant);
        const ids = await this.rememberIds(run);
        if (run.android.launch !== false && !launched) await this.launch(run, ids[name] ?? (run.android.flavors ? undefined : run.android.applicationId), name, device.serial);
      }
      return;
    }
    await this.debug(root, run, variant, all, env, device?.serial);
  }

  /** Starts an installed Android app: its activity, or its launcher one. */
  private async launch(run: RunConfiguration, id: string | undefined, variant: string, serial: string) {
    if (!id) {
      void vscode.window.showWarningMessage(`${variant} was installed, but its application ID is unknown, so it was not launched.`);
      return;
    }
    const adb = this.devices.adb;
    const activity = run.android?.activity;
    const args = activity
      ? ["shell", "am", "start", "-n", `${id}/${activity}`]
      : ["shell", "monkey", "--pct-syskeys", "0", "-p", id, "-c", "android.intent.category.LAUNCHER", "1"];
    try {
      await exec(adb, ["-s", serial, ...args], os.homedir(), { timeout: 30000 });
    } catch (e) {
      void vscode.window.showErrorMessage(`Could not launch ${id}: ${errorMessage(e)}`);
    }
  }

  // ── Debug ─────────────────────────────────────────────────────────────────────────────
  private async debug(
    root: string,
    run: RunConfiguration,
    variant: string | undefined,
    all: RunConfiguration[],
    env: Record<string, string>,
    serial?: string,
  ) {
    const dbg = run.debug;
    if (!dbg) throw new Error(`'${run.name}' cannot be started in debug mode here. Use Attach Debugger instead.`);
    if (!(await this.connector.ready())) return;
    const name = `Debug ${run.name}`;
    if (dbg.kind === "android") {
      const adb = this.devices.adb;
      const install = installWithVariant(run, variant);
      if (!install) throw new Error(`Choose a build variant of '${run.name}' first.`);
      const code = await this.execute(root, name, plan(run, all, { label: `Install ${variant ?? "debug"}`, command: install, cwd: run.cwd, env: { ...run.env } }), env);
      if (code !== 0) return;
      // The APK just built names its application ID.
      const ids = await this.rememberIds(run);
      const id = ids[variant ?? "debug"] ?? (run.android!.flavors ? undefined : run.android!.applicationId);
      if (!id) throw new Error(`The application ID of the ${variant ?? "debug"} variant of '${run.name}' is unknown.`);
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Starting ${id} for debugging…`, cancellable: true },
        async (_, token) => {
          const shell = (...args: string[]) => exec(adb, ["-s", serial!, "shell", ...args], os.homedir(), { timeout: 15000 });
          const component =
            dbg.activity
              ? `${id}/${dbg.activity}`
              : (await shell("cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.LAUNCHER", id))
                  .toString()
                  .trim()
                  .split("\n")
                  .at(-1)
                  ?.trim();
          if (!component || !component.includes("/")) throw new Error(`No launcher activity found for ${id}.`);
          await shell("am", "force-stop", id);
          // -D: the app waits for the debugger, so breakpoints in onCreate are hit.
          await shell("am", "start", "-D", "-n", component);
          let pid = 0;
          for (let i = 0; i < 40 && !pid && !token.isCancellationRequested; i++) {
            pid = Number((await shell("pidof", id).catch(() => Buffer.from(""))).toString().trim().split(/\s+/)[0]) || 0;
            if (!pid) await sleep(300);
          }
          if (!pid) throw new Error(`${id} did not start.`);
          await this.attach(root, { kind: "android", name: id, pid, serial, device: serial }, adb);
        },
      );
      return;
    }
    const port = dbg.kind === "flag" ? dbg.port : await freePort();
    const agent = `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${port}`;
    let command = run.command!;
    const runEnv = { ...run.env };
    if (dbg.kind === "jvm") command = dbg.command.replaceAll("{{JDWP}}", agent).replaceAll("{{PORT}}", String(port));
    else if (dbg.kind === "flag") command = dbg.command;
    else runEnv[dbg.key] = [runEnv[dbg.key], agent].filter(Boolean).join(" ");
    const ended = this.execute(root, name, plan(run, all, { command, cwd: run.cwd, env: runEnv }), env);
    let finished = false;
    void ended.then(() => (finished = true));
    await this.follow(root, run.name, port, () => finished, ended, `${root}\0${name}`);
  }
  /**
   * How Debug reaches a JVM listening on a port: Microsoft's Java debugger. Tests put a plain JDWP
   * client here, as the editor they run in has no Java debugger.
   */
  connector: {
    ready(): Promise<boolean>;
    connect(root: string, label: string, port: number): Promise<{ ended: Promise<void>; stop(): Promise<void> } | undefined>;
  } = {
    ready: () => this.ensureJavaDebugger(),
    connect: async (root, label, port) => {
      const key = `${label}\0${port}\0${Date.now()}`;
      let session: vscode.DebugSession | undefined;
      let end!: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      const subs = [
        vscode.debug.onDidStartDebugSession((s) => {
          if (s.configuration.changesWorkbenchKey === key) session = s;
        }),
        vscode.debug.onDidTerminateDebugSession((s) => {
          if (s !== session) return;
          for (const d of subs) d.dispose();
          end();
        }),
      ];
      if (!(await this.attach(root, { kind: "jvm", name: label, pid: 0, host: "127.0.0.1", port }, "adb", key))) {
        for (const d of subs) d.dispose();
        return undefined;
      }
      return { ended, stop: async () => void (session && (await vscode.debug.stopDebugging(session))) };
    },
  };
  /**
   * Attaches to every JVM the run starts on the port, one after the other, as IntelliJ does: Maven
   * forks one per module for the tests and Spring Boot forks the app, and each waits for a
   * debugger (`suspend=y`). Stopping the debugger stops the run; the debugger stops with the run.
   */
  private async follow(root: string, label: string, port: number, finished: () => boolean, ended: Promise<unknown>, task: string) {
    const waiting = vscode.window.setStatusBarMessage(`$(loading~spin) Waiting for ${label} to listen for the debugger…`);
    try {
      let attached = 0;
      while (!finished()) {
        const pid = await listener(port);
        if (pid === undefined) {
          await sleep(500);
          continue;
        }
        waiting.dispose();
        const started = Date.now();
        const link = await this.connector.connect(root, attached ? `${label} #${attached + 1}` : label, port);
        if (link) {
          attached++;
          await Promise.race([link.ended, ended]);
          if (finished()) {
            await link.stop();
            break;
          }
          await sleep(800);
          if (finished()) break;
          // The same JVM listening again: the debugger was stopped, or it never got in. A JVM that
          // exits stops listening, and the next one has another process ID.
          const again = await listener(port);
          if (again === undefined || again !== pid || pid < 0) continue;
          if (Date.now() - started > 3000) {
            await this.terminate(task);
            break;
          }
        }
        const choice = await vscode.window.showErrorMessage(
          `The debugger could not attach to ${label}. It is waiting for one on port ${port}.`,
          "Retry",
          "Stop",
        );
        if (choice !== "Retry") {
          await this.terminate(task);
          break;
        }
      }
    } finally {
      waiting.dispose();
    }
  }
  /** Attaching uses Microsoft's Java debugger, which needs Red Hat's Java language support. */
  private async ensureJavaDebugger() {
    const missing = ["vscjava.vscode-java-debug", "redhat.java"].filter((id) => !vscode.extensions.getExtension(id));
    if (!missing.length) return true;
    const choice = await vscode.window.showInformationMessage(
      "Debugging uses the Debugger for Java and Language Support for Java extensions.",
      "Install",
    );
    if (choice !== "Install") return false;
    for (const id of missing) await vscode.commands.executeCommand("workbench.extensions.installExtension", id);
    return true;
  }
  private async attach(root: string, target: DebugTarget, adb = "adb", key?: string): Promise<boolean> {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
    const config: vscode.DebugConfiguration = {
      type: "java",
      request: "attach",
      name: target.kind === "android" ? `${target.name} (${target.device})` : `${target.name}${target.pid ? ` (pid ${target.pid})` : ""}`,
      hostName: target.host ?? "localhost",
      port: target.port,
      timeout: 30000,
      sourcePaths: await sourcePaths((await this.moduleList(root)).map((m) => m.dir)),
      ...(key ? { changesWorkbenchKey: key } : {}),
    };
    if (target.kind === "android") {
      const port = await forwardJdwp(adb, target.serial!, target.pid);
      config.port = port;
      const sub = vscode.debug.onDidTerminateDebugSession((session) => {
        if (session.configuration.port !== port) return;
        sub.dispose();
        void removeForward(adb, target.serial!, port);
      });
      if (!(await vscode.debug.startDebugging(folder, config))) {
        sub.dispose();
        await removeForward(adb, target.serial!, port);
        return false;
      }
      return true;
    }
    return vscode.debug.startDebugging(folder, config);
  }
  /** Application IDs of the project's Android apps, variants included: Logcat's `package:mine`. */
  applicationIds() {
    const ids = new Set<string>();
    for (const runs of this.configs.values())
      for (const r of runs) {
        if (!r.android) continue;
        if (r.android.applicationId) ids.add(r.android.applicationId);
        const variants = this.context.workspaceState.get<Record<string, string> | string[]>(`variantIds:${r.android.module}`);
        if (variants && !Array.isArray(variants)) for (const id of Object.values(variants)) ids.add(id);
      }
    return [...ids];
  }
  /** IntelliJ's Attach to Process: debuggable apps on every device, local JVMs, or host:port. */
  private async attachToProcess() {
    const repo = await this.repos.active();
    if (!repo) return;
    if (!(await this.ensureJavaDebugger())) return;
    const root = repo.root;
    const apps = (this.configs.get(root) ?? []).filter((r) => r.android);
    const adb = this.devices.adb !== "adb" ? this.devices.adb : findAdb([...new Set(apps.map((r) => r.cwd))]);
    const appIds = apps.flatMap((r) => {
      const ids = this.context.workspaceState.get<Record<string, string> | string[]>(`variantIds:${r.android!.module}`);
      return [...(r.android!.applicationId ? [r.android!.applicationId] : []), ...(ids ? Object.values(ids) : [])];
    });
    type Item = vscode.QuickPickItem & { target?: DebugTarget; remote?: boolean };
    const remote: Item = { label: "$(plug) Remote JVM…", description: "host:port", remote: true };
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = "Attach Debugger to Process";
    qp.busy = true;
    qp.items = [remote];
    qp.show();
    const chosen = new Promise<Item | undefined>((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]));
      qp.onDidHide(() => resolve(undefined));
    });
    void Promise.all([androidTargets(adb, appIds), jvmTargets()]).then(([android, jvms]) => {
      const items: Item[] = [];
      let device = "";
      for (const t of android) {
        if (t.serial !== device) {
          device = t.serial!;
          items.push({ label: `${t.device} (${t.serial})`, kind: vscode.QuickPickItemKind.Separator });
        }
        items.push({ label: `$(device-mobile) ${t.name}`, description: `pid ${t.pid}${t.project ? " · this project" : ""}`, target: t });
      }
      if (jvms.length) items.push({ label: "Java (local)", kind: vscode.QuickPickItemKind.Separator });
      for (const t of jvms) items.push({ label: `$(coffee) ${t.name}`, description: `pid ${t.pid} · ${t.host}:${t.port}`, target: t });
      items.push({ label: "", kind: vscode.QuickPickItemKind.Separator }, remote);
      qp.items = items;
      qp.placeholder = android.length || jvms.length ? "Choose a process" : "No debuggable processes found";
      qp.busy = false;
    });
    const item = await chosen;
    qp.dispose();
    if (!item) return;
    if (item.remote) {
      const address = await vscode.window.showInputBox({
        title: "Attach to Remote JVM",
        value: "localhost:5005",
        validateInput: (v) => (/^[\w.-]+:\d+$/.test(v.trim()) ? undefined : "Use host:port"),
      });
      if (!address) return;
      const [host, port] = address.trim().split(":");
      return this.attach(root, { kind: "jvm", name: address.trim(), pid: 0, host, port: Number(port) });
    }
    if (item.target) await this.attach(root, item.target, adb);
  }
  dispose() {
    for (const s of this.subs) s.dispose();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Letters of `query` in order inside `text` ("mkt" matches "my-kotlin-tool"). */
function fuzzy(query: string, text: string) {
  if (text.includes(query)) return true;
  let at = 0;
  for (const ch of query.replace(/\s+/g, "")) {
    at = text.indexOf(ch, at) + 1;
    if (!at) return false;
  }
  return true;
}
function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}
/**
 * The process listening on the port (-1 when the system does not say which), checked without
 * connecting: a JDWP agent accepts a single client.
 */
async function listener(port: number): Promise<number | undefined> {
  try {
    if (win) {
      const out = (await exec("netstat", ["-ano", "-p", "TCP"], os.homedir(), { timeout: 5000 })).toString();
      const m = new RegExp(`:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`).exec(out);
      return m ? Number(m[1]) || -1 : undefined;
    }
    const out = (await exec("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], os.homedir(), { timeout: 5000 })).toString().trim();
    return out ? Number(out.split("\n")[0]) || -1 : undefined;
  } catch {
    return undefined;
  }
}
