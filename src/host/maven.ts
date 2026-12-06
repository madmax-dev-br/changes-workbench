/**
 * Which Maven a Maven configuration runs, and the options IntelliJ adds to it. IntelliJ and Android
 * Studio don't look for `mvn` on PATH: they run the Maven home set in the project (Settings → Maven,
 * saved in `.idea/workspace.xml`), the wrapper, or the Maven bundled with the IDE. A task started
 * from the editor sees the editor's environment, which often lacks what a login shell adds to PATH
 * (SDKMAN, Homebrew, an alias in ~/.zshrc), so `mvn` that works in a terminal is not found there.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync, accessSync, constants } from "node:fs";
import os from "node:os";
import path from "node:path";

const win = process.platform === "win32";

/** Maven settings of an IntelliJ project or of one configuration that overrides them. */
export interface MavenSettings {
  /** A Maven home folder, `BUNDLED`, or `WRAPPER`. */
  home?: string;
  userSettingsFile?: string;
  localRepository?: string;
  offline?: boolean;
  updateSnapshots?: boolean;
  threads?: string;
  vmOptions?: string;
  skipTests?: boolean;
  /** `-Dkey=value` properties of the runner. */
  properties?: Record<string, string>;
  env?: Record<string, string>;
}

export interface XmlLike {
  tag: string;
  attrs: Record<string, string>;
  children: XmlLike[];
}
const kids = (n: XmlLike, tag: string) => n.children.filter((c) => c.tag === tag);
const deep = (n: XmlLike, tag: string): XmlLike | undefined => {
  for (const c of n.children) {
    if (c.tag === tag) return c;
    const f = deep(c, tag);
    if (f) return f;
  }
};
const opt = (n: XmlLike, name: string) => kids(n, "option").find((o) => o.attrs.name === name);
const val = (n: XmlLike, name: string) => opt(n, name)?.attrs.value;
const bool = (n: XmlLike, name: string) => {
  const v = val(n, name);
  return v === undefined ? undefined : v === "true";
};
const entries = (n: XmlLike | undefined) =>
  Object.fromEntries(
    (n ? kids(deep(n, "map") ?? n, "entry") : []).filter((e) => e.attrs.key).map((e) => [e.attrs.key, e.attrs.value ?? ""]),
  );

/** `<MavenGeneralSettings>` and `<MavenRunnerSettings>` (either may be missing) as settings. */
export function mavenSettings(general?: XmlLike, runner?: XmlLike, macros = (s: string) => s): MavenSettings {
  const out: MavenSettings = {};
  if (general) {
    const type = val(general, "mavenHomeTypeForPersistence");
    const custom = val(general, "customMavenHome");
    const legacy = val(general, "mavenHome");
    if (type === "WRAPPER" || legacy === "Use Maven wrapper") out.home = "WRAPPER";
    else if (type === "CUSTOM" && custom) out.home = macros(custom);
    else if (type === "BUNDLED" || /^Bundled/.test(legacy ?? "")) out.home = "BUNDLED";
    else if (legacy) out.home = macros(legacy);
    const settings = val(general, "userSettingsFile");
    if (settings) out.userSettingsFile = macros(settings);
    const repo = val(general, "localRepository");
    if (repo) out.localRepository = macros(repo);
    out.offline = bool(general, "workOffline");
    out.updateSnapshots = bool(general, "alwaysUpdateSnapshots");
    const threads = val(general, "threads");
    if (threads) out.threads = threads;
  }
  if (runner) {
    const vm = val(runner, "vmOptions");
    if (vm) out.vmOptions = macros(vm);
    out.skipTests = bool(runner, "skipTests");
    const props = entries(opt(runner, "mavenProperties"));
    if (Object.keys(props).length) out.properties = props;
    const env = entries(opt(runner, "environmentProperties"));
    if (Object.keys(env).length) out.env = env;
  }
  for (const k of Object.keys(out) as (keyof MavenSettings)[]) if (out[k] === undefined) delete out[k];
  return out;
}

/** The project's Maven settings, from `.idea/workspace.xml` (or `.idea/misc.xml`). */
export function projectMavenSettings(doc: XmlLike, macros = (s: string) => s): MavenSettings {
  const components = (name: string) => {
    const all: XmlLike[] = [];
    const walk = (n: XmlLike) => n.children.forEach((c) => (c.tag === "component" && c.attrs.name === name ? all.push(c) : walk(c)));
    walk(doc);
    return all[0];
  };
  const imports = components("MavenImportPreferences") ?? components("MavenProjectsManager");
  const general = imports && deep(imports, "MavenGeneralSettings");
  const runnerComponent = components("MavenRunner");
  const runner = runnerComponent && (deep(runnerComponent, "MavenRunnerSettings") ?? runnerComponent);
  return mavenSettings(general, runner, macros);
}

/** Configuration settings over the project's. */
export function mergeMavenSettings(project: MavenSettings, own: MavenSettings): MavenSettings {
  return {
    ...project,
    ...own,
    properties: { ...project.properties, ...own.properties },
    env: { ...project.env, ...own.env },
  };
}

/** What IntelliJ adds to the Maven command line from the settings. */
export function mavenArgs(s: MavenSettings, quote: (a: string) => string): string[] {
  const out: string[] = [];
  if (s.userSettingsFile) out.push("-s", quote(s.userSettingsFile));
  if (s.localRepository) out.push(quote(`-Dmaven.repo.local=${s.localRepository}`));
  if (s.offline) out.push("-o");
  if (s.updateSnapshots) out.push("-U");
  if (s.threads) out.push("-T", quote(s.threads));
  if (s.skipTests) out.push("-DskipTests");
  for (const [k, v] of Object.entries(s.properties ?? {})) out.push(quote(v ? `-D${k}=${v}` : `-D${k}`));
  return out;
}

export interface Probe {
  exists(file: string): boolean;
  executable(file: string): boolean;
  list(dir: string): string[];
  env: Record<string, string | undefined>;
  home: string;
  platform: NodeJS.Platform;
  /** PATH, and what `mvn` is, in the user's login shell; undefined when that can't be asked. */
  shell(): Promise<{ path?: string; mvn?: string } | undefined>;
}

export const realProbe = (): Probe => ({
  exists: existsSync,
  executable(file) {
    try {
      if (!statSync(file).isFile()) return false;
      if (win) return true;
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  env: process.env,
  home: os.homedir(),
  platform: process.platform,
  shell: loginShell,
});

let shellLookup: Promise<{ path?: string; mvn?: string } | undefined> | undefined;
/** Asks the user's login shell once: its PATH and `command -v mvn` (a path or an alias). */
function loginShell() {
  if (win) return Promise.resolve(undefined);
  return (shellLookup ??= new Promise((resolve) => {
    const shell = process.env.SHELL || "/bin/zsh";
    const script = `printf '\\n__cw_path=%s\\n' "$PATH"; printf '__cw_mvn=%s\\n' "$(command -v mvn 2>/dev/null)"`;
    execFile(shell, ["-ilc", script], { timeout: 8000, env: process.env }, (_err, stdout) => {
      const path = /^__cw_path=(.*)$/m.exec(stdout ?? "")?.[1];
      const mvn = /^__cw_mvn=(.*)$/m.exec(stdout ?? "")?.[1]?.trim();
      resolve(path || mvn ? { path, mvn } : undefined);
    });
  }));
}

const mvnName = (p: NodeJS.Platform) => (p === "win32" ? ["mvn.cmd", "mvn.bat"] : ["mvn"]);
/** `bin/mvn` of a Maven home, or the file itself when it already is the launcher. */
function launcher(probe: Probe, at: string) {
  for (const name of mvnName(probe.platform)) {
    const inBin = path.join(at, "bin", name);
    if (probe.exists(inBin)) return inBin;
  }
  if (mvnName(probe.platform).includes(path.basename(at)) && probe.exists(at)) return at;
}
function onPath(probe: Probe, pathVar: string | undefined) {
  for (const dir of (pathVar ?? "").split(path.delimiter).filter(Boolean))
    for (const name of mvnName(probe.platform)) {
      const file = path.join(dir, name);
      if (probe.executable(file)) return file;
    }
}
/** The newest folder name first, by the version numbers in it. */
const newestFirst = (names: string[]) =>
  [...names].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

/** Maven homes bundled with installed IntelliJ IDEA and Android Studio copies. */
function bundled(probe: Probe): string[] {
  const ides: string[] = [];
  const ide = (name: string) => /intellij|idea|android studio|android-studio/i.test(name);
  const toolbox = (base: string) => {
    for (const app of probe.list(base)) {
      const at = path.join(base, app);
      if (/\.app$/.test(app)) ides.push(path.join(at, "Contents"));
      else if (ide(app)) {
        ides.push(at);
        for (const ch of probe.list(at)) for (const v of newestFirst(probe.list(path.join(at, ch)))) ides.push(path.join(at, ch, v));
      }
    }
  };
  if (probe.platform === "darwin") {
    for (const base of ["/Applications", path.join(probe.home, "Applications")])
      for (const app of probe.list(base)) if (ide(app) && app.endsWith(".app")) ides.push(path.join(base, app, "Contents"));
    toolbox(path.join(probe.home, "Library", "Application Support", "JetBrains", "Toolbox", "apps"));
  } else if (probe.platform === "win32") {
    for (const base of [probe.env.ProgramFiles, probe.env["ProgramFiles(x86)"], probe.env.LOCALAPPDATA && path.join(probe.env.LOCALAPPDATA, "Programs")])
      if (base)
        for (const vendor of ["JetBrains", "Android"])
          for (const app of probe.list(path.join(base, vendor))) ides.push(path.join(base, vendor, app));
    if (probe.env.LOCALAPPDATA) toolbox(path.join(probe.env.LOCALAPPDATA, "JetBrains", "Toolbox", "apps"));
  } else {
    for (const base of ["/opt", "/usr/local", "/snap", path.join(probe.home, ".local", "share")])
      for (const app of probe.list(base)) if (ide(app)) ides.push(path.join(base, app), path.join(base, app, "current"));
    toolbox(path.join(probe.home, ".local", "share", "JetBrains", "Toolbox", "apps"));
  }
  // Android Studio first: it is the IDE these projects are opened in.
  ides.sort((a, b) => Number(/android/i.test(b)) - Number(/android/i.test(a)));
  return ides.map((d) => path.join(d, "plugins", "maven", "lib", "maven3"));
}

export interface FoundMaven {
  /** The launcher script (`bin/mvn`, `mvn.cmd`). */
  file: string;
  /** Where it came from, for the run's tooltip and errors. */
  source: string;
}

/**
 * The Maven to run when the project has no wrapper, in IntelliJ's order: the editor setting, the
 * project's Maven home, then PATH (the editor's, then the login shell's), MAVEN_HOME and the usual
 * install folders, and last the Maven bundled with Android Studio or IntelliJ IDEA.
 */
export async function findMaven(probe: Probe, configured?: string, project: MavenSettings = {}): Promise<FoundMaven | undefined> {
  const home = (p: string | undefined, source: string) => {
    if (!p) return;
    const expanded = p.replace(/^~(?=$|[\\/])/, probe.home);
    const file = launcher(probe, expanded);
    return file ? { file, source } : undefined;
  };
  const fromSetting = home(configured, "the changesWorkbench.maven.home setting");
  if (fromSetting) return fromSetting;
  if (project.home && project.home !== "BUNDLED" && project.home !== "WRAPPER") {
    const custom = home(project.home, "the project's Maven home (.idea/workspace.xml)");
    if (custom) return custom;
  }
  if (project.home !== "BUNDLED") {
    const path1 = onPath(probe, probe.env.PATH ?? probe.env.Path);
    if (path1) return { file: path1, source: "PATH" };
    const shell = await probe.shell();
    if (shell?.mvn) {
      // `/usr/local/bin/mvn`, or `alias mvn=/opt/maven/bin/mvn` / `alias mvn='…'`.
      const alias = /^alias mvn=(['"]?)(.+?)\1\s*$/.exec(shell.mvn)?.[2]?.split(/\s+/)[0];
      const file = alias ?? shell.mvn;
      if (path.isAbsolute(file) && probe.exists(file)) return { file, source: "the login shell's PATH" };
    }
    const path2 = onPath(probe, shell?.path);
    if (path2) return { file: path2, source: "the login shell's PATH" };
    for (const key of ["MAVEN_HOME", "M2_HOME"]) {
      const found = home(probe.env[key], key);
      if (found) return found;
    }
    const usual = [
      path.join(probe.home, ".sdkman", "candidates", "maven", "current"),
      "/opt/homebrew/opt/maven/libexec",
      "/usr/local/opt/maven/libexec",
      "/opt/homebrew/bin/mvn",
      "/usr/local/bin/mvn",
      "/usr/share/maven",
      "/opt/maven",
    ];
    for (const at of usual) {
      const found = home(at, at);
      if (found) return found;
    }
    // Mavens the wrapper of another project downloaded.
    const dists = path.join(probe.home, ".m2", "wrapper", "dists");
    for (const dist of newestFirst(probe.list(dists)))
      for (const hash of probe.list(path.join(dists, dist))) {
        const base = path.join(dists, dist, hash);
        for (const inner of [base, ...probe.list(base).map((n) => path.join(base, n))]) {
          const found = home(inner, "~/.m2/wrapper");
          if (found) return found;
        }
      }
  }
  for (const maven3 of bundled(probe)) {
    const found = home(maven3, maven3.includes("ndroid") ? "Android Studio's bundled Maven" : "IntelliJ IDEA's bundled Maven");
    if (found) return found;
  }
}

/** The shell command that starts a Maven launcher; a bundled `bin/mvn` may not be executable. */
export function mavenCommand(probe: Probe, file: string, quote: (a: string) => string) {
  if (probe.platform === "win32") return /\s/.test(file) ? `"${file}"` : file;
  return probe.executable(file) ? quote(file) : `sh ${quote(file)}`;
}

/** A JDK for Maven when neither JAVA_HOME nor `java` on PATH gives one: the IDE's runtime. */
export function findJavaHome(probe: Probe, shellPath?: string): string | undefined {
  if (probe.env.JAVA_HOME) return;
  const java = probe.platform === "win32" ? "java.exe" : "java";
  for (const p of [probe.env.PATH, shellPath])
    for (const dir of (p ?? "").split(path.delimiter).filter(Boolean)) if (probe.executable(path.join(dir, java))) return;
  const homes =
    probe.platform === "darwin"
      ? ["/Applications/Android Studio.app/Contents/jbr/Contents/Home", "/Applications/IntelliJ IDEA.app/Contents/jbr/Contents/Home"]
      : probe.platform === "win32"
        ? [path.join(probe.env.ProgramFiles ?? "", "Android", "Android Studio", "jbr")]
        : ["/opt/android-studio/jbr"];
  return homes.find((h) => probe.executable(path.join(h, "bin", java)));
}
