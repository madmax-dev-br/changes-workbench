import fs from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { findAdb } from "./debug";
import {
  findJavaHome,
  findMaven,
  mavenArgs,
  mavenCommand,
  mavenSettings,
  mergeMavenSettings,
  projectMavenSettings,
  realProbe,
  type MavenSettings,
  type Probe,
} from "./maven";

/**
 * An IntelliJ run configuration (`.run/*.run.xml`, `.idea/runConfigurations/*.xml` or
 * `.idea/workspace.xml`), or an Android app module detected from its build file.
 */
export interface RunConfiguration {
  name: string;
  type: string;
  file: string;
  /** Shell command line, or undefined when the type needs the IDE (see `reason`). */
  command?: string;
  cwd: string;
  env: Record<string, string>;
  /** Names of the configurations a compound configuration starts. */
  compound?: string[];
  reason?: string;
  /** Command that compiles what the configuration runs, without running it (IntelliJ's Build). */
  build?: string;
  /** IntelliJ's "Before launch" steps, in order. */
  before?: BeforeStep[];
  /** How Debug starts it so a debugger can attach (absent: it can only be run). */
  debug?: DebugPlan;
  /**
   * A Maven run: the profiles are chosen at run time (see `withProfiles`). `profiles` are the
   * configuration's own (true: on, false: `!off`), which win over the project's choice.
   */
  maven?: { profiles: Record<string, boolean> };
  /** Android app module: the build variant is chosen at run time (see `withVariant`). */
  android?: {
    module: string;
    /** Command that lists the module's tasks (`tasks --all`), read by `parseVariants`. */
    variants?: string;
    /** The app declares product flavors: a variant must be known before it runs. */
    flavors?: boolean;
    /** The debug application ID, when the build file states it. */
    applicationId?: string;
    /**
     * The project's own tasks, as Android Studio runs them: `<gradle> <tasks>:install<Variant>`,
     * then adb launches the app (`activity`, or the launcher one; no launch when `launch` is false).
     */
    gradle?: string;
    tasks?: string;
    adb?: string;
    activity?: string;
    launch?: boolean;
  };
}
/** A "Before launch" step of a configuration. */
export interface BeforeStep {
  label: string;
  /** Shell command and its directory. */
  command?: string;
  cwd?: string;
  env?: Record<string, string>;
  /** Run another configuration first (its own steps included). */
  config?: string;
  /** Why the step is left out: it only exists inside IntelliJ, or the run already does it. */
  skipped?: string;
  /** A Maven goal: it gets the chosen profiles too. */
  maven?: boolean;
}
/**
 * How Debug starts a configuration: `jvm` replaces `{{JDWP}}` in `command` with a JDWP agent
 * option that listens on a free port; `flag` appends a flag that makes the build tool listen on
 * `port`; `env` adds the agent to an environment variable; `android` installs with `install`,
 * then starts the app waiting for the debugger.
 */
export type DebugPlan =
  /** `{{PORT}}` in `command` is replaced too. */
  | { kind: "jvm"; command: string }
  | { kind: "flag"; command: string; port: number }
  | { kind: "env"; key: string }
  | { kind: "android"; install: string; activity?: string };
export interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}
const entities: Record<string, string> = {
  quot: '"',
  amp: "&",
  lt: "<",
  gt: ">",
  apos: "'",
};
const decode = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (match, code: string) =>
    code[0] === "#"
      ? String.fromCodePoint(
          code[1].toLowerCase() === "x"
            ? parseInt(code.slice(2), 16)
            : Number(code.slice(1)),
        )
      : (entities[code] ?? match),
  );
/** Elements and attributes only: run configurations keep their values in attributes. */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { tag: "", attrs: {}, children: [] };
  const stack = [root];
  const tags =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<(\/?)([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  for (const [, closing, tag, attributes, selfClosing] of xml.matchAll(tags)) {
    if (!tag) continue;
    if (closing) {
      while (stack.length > 1 && stack.pop()!.tag !== tag);
      continue;
    }
    const node: XmlNode = { tag, attrs: {}, children: [] };
    for (const [, key, , double, single] of attributes.matchAll(
      /([\w.:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g,
    ))
      node.attrs[key] = decode(double ?? single);
    stack.at(-1)!.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}
const find = (node: XmlNode, tag: string): XmlNode | undefined => {
  for (const child of node.children) {
    if (child.tag === tag) return child;
    const found = find(child, tag);
    if (found) return found;
  }
};
const findAll = (node: XmlNode, tag: string): XmlNode[] =>
  node.children.flatMap((child) => [
    ...(child.tag === tag ? [child] : []),
    ...findAll(child, tag),
  ]);
/** The `<option name=…>` value, or its `<list>` of values. */
const option = (node: XmlNode, name: string) =>
  node.children.find((c) => c.tag === "option" && c.attrs.name === name);
const value = (node: XmlNode, name: string) =>
  option(node, name)?.attrs.value ?? "";
const list = (node: XmlNode | undefined) =>
  node ? findAll(node, "option").map((o) => o.attrs.value ?? "") : [];
/** POSIX-style quoting that also reads correctly in PowerShell for plain arguments. */
export const quote = (arg: string) =>
  /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;

/** Maven phases that run Surefire (and, from `integration-test` on, Failsafe). */
const TEST_PHASES = new Set(["test", "package", "integration-test", "verify", "install", "deploy"]);
/**
 * How IntelliJ debugs a Maven configuration: where the code runs decides where the debug agent
 * goes. Spring Boot, Quarkus and the tests run in JVMs Maven forks, so the agent goes to them
 * through their plugin's property; anything else (`exec:java`, plugins) runs inside Maven itself,
 * which gets the agent through `MAVEN_OPTS`. Only one JVM can listen on the port at a time. The
 * agent option has no characters a shell treats specially, so it goes unquoted.
 */
export function mavenDebug(command: string, goals: string[], options = ""): DebugPlan {
  const all = [...goals, ...options.split(/\s+/)];
  if (all.some((g) => /^(?:org\.springframework\.boot:)?spring-boot(?:-maven-plugin)?(?::[\d.]+)?:(?:run|start|test-run)$/.test(g)))
    return { kind: "jvm", command: `${command} -Dspring-boot.run.jvmArguments={{JDWP}}` };
  if (all.some((g) => /^(?:io\.quarkus(?:\.platform)?:)?quarkus(?:-maven-plugin)?(?::[\d.]+)?:(?:dev|test)$/.test(g)))
    return { kind: "jvm", command: `${command} -Ddebug={{PORT}} -Dsuspend=y -Ddebug-host=127.0.0.1` };
  const skips = /(?:^|\s)-D(?:skipTests|maven\.test\.skip)(?:=true)?(?:\s|$)/.test(` ${options} `);
  const tests = all.some((g) => TEST_PHASES.has(g) || /^(?:surefire|failsafe):(?:test|integration-test)$/.test(g));
  if (tests && !skips)
    return {
      kind: "jvm",
      command: `${command} -Dmaven.surefire.debug={{JDWP}} -Dmaven.failsafe.debug={{JDWP}}`,
    };
  return { kind: "env", key: "MAVEN_OPTS" };
}

/** A Gradle or Maven module somewhere below the repository root. */
export interface BuildModule {
  dir: string;
  kind: "gradle" | "maven";
  /** Directory of the Gradle build that owns the module (its settings file), or the module. */
  buildRoot: string;
  /** Gradle project path inside that build, such as `:app` or `:`. */
  gradlePath: string;
  /** IntelliJ's module name without the source-set suffix, such as `shop.app`. */
  ideName: string;
  android: boolean;
  /** The app declares product flavors, so `installDebug` alone is ambiguous. */
  flavors?: boolean;
  /** `applicationId` plus the debug suffix, when written as literals. */
  applicationId?: string;
}
export interface RunContext {
  /** The IntelliJ project directory ($PROJECT_DIR$) that holds the configuration. */
  root: string;
  modules: BuildModule[];
  /** Gradle init script that adds the task running Application configurations. */
  initScript: string;
  exists: (file: string) => boolean;
  env: Record<string, string | undefined>;
  /** Shell that runs shell-script configurations without an interpreter of their own. */
  shell?: string;
  /** The command that starts Maven when there is no wrapper (see `findMaven`). */
  maven?: string;
  /** The project's Maven settings, from `.idea/workspace.xml`. */
  mavenSettings?: MavenSettings;
  /** Environment Maven needs that the editor's lacks: the login shell's PATH, a JAVA_HOME. */
  mavenEnv?: Record<string, string>;
}
const context = (root: string, options: Partial<RunContext>): RunContext => ({
  root,
  modules: [],
  initScript: "changes-workbench-run.gradle",
  exists: existsSync,
  env: process.env,
  ...options,
});
const win = process.platform === "win32";
/** A wrapper script next to (or above) the build wins over the tool on PATH, as in IntelliJ. */
function wrapper(ctx: RunContext, start: string, name: string, tool: string) {
  const maven = tool === "mvn" && ctx.maven;
  // A Maven home chosen in the project's settings wins over the wrapper, as in IntelliJ.
  const custom = ctx.mavenSettings?.home;
  if (maven && custom && custom !== "BUNDLED" && custom !== "WRAPPER") return maven;
  for (let at = start; ; at = path.dirname(at)) {
    const script = path.join(at, win ? `${name}.bat` : name);
    if (ctx.exists(script))
      return at === start
        ? win
          ? `.\\${name}.bat`
          : `./${name}`
        : quote(script);
    if (at === ctx.root || path.dirname(at) === at) return (maven || tool);
  }
}
const inside = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
};
/** The module an IntelliJ `<module name>` or a main class belongs to. */
function moduleFor(ctx: RunContext, ideModule = "", mainClass = "") {
  const candidates = ctx.modules.filter((m) => inside(ctx.root, m.dir));
  const name = ideModule.replace(
    /\.(main|test|unitTest|androidTest|testFixtures)$/,
    "",
  );
  // IntelliJ names a Maven module after its artifactId, or its folder when it was renamed.
  const byName = candidates.find((m) => m.ideName === name) ?? (name ? candidates.find((m) => m.kind === "maven" && path.basename(m.dir) === name) : undefined);
  if (byName) return byName;
  if (mainClass) {
    const parts = mainClass.split(".");
    const simple = parts.pop()!.replace(/\$.*$/, "");
    const files = [
      `${simple}.java`,
      `${simple}.kt`,
      ...(simple.endsWith("Kt") ? [`${simple.slice(0, -2)}.kt`] : []),
    ];
    const byClass = candidates.find((m) =>
      ["main", "jvmMain"].some((set) =>
        ["java", "kotlin"].some((lang) =>
          files.some((f) =>
            ctx.exists(path.join(m.dir, "src", set, lang, ...parts, f)),
          ),
        ),
      ),
    );
    if (byClass) return byClass;
  }
  const jvm = candidates.filter((m) => !m.android);
  return jvm.length === 1 ? jvm[0] : undefined;
}
/**
 * The Android app module of an `<module name="Shop.app.main">`. IntelliJ names it after the
 * project, which may not be `rootProject.name` (the folder name, a rename), so the Gradle path
 * (`app`, `feature.pay`) decides when the full name does not match.
 */
function androidModuleFor(ctx: RunContext, ideModule: string) {
  const name = ideModule.replace(/\.(main|test|unitTest|androidTest)$/, "");
  const apps = ctx.modules.filter((m) => m.android);
  const exact = apps.find((m) => m.ideName === name);
  if (exact) return exact;
  const parts = name.split(".");
  const bySuffix = apps.filter((m) => {
    const path = m.gradlePath.split(":").filter(Boolean);
    return path.length > 0 && path.length < parts.length && parts.slice(-path.length).join(".") === path.join(".");
  });
  // Several builds may have an `app`: prefer the one below the configuration's project.
  return bySuffix.find((m) => inside(ctx.root, m.dir)) ?? bySuffix[0] ?? (apps.length === 1 && !name ? apps[0] : undefined);
}
const gradleTask = (module: BuildModule, task: string) =>
  `${module.gradlePath === ":" ? "" : module.gradlePath}:${task}`;
/**
 * Install a build variant with the project's own task, then launch it, as Android Studio's Run
 * does: `./gradlew :app:installFreeDebug`, then adb starts the variant's application ID.
 */
function androidRun(
  run: RunConfiguration,
  ctx: RunContext,
  module: BuildModule,
  activity = "",
  launch = true,
) {
  run.cwd = module.buildRoot;
  const gradle = wrapper(ctx, module.buildRoot, "gradlew", "gradle");
  run.android = {
    module: module.dir,
    applicationId: module.applicationId,
    // The variants are the module's install and assemble tasks (no init script, no task of ours).
    variants: `${gradle} -q ${gradleTask(module, "tasks")} --all`,
    flavors: module.flavors || undefined,
    gradle,
    tasks: module.gradlePath === ":" ? "" : module.gradlePath,
    adb: quote(findAdb([module.buildRoot], ctx.env)),
    activity: activity || undefined,
    launch,
  };
  // `assemble` plus the variant: `assembleDebug`, `assembleFreeDebug` (see `buildCommand`).
  run.build = `${gradle} ${gradleTask(module, "assemble")}`;
  // With flavors there is no default variant until the variants are read: `withVariant` names it.
  run.command = withVariant(run, module.flavors ? undefined : "debug", module.applicationId && !module.flavors ? { debug: module.applicationId } : undefined)
    ?? `${gradle} ${gradleTask(module, "install")}<Variant>`;
  run.debug = { kind: "android", install: installTask(run, "debug")!, activity: activity || undefined };
}
const capital = (v: string) => v[0].toUpperCase() + v.slice(1);
/** The project's install task of a variant, `./gradlew :app:installFreeDebug`. */
const installTask = (run: RunConfiguration, variant: string) =>
  run.android?.gradle !== undefined ? `${run.android.gradle} ${run.android.tasks}:install${capital(variant)}` : undefined;
/** The variant an Android configuration runs: the chosen one, else `debug` when there are no flavors. */
const variantOf = (run: RunConfiguration, variant?: string) => variant ?? (run.android?.flavors ? undefined : "debug");
/** The adb command that starts an installed application, as Android Studio's Run does. */
export const launchCommand = (run: RunConfiguration, id: string) => {
  const { adb = "adb", activity } = run.android ?? {};
  return activity
    ? `${adb} shell am start -n ${quote(`${id}/${activity}`)}`
    : `${adb} shell monkey --pct-syskeys 0 -p ${quote(id)} -c android.intent.category.LAUNCHER 1`;
};
/**
 * The command that runs an Android configuration with a build variant such as `freeDebug`: the
 * project's own install task, then adb launches the variant's application ID (`ids`). Without a
 * known application ID it only installs: the caller launches the app once the build tells it the
 * ID. Undefined while a module with flavors has no variant chosen.
 */
export const withVariant = (run: RunConfiguration, variant?: string, ids?: Record<string, string>) => {
  if (!run.android) return run.command;
  const name = variantOf(run, variant);
  if (!name) return undefined;
  const install = installTask(run, name);
  if (!install) return run.command;
  const id = ids?.[name] ?? (name === "debug" && !run.android.flavors ? run.android.applicationId : undefined);
  if (run.android.launch === false || !id) return install;
  return `${install} && ${launchCommand(run, id)}`;
};
/** The install command Debug runs for an Android configuration, with its variant. */
/**
 * The `-P` list for a Maven run, as IntelliJ's Maven Profiles panel gives it: the project's choice
 * (`chosen`, true on and false off) with the configuration's own over it. Naming any profile turns
 * Maven's active-by-default ones off, so those still checked are named too.
 */
export function mavenProfileList(own: Record<string, boolean>, chosen: Record<string, boolean>, defaults: string[] = []) {
  const merged: Record<string, boolean> = { ...chosen, ...own };
  if (Object.values(merged).some(Boolean)) for (const d of defaults) merged[d] ??= true;
  return Object.entries(merged).map(([id, on]) => (on ? id : `!${id}`));
}
const withP = (command: string, list: string[]) => (list.length ? `${command} -P ${quote(list.join(","))}` : command);
/** The configuration with the chosen Maven profiles in its commands (run, build, debug, Maven steps). */
export function withProfiles(run: RunConfiguration, chosen: Record<string, boolean>, defaults: string[] = []): RunConfiguration {
  if (!run.maven) return run;
  const list = mavenProfileList(run.maven.profiles, chosen, defaults);
  if (!list.length) return run;
  const debug = run.debug && "command" in run.debug ? { ...run.debug, command: withP(run.debug.command, list) } : run.debug;
  return {
    ...run,
    command: run.command && withP(run.command, list),
    build: run.build && withP(run.build, list),
    debug,
    before: run.before?.map((b) => (b.maven && b.command ? { ...b, command: withP(b.command, list) } : b)),
  };
}
export interface MavenProfile {
  id: string;
  /** Active without -P: `<activeByDefault>` or settings.xml's `<activeProfiles>`. */
  byDefault: boolean;
  /** Where it is declared: a pom.xml or settings.xml. */
  source: string;
}
/** The `<profile>` ids of a pom.xml or settings.xml, and which are active by default. */
export function parseMavenProfiles(xml: string, source: string): MavenProfile[] {
  const text = xml.replace(/<!--[\s\S]*?-->/g, "");
  const active = new Set([...text.matchAll(/<activeProfile>\s*([^<\s]+)\s*<\/activeProfile>/g)].map((m) => m[1]));
  const out: MavenProfile[] = [];
  for (const [, body] of text.matchAll(/<profile(?:\s[^>]*)?>([\s\S]*?)<\/profile>/g)) {
    // Repositories, plugins and executions have ids of their own.
    const own = body.replace(/<(repositories|pluginRepositories|build|distributionManagement|reporting|dependencies|dependencyManagement|properties|modules)>[\s\S]*?<\/\1>/g, "");
    const id = own.match(/<id>\s*([^<]+?)\s*<\/id>/)?.[1];
    if (!id || out.some((p) => p.id === id)) continue;
    out.push({ id, byDefault: active.has(id) || /<activeByDefault>\s*true\s*<\/activeByDefault>/.test(own), source });
  }
  return out;
}
/**
 * Every profile IntelliJ's Maven panel lists: those of the project's poms, of their parent poms
 * outside the project (from the local repository, as Maven reads them) and of settings.xml.
 */
export async function findMavenProfiles(
  root: string,
  settings = path.join(os.homedir(), ".m2", "settings.xml"),
  repository = path.join(os.homedir(), ".m2", "repository"),
): Promise<MavenProfile[]> {
  const modules = (await findModules(root)).filter((m) => m.kind === "maven");
  const files = [...new Set([path.join(root, "pom.xml"), ...modules.map((m) => path.join(m.dir, "pom.xml"))])];
  const found = new Map<string, MavenProfile>();
  const add = (xml: string, source: string) => {
    for (const p of parseMavenProfiles(xml, source)) if (!found.has(p.id)) found.set(p.id, p);
  };
  const own = new Set(modules.map((m) => m.ideName));
  const parents: string[] = [];
  for (const file of files) {
    const xml = await fs.readFile(file, "utf8").catch(() => undefined);
    if (xml === undefined) continue;
    add(xml, path.relative(root, file) || "pom.xml");
    parents.push(xml);
  }
  // Parent poms from the repository (a company parent, spring-boot-starter-parent), up the chain.
  const seen = new Set<string>();
  for (let i = 0; i < parents.length && seen.size < 30; i++) {
    const parent = pomParent(parents[i]);
    if (!parent || own.has(parent.artifactId)) continue;
    const file = path.join(repository, ...parent.groupId.split("."), parent.artifactId, parent.version, `${parent.artifactId}-${parent.version}.pom`);
    if (seen.has(file)) continue;
    seen.add(file);
    const xml = await fs.readFile(file, "utf8").catch(() => undefined);
    if (xml === undefined) continue;
    add(xml, `${parent.artifactId}:${parent.version}`);
    parents.push(xml);
  }
  const xml = await fs.readFile(settings, "utf8").catch(() => undefined);
  if (xml !== undefined) add(xml, "settings.xml");
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}
/** A pom's `<parent>` coordinates, when written as literals. */
export function pomParent(xml: string) {
  const parent = /<parent>([\s\S]*?)<\/parent>/.exec(stripComments(xml))?.[1];
  if (!parent) return undefined;
  const get = (tag: string) => new RegExp(`<${tag}>\\s*([^<\\s]+)\\s*</${tag}>`).exec(parent)?.[1];
  const [groupId, artifactId, version] = [get("groupId"), get("artifactId"), get("version")];
  return groupId && artifactId && version && !version.includes("$") ? { groupId, artifactId, version } : undefined;
}
/**
 * The profiles in the output of `mvn help:all-profiles`, which Sync runs: Maven's own view of
 * every module, inherited and settings.xml profiles included.
 */
export function parseAllProfiles(output: string): MavenProfile[] {
  const found = new Map<string, MavenProfile>();
  for (const m of output.matchAll(/Profile Id:\s*(\S+)\s*\(Active:\s*(true|false)\s*,\s*Source:\s*([^)]+?)\s*\)/g)) {
    const known = found.get(m[1]);
    found.set(m[1], { id: m[1], byDefault: (known?.byDefault ?? false) || m[2] === "true", source: m[3] === "pom" ? "Maven" : m[3] });
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}
/** One profile list from both sources: the poms' entries, with what Maven reported added. */
export function mergeProfiles(read: MavenProfile[], synced: MavenProfile[] = []) {
  const all = new Map(read.map((p) => [p.id, p]));
  for (const p of synced) if (!all.has(p.id)) all.set(p.id, p);
  return [...all.values()].sort((a, b) => a.id.localeCompare(b.id));
}
/**
 * IntelliJ's "Reload All Maven Projects" from the command line: per Maven reactor below `root`,
 * the command that has Maven read the project (parents, modules, settings) and list its profiles.
 */
export async function mavenSync(root: string, maven: { home?: string; probe?: Probe } = {}) {
  const modules = await findModules(root);
  const reactors = [...new Set(modules.filter((m) => m.kind === "maven").map((m) => m.buildRoot))].filter(
    (r, _, all) => !all.some((o) => o !== r && inside(o, r)),
  );
  const out: { cwd: string; command: string; env?: Record<string, string> }[] = [];
  for (const reactor of reactors) {
    const workspace = path.join(root, ".idea", "workspace.xml");
    const xmls: [string, string][] = [];
    const text = await fs.readFile(workspace, "utf8").catch(() => undefined);
    if (text !== undefined) xmls.push([workspace, text]);
    const found = await mavenContext(reactor, xmls, maven.home, maven.probe);
    const ctx = context(reactor, { modules, ...found });
    out.push({
      cwd: reactor,
      command: [wrapper(ctx, reactor, "mvnw", "mvn"), ...mavenArgs(found.mavenSettings, quote), "-B", "help:all-profiles"].join(" "),
      env: found.mavenEnv,
    });
  }
  return out;
}
export const installWithVariant = (run: RunConfiguration, variant?: string) =>
  run.debug?.kind === "android"
    ? run.android
      ? (() => {
          const name = variantOf(run, variant);
          return name ? installTask(run, name) : undefined;
        })()
      : run.debug.install
    : undefined;
/** The command that builds a configuration, for Android with its variant (`assembleFreeDebug`). */
export const buildCommand = (run: RunConfiguration, variant?: string) =>
  run.android && run.build
    ? `${run.build}${variant ? capital(variant) : "Debug"}`
    : run.build;
const lower = (v: string) => v[0].toLowerCase() + v.slice(1);
/** Task names of a `tasks --all` listing that start with `prefix` (`installFreeDebug`). */
const listed = (output: string, prefix: string) =>
  [...output.matchAll(new RegExp(`^(?:\\S*:)?${prefix}([A-Z]\\w*)(?:\\s+-\\s|\\s*$)`, "gm"))]
    .map((m) => m[1])
    .filter((v) => !/(?:AndroidTest|UnitTest|TestFixtures|ScreenshotTest)$/.test(v));
/**
 * Variants that can be built but not installed (a release without a signing config): an
 * `assemble<Variant>` task without its install task. A variant is told from a flavor's
 * aggregate (`assembleFree`) by ending in a build type: `Release`, or one an installable has.
 */
export const parseBuildOnly = (output: string) => {
  const installable = new Set(listed(output, "install"));
  const types = new Set(["Release", ...[...installable].map((v) => /[A-Z][a-z0-9]*$/.exec(capital(v))?.[0] ?? "")]);
  return [
    ...new Set(
      listed(output, "assemble").filter(
        (v) => !installable.has(v) && [...types].some((t) => t && (v === t || v.endsWith(t))),
      ),
    ),
  ].map(lower);
};
/** Build variants of an Android app module, from `gradle <module>:tasks --all`: installable first. */
export const parseVariants = (output: string) => [
  ...new Set([...listed(output, "install").map(lower), ...parseBuildOnly(output)]),
];
/**
 * Variant name → application ID, from the `output-metadata.json` files the Android Gradle plugin
 * writes next to each APK it builds (the real IDs, flavors and suffixes applied).
 */
export async function readApplicationIds(moduleDir: string): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  const walk = async (dir: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const file = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) await walk(file, depth + 1);
      else if (e.name === "output-metadata.json")
        try {
          const meta = JSON.parse(await fs.readFile(file, "utf8"));
          if (typeof meta.variantName === "string" && typeof meta.applicationId === "string" && !/AndroidTest$/.test(meta.variantName))
            ids[meta.variantName] = meta.applicationId;
        } catch {}
    }
  };
  for (const at of ["build/outputs/apk", "build/intermediates/apk"]) await walk(path.join(moduleDir, at), 0);
  return ids;
}
/** IntelliJ's default: `debug`, else the first debug variant, else the first one. */
export const defaultVariant = (variants: string[]) =>
  variants.includes("debug")
    ? "debug"
    : (variants.find((v) => v.endsWith("Debug")) ?? variants[0]);

/** Every configuration in an IntelliJ XML file, resolved into command lines. */
export function resolveRuns(
  xml: string,
  file: string,
  root: string,
  options: Partial<RunContext> = {},
): RunConfiguration[] {
  const ctx = context(root, options);
  const document = parseXml(xml);
  // workspace.xml keeps them in its RunManager component; templates are `default="true"`.
  const manager = findAll(document, "component").find(
    (c) => c.attrs.name === "RunManager",
  );
  return findAll(manager ?? document, "configuration")
    .filter((c) => c.attrs.name && c.attrs.default !== "true")
    .map((c) => resolveConfiguration(c, file, ctx));
}
/** The first configuration of a `.run` file. */
export function resolveRun(
  xml: string,
  file: string,
  root: string,
  options: Partial<RunContext> = {},
): RunConfiguration | undefined {
  return resolveRuns(xml, file, root, options)[0];
}
function resolveConfiguration(
  config: XmlNode,
  file: string,
  ctx: RunContext,
): RunConfiguration {
  const { root } = ctx;
  let moduleDir = root;
  const macros = (text: string) =>
    text
      .replace(/\$PROJECT_DIR\$/g, root)
      .replace(/\$(MODULE_DIR|MODULE_WORKING_DIR)\$/g, () => moduleDir)
      .replace(/\$USER_HOME\$/g, os.homedir());
  const dir = (text: string) =>
    text ? path.resolve(root, macros(text)) : root;
  let reactorStep: BeforeStep | undefined;
  const run: RunConfiguration = {
    name: config.attrs.name,
    type: config.attrs.type ?? "",
    file,
    cwd: root,
    env: {},
  };
  // `<envs><env name value/>` for most types; Gradle and Maven keep a `<map>` option.
  for (const env of findAll(config, "env"))
    if (env.attrs.name) run.env[env.attrs.name] = macros(env.attrs.value ?? "");
  for (const map of findAll(config, "option").filter((o) =>
    ["env", "environmentProperties"].includes(o.attrs.name),
  ))
    for (const entry of findAll(map, "entry"))
      if (entry.attrs.key)
        run.env[entry.attrs.key] = macros(entry.attrs.value ?? "");
  switch (run.type) {
    case "GradleRunConfiguration": {
      const settings = find(config, "ExternalSystemSettings") ?? config;
      run.cwd = dir(value(settings, "externalProjectPath"));
      const taskNames = list(option(settings, "taskNames"));
      run.command = [
        wrapper(ctx, run.cwd, "gradlew", "gradle"),
        ...taskNames.map(quote),
        macros(value(settings, "scriptParameters")),
      ]
        .filter(Boolean)
        .join(" ");
      // Gradle's `run` and `test` tasks listen for a debugger on 5005 with --debug-jvm.
      if (taskNames.some((t) => /(^|:)(run|test|bootRun)\b/.test(t)))
        run.debug = {
          kind: "flag",
          command: `${run.command} --debug-jvm`,
          port: 5005,
        };
      break;
    }
    case "MavenRunConfiguration": {
      const parameters = find(config, "MavenRunnerParameters") ?? config;
      run.cwd = dir(value(parameters, "workingDirPath"));
      const profiles = option(parameters, "profilesMap");
      run.maven = { profiles: {} };
      for (const e of profiles ? findAll(profiles, "entry") : [])
        if (e.attrs.key) run.maven.profiles[e.attrs.key] = e.attrs.value !== "false";
      const goals = list(option(parameters, "goals"));
      const cmdOptions = macros(value(parameters, "cmdOptions"));
      // The configuration's own settings, when it doesn't use the project's.
      const own = (name: string, tag: string) => {
        const o = findAll(config, "option").find((x) => x.attrs.name === name);
        return o && find(o, tag);
      };
      const settings = mergeMavenSettings(
        ctx.mavenSettings ?? {},
        mavenSettings(own("myGeneralSettings", "MavenGeneralSettings"), own("myRunnerSettings", "MavenRunnerSettings"), macros),
      );
      const pom = value(parameters, "pomFileName");
      const extra = mavenArgs(settings, quote).join(" ");
      run.command = [
        wrapper(ctx, run.cwd, "mvnw", "mvn"),
        pom && pom !== "pom.xml" ? `-f ${quote(path.resolve(run.cwd, macros(pom)))}` : "",
        extra,
        ...goals.map(quote),
        cmdOptions,
      ]
        .filter(Boolean)
        .join(" ");
      run.env = { ...ctx.mavenEnv, ...settings.env, ...run.env };
      if (settings.vmOptions && !run.env.MAVEN_OPTS) run.env.MAVEN_OPTS = settings.vmOptions;
      run.debug = mavenDebug(run.command, goals, `${extra} ${cmdOptions}`);
      break;
    }
    case "ShConfigurationType": {
      run.cwd = dir(
        value(config, "SCRIPT_WORKING_DIRECTORY") ||
          value(config, "INDEPENDENT_SCRIPT_WORKING_DIRECTORY"),
      );
      if (value(config, "EXECUTE_SCRIPT_FILE") === "false")
        run.command = macros(value(config, "SCRIPT_TEXT"));
      else {
        const script = macros(value(config, "SCRIPT_PATH"));
        if (!script) break;
        run.command = [
          quote(macros(value(config, "INTERPRETER_PATH")) || ctx.shell || "/bin/zsh"),
          macros(value(config, "INTERPRETER_OPTIONS")),
          quote(path.resolve(root, script)),
          macros(value(config, "SCRIPT_OPTIONS")),
        ]
          .filter(Boolean)
          .join(" ");
      }
      break;
    }
    case "js.build_tools.npm": {
      const packageJson = find(config, "package-json")?.attrs.value;
      if (packageJson) run.cwd = path.dirname(dir(packageJson));
      const command = find(config, "command")?.attrs.value || "run";
      const scripts = findAll(config, "script").map((s) => s.attrs.value ?? "");
      const manager = find(config, "package-manager")?.attrs.value;
      run.command = [
        manager && /yarn|pnpm/.test(manager)
          ? manager.match(/yarn|pnpm/)![0]
          : "npm",
        command,
        ...scripts.filter(Boolean).map(quote),
        macros(find(config, "arguments")?.attrs.value ?? ""),
      ]
        .filter(Boolean)
        .join(" ");
      break;
    }
    case "PythonConfigurationType": {
      run.cwd = dir(value(config, "WORKING_DIRECTORY"));
      const script = macros(value(config, "SCRIPT_NAME"));
      if (!script) break;
      const module = value(config, "MODULE_MODE") === "true";
      run.command = [
        process.platform === "win32" ? "python" : "python3",
        macros(value(config, "INTERPRETER_OPTIONS")),
        module ? `-m ${quote(script)}` : quote(path.resolve(root, script)),
        macros(value(config, "PARAMETERS")),
      ]
        .filter(Boolean)
        .join(" ");
      break;
    }
    // Java/Kotlin main classes run on the module's runtime classpath, built by Gradle or Maven.
    case "Application":
    case "JetRunConfigurationType":
    case "SpringBootApplicationConfigurationType": {
      const mainClass =
        value(config, "MAIN_CLASS_NAME") ||
        value(config, "SPRING_BOOT_MAIN_CLASS");
      if (!mainClass) {
        run.reason = "The configuration has no main class.";
        break;
      }
      const module = moduleFor(
        ctx,
        find(config, "module")?.attrs.name,
        mainClass,
      );
      if (!module) {
        run.reason = `No Gradle or Maven module containing ${mainClass} was found.`;
        break;
      }
      moduleDir = module.dir;
      const workingDir = dir(
        value(config, "WORKING_DIRECTORY") || "$MODULE_WORKING_DIR$",
      );
      const programArgs = macros(value(config, "PROGRAM_PARAMETERS"));
      const vmArgs = macros(value(config, "VM_PARAMETERS"));
      if (module.kind === "maven") {
        run.maven = { profiles: {} };
        run.cwd = module.dir;
        run.build = `${wrapper(ctx, module.dir, "mvnw", "mvn")} compile`;
        // A reactor module: its sibling modules come from the reactor, as in IntelliJ. exec:java
        // finds them in the local repository, so they are installed first.
        if (module.buildRoot !== module.dir) {
          const rel = quote(path.relative(module.buildRoot, module.dir));
          const reactor = quote(path.join(module.buildRoot, "pom.xml"));
          run.build = `${wrapper(ctx, module.dir, "mvnw", "mvn")} -f ${reactor} -pl ${rel} -am compile`;
          if (usesSiblings(module, ctx.modules))
            reactorStep = {
              label: `Maven: install the modules ${module.ideName} uses`,
              cwd: module.buildRoot,
              command: `${wrapper(ctx, module.buildRoot, "mvnw", "mvn")} -pl ${rel} -am install -DskipTests`,
              env: ctx.mavenEnv,
              maven: true,
            };
        }
        run.env = { ...ctx.mavenEnv, ...run.env };
        if (vmArgs) run.env.MAVEN_OPTS = vmArgs;
        run.debug = { kind: "env", key: "MAVEN_OPTS" };
        run.command = [
          wrapper(ctx, module.dir, "mvnw", "mvn"),
          "compile exec:java",
          quote(`-Dexec.mainClass=${mainClass}`),
          programArgs ? quote(`-Dexec.args=${programArgs}`) : "",
          workingDir !== module.dir
            ? quote(`-Dexec.workingdir=${workingDir}`)
            : "",
        ]
          .filter(Boolean)
          .join(" ");
        break;
      }
      run.cwd = module.buildRoot;
      run.build = `${wrapper(ctx, module.buildRoot, "gradlew", "gradle")} ${gradleTask(module, "classes")}`;
      const javaExec = (jvm: string) => [
        wrapper(ctx, module.buildRoot, "gradlew", "gradle"),
        "--init-script",
        quote(ctx.initScript),
        "--no-configuration-cache",
        gradleTask(module, "changesWorkbenchRun"),
        quote(`-PcwProject=${module.gradlePath}`),
        quote(`-PcwMain=${mainClass}`),
        quote(`-PcwDir=${workingDir}`),
        programArgs ? quote(`-PcwArgs=${programArgs}`) : "",
        jvm ? quote(`-PcwJvmArgs=${jvm}`) : "",
      ]
        .filter(Boolean)
        .join(" ");
      run.command = javaExec(vmArgs);
      run.debug = {
        kind: "jvm",
        command: javaExec([vmArgs, "{{JDWP}}"].filter(Boolean).join(" ")),
      };
      break;
    }
    case "AndroidRunConfigurationType": {
      const module = androidModuleFor(ctx, find(config, "module")?.attrs.name ?? "");
      if (!module) {
        run.reason = "Its Android app module was not found.";
        break;
      }
      const mode = value(config, "MODE");
      androidRun(
        run,
        ctx,
        module,
        mode === "specific_activity" ? value(config, "ACTIVITY_CLASS") : "",
        mode !== "do_nothing",
      );
      break;
    }
    case "CompoundRunConfigurationType":
      run.compound = findAll(config, "toRun")
        .map((t) => t.attrs.name)
        .filter(Boolean);
      break;
  }
  if (!run.command && !run.compound && !run.reason)
    run.reason = `${run.type || "This type"} only runs inside IntelliJ.`;
  const method = config.children.find((c) => c.tag === "method");
  const steps = method
    ? method.children.filter((o) => o.tag === "option" && o.attrs.enabled !== "false").map((o) => beforeStep(o, ctx, macros, dir, run))
    : [];
  if (reactorStep) steps.unshift(reactorStep);
  if (steps.length) run.before = steps;
  return run;
}
/** One `<method>` option: what IntelliJ runs before the configuration. */
function beforeStep(
  o: XmlNode,
  ctx: RunContext,
  macros: (text: string) => string,
  dir: (text: string) => string,
  run: RunConfiguration,
): BeforeStep {
  const name = o.attrs.name ?? "";
  switch (name) {
    case "Gradle.BeforeRunTask": {
      const cwd = dir(o.attrs.externalProjectPath ?? "");
      const tasks = macros(o.attrs.tasks ?? "").trim();
      return {
        label: `Gradle: ${tasks || "(no tasks)"}`,
        cwd,
        command: [
          wrapper(ctx, cwd, "gradlew", "gradle"),
          tasks,
          macros(o.attrs.scriptParameters ?? ""),
        ]
          .filter(Boolean)
          .join(" "),
        env: o.attrs.vmOptions
          ? { GRADLE_OPTS: macros(o.attrs.vmOptions) }
          : undefined,
        skipped: tasks ? undefined : "No Gradle tasks given.",
      };
    }
    case "Maven.BeforeRunTask": {
      const pom = dir(o.attrs.file ?? "pom.xml");
      const cwd = path.dirname(pom);
      const goal = macros(o.attrs.goal ?? "");
      return {
        label: `Maven: ${goal}`,
        cwd,
        command: `${wrapper(ctx, cwd, "mvnw", "mvn")} -f ${quote(pom)} ${goal}`,
        env: ctx.mavenEnv,
        maven: true,
        skipped: goal ? undefined : "No Maven goal given.",
      };
    }
    case "RunConfigurationTask":
      return {
        label: `Run '${o.attrs.run_configuration_name}'`,
        config: o.attrs.run_configuration_name,
        skipped: o.attrs.run_configuration_name
          ? undefined
          : "No configuration named.",
      };
    case "NpmBeforeRunTask": {
      const pkg = find(o, "package-json")?.attrs.value;
      const cwd = pkg ? path.dirname(dir(pkg)) : ctx.root;
      const scripts = findAll(o, "script").map((s) => s.attrs.value ?? "");
      const command = find(o, "command")?.attrs.value || "run";
      return {
        label: `npm ${command} ${scripts.join(" ")}`.trim(),
        cwd,
        command: ["npm", command, ...scripts.filter(Boolean).map(quote)].join(
          " ",
        ),
      };
    }
    case "Make":
    case "BuildArtifacts":
    case "Android.Gradle.BeforeRunTask":
    case "AndroidGradleAwareMakeBeforeRunTask":
      return {
        label: "Build",
        skipped: run.command
          ? "Included: the run command compiles what it runs."
          : "Builds inside IntelliJ only.",
      };
    default:
      return {
        label: name.replace(/BeforeRunTask$|\.Before$/, "") || "Unknown step",
        skipped: "Only IntelliJ can run this step.",
      };
  }
}

const skipped = new Set([
  "build",
  "out",
  "target",
  "node_modules",
  "intermediates",
]);
/**
 * Android Studio's "Sync Project with Gradle Files" from the command line: one step per Gradle
 * build that configures it and, for each Android app module, generates the sources of its chosen
 * variant (R, BuildConfig, view binding), which resolves its dependencies too.
 */
export function gradleSync(
  modules: BuildModule[],
  variantOf: (module: BuildModule) => string | undefined,
  exists: (file: string) => boolean = existsSync,
  syncScript = "changes-workbench-sync.gradle",
  settingsOf: (buildRoot: string) => string = (dir) => readSettings(dir),
): BeforeStep[] {
  const builds = new Map<string, BuildModule[]>();
  for (const m of modules.filter((m) => m.kind === "gradle")) builds.set(m.buildRoot, [...(builds.get(m.buildRoot) ?? []), m]);
  // A build another one includes (build-logic, plugins) is configured by that one's sync.
  const included = new Set<string>();
  for (const buildRoot of builds.keys())
    for (const m of settingsOf(buildRoot).matchAll(/includeBuild\s*\(?\s*["']([^"']+)["']/g)) included.add(path.resolve(buildRoot, m[1]));
  return [...builds]
    .filter(([buildRoot]) => !included.has(buildRoot))
    .map(([buildRoot, mods]) => {
      // Gradle finds each module by its folder and depends only on the tasks it really has:
      // project paths in settings may differ from folders, and convention plugins look like apps.
      // A flavored app whose variants were never read has no variant to pick yet: only configured.
      const wanted = mods.flatMap((m) => {
        const variant = m.android ? (variantOf(m) ?? (m.flavors ? undefined : "debug")) : undefined;
        return variant ? [`${m.dir}=${variant}`] : [];
      });
      return {
        label: `Gradle sync: ${path.basename(buildRoot)}`,
        cwd: buildRoot,
        command: [
          wrapper(context(buildRoot, { exists }), buildRoot, "gradlew", "gradle"),
          "--init-script",
          quote(syncScript),
          "--no-configuration-cache",
          "changesWorkbenchSync",
          wanted.length ? quote(`-PcwSync=${wanted.join(path.delimiter)}`) : "",
        ]
          .filter(Boolean)
          .join(" "),
      };
    });
}
function readSettings(dir: string) {
  for (const name of ["settings.gradle.kts", "settings.gradle"])
    try {
      return readFileSync(path.join(dir, name), "utf8");
    } catch {}
  return "";
}
/**
 * The Gradle init script behind Sync: `changesWorkbenchSync` configures the whole build and, for
 * each Android app folder in `cwSync` (`dir=variant`, joined by the path delimiter), generates the
 * sources of that variant when the module has the task.
 */
export const SYNC_SCRIPT = `// Changes Workbench: Sync Project with Gradle Files.
def wanted = [:]
(gradle.startParameter.projectProperties.cwSync ?: '').split(File.pathSeparator).findAll { it }.each { entry ->
  def at = entry.lastIndexOf('=')
  wanted[new File(entry.substring(0, at)).canonicalPath] = entry.substring(at + 1)
}
gradle.rootProject { root ->
  root.tasks.register('changesWorkbenchSync') {
    group = 'ide'
    description = 'Configures the build and generates the sources of the chosen variants.'
  }
}
gradle.projectsEvaluated { g ->
  def sync = g.rootProject.tasks.named('changesWorkbenchSync')
  g.rootProject.allprojects { p ->
    def variant = wanted[p.projectDir.canonicalPath]
    if (variant == null) return
    def name = "generate\${variant.capitalize()}Sources"
    // Flavors the extension could not see (a convention plugin): \`debug\` means the first flavor's
    // debug, as Android Studio picks it, never Gradle's ambiguous abbreviation.
    if (!p.tasks.names.contains(name))
      name = p.tasks.names.findAll { it ==~ /generate\\w+Sources/ && it.endsWith("\${variant.capitalize()}Sources") && !(it ==~ /.*(Test|AndroidTest|UnitTest|TestFixtures)Sources/) }.sort().find { true }
    if (name) sync.configure { dependsOn(p.tasks.named(name)) }
    else logger.warn("Changes Workbench sync: \${p.path} has no sources task for \${variant}")
  }
}
`;
/** Gradle and Maven modules below `root`, including separate builds in subfolders. */
export async function findModules(root: string): Promise<BuildModule[]> {
  const found: { dir: string; file: string; text: string }[] = [];
  const settings = new Map<string, string>();
  let queue = [root];
  let visited = 0;
  for (let depth = 0; depth <= 6 && queue.length && visited < 4000; depth++) {
    const next: string[] = [];
    for (const dir of queue) {
      if (++visited > 4000) break;
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const names = new Set(entries.map((e) => e.name));
      for (const name of ["settings.gradle.kts", "settings.gradle"])
        if (names.has(name))
          settings.set(
            dir,
            await fs.readFile(path.join(dir, name), "utf8").catch(() => ""),
          );
      const build = ["build.gradle.kts", "build.gradle", "pom.xml"].find((n) =>
        names.has(n),
      );
      if (build)
        found.push({
          dir,
          file: build,
          text: await fs
            .readFile(path.join(dir, build), "utf8")
            .catch(() => ""),
        });
      for (const e of entries)
        if (e.isDirectory() && !e.name.startsWith(".") && !skipped.has(e.name) && !(build && e.name === "src"))
          next.push(path.join(dir, e.name));
    }
    queue = next;
  }
  // Maven modules the scan did not reach (deep, or past its budget): follow each pom's <modules>.
  const poms = new Set(found.filter((f) => f.file === "pom.xml").map((f) => f.dir));
  const aggregator = new Map<string, string>();
  for (let i = 0; i < found.length && found.length < 2000; i++) {
    if (found[i].file !== "pom.xml") continue;
    for (const m of mavenModules(found[i].text)) {
      const dir = path.resolve(found[i].dir, m.replace(/[\\/]pom\.xml$/, ""));
      if (!inside(root, dir) || dir === found[i].dir) continue;
      if (!aggregator.has(dir)) aggregator.set(dir, found[i].dir);
      if (poms.has(dir)) continue;
      const text = await fs.readFile(path.join(dir, "pom.xml"), "utf8").catch(() => undefined);
      if (text === undefined) continue;
      poms.add(dir);
      found.push({ dir, file: "pom.xml", text });
    }
  }
  return found.map(({ dir, file, text }) => {
    let buildRoot = dir;
    if (file === "pom.xml") {
      // A Maven module belongs to the reactor above it: the topmost folder of nested poms.
      // The pom that lists it in <modules>, else a pom in the folder above.
      const up = (at: string) => {
        const listed = aggregator.get(at);
        if (listed) return listed;
        const above = path.dirname(at);
        return at !== root && poms.has(above) ? above : undefined;
      };
      const seen = new Set([dir]);
      for (let at = up(dir); at && inside(root, at) && !seen.has(at); at = up(at)) {
        seen.add(at);
        buildRoot = at;
      }
    } else
      for (let at = dir; inside(root, at); at = path.dirname(at)) {
        if (settings.has(at)) {
          buildRoot = at;
          break;
        }
        if (at === root) break;
      }
    const segments = path
      .relative(buildRoot, dir)
      .split(path.sep)
      .filter(Boolean);
    const rootName =
      /rootProject\.name\s*=\s*["']([^"']+)["']/.exec(
        settings.get(buildRoot) ?? "",
      )?.[1] ?? path.basename(buildRoot);
    // The root build usually declares the plugin with `apply false` for its modules.
    const android =
      file !== "pom.xml" &&
      text
        .split("\n")
        .some(
          (line) =>
            /android[.-]?application/i.test(line) &&
            !/\bapply\s*\(?\s*false/.test(line),
        );
    const id = /\bapplicationId\s*=?\s*["']([^"']+)["']/.exec(text)?.[1];
    const debug =
      /\b(?:debug|(?:getByName|named)\(\s*["']debug["']\s*\))\s*\{/.exec(text);
    const suffix = debug
      ? /\bapplicationIdSuffix\s*=?\s*["']([^"']+)["']/.exec(
          block(text, debug.index),
        )?.[1]
      : undefined;
    return {
      dir,
      kind: file === "pom.xml" ? "maven" : "gradle",
      buildRoot,
      gradlePath: segments.length ? `:${segments.join(":")}` : ":",
      // IntelliJ names a Maven module after its artifactId.
      ideName: file === "pom.xml" ? (pomArtifactId(text) ?? path.basename(dir)) : [rootName, ...segments].join("."),
      android,
      flavors: android && /\b(?:productFlavors|flavorDimensions)\b/.test(text),
      applicationId: android && id ? id + (suffix ?? "") : undefined,
    } satisfies BuildModule;
  });
}
/** The Maven module depends on another module of its reactor (by artifactId). */
function usesSiblings(module: BuildModule, modules: BuildModule[]) {
  let xml: string;
  try {
    xml = readFileSync(path.join(module.dir, "pom.xml"), "utf8");
  } catch {
    return false;
  }
  const siblings = new Set(modules.filter((m) => m.kind === "maven" && m.buildRoot === module.buildRoot && m !== module).map((m) => m.ideName));
  return [...xml.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)].some((d) => siblings.has(pomArtifactId(`<x>${d[1]}</x>`) ?? ""));
}
const stripComments = (xml: string) => xml.replace(/<!--[\s\S]*?-->/g, "");
/** A pom's own artifactId (not its parent's). */
export const pomArtifactId = (xml: string) =>
  /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(stripComments(xml).replace(/<(parent|dependencies|dependencyManagement|build|profiles|plugins)>[\s\S]*?<\/\1>/g, ""))?.[1];
/** The `<module>` entries of a pom, its profiles' included. */
export const mavenModules = (xml: string) =>
  [...stripComments(xml).matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)].map((m) => m[1]);
/** The body of the `{ … }` block that starts at or after `at`. */
function block(text: string, at: number) {
  const open = text.indexOf("{", at);
  if (open < 0) return "";
  let depth = 0;
  for (let i = open; i < text.length; i++)
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(open + 1, i);
  return text.slice(open + 1);
}
/** The Gradle init script behind Application and Kotlin configurations. */
export const INIT_SCRIPT = `// Changes Workbench: runs an IntelliJ Application configuration on a module's runtime classpath.
def props = gradle.startParameter.projectProperties
def split = { String text -> text ? (text =~ /"([^"]*)"|'([^']*)'|(\\S+)/).collect { it[1] ?: it[2] ?: it[3] } : [] }
allprojects { project ->
  if (project.path != props.cwProject) return
  project.afterEvaluate {
    def main = project.extensions.findByName('sourceSets')?.findByName('main')
    if (main == null) {
      project.tasks.register('changesWorkbenchRun') {
        doLast { throw new GradleException("\${project.path} has no JVM main source set to run \${props.cwMain}") }
      }
      return
    }
    project.tasks.register('changesWorkbenchRun', JavaExec) {
      group = 'application'
      description = 'Runs an IntelliJ Application run configuration.'
      classpath = main.runtimeClasspath
      mainClass.set(props.cwMain)
      if (props.cwDir) workingDir = props.cwDir
      args(split(props.cwArgs))
      jvmArgs(split(props.cwJvmArgs))
      standardInput = System.in
    }
  }
}
`;
/** Which Maven runs the project's Maven configurations, with its settings and environment. */
async function mavenContext(project: string, xmls: [string, string][], configured?: string, probe = realProbe()) {
  const workspace = xmls.find(([f]) => f.endsWith(path.join(".idea", "workspace.xml")))?.[1];
  const macros = (text: string) =>
    text.replace(/\$PROJECT_DIR\$/g, project).replace(/\$USER_HOME\$/g, os.homedir());
  const mavenSettings = workspace ? projectMavenSettings(parseXml(workspace), macros) : {};
  const found = await findMaven(probe, configured, mavenSettings);
  const mavenEnv: Record<string, string> = {};
  // The login shell's PATH entries the editor lacks, so Maven finds `java` (and what it runs).
  // Only when the editor's PATH lacks Maven or Java: asking the shell takes a moment.
  const javaOnPath = (probe.env.PATH ?? "")
    .split(path.delimiter)
    .some((d) => d && probe.executable(path.join(d, probe.platform === "win32" ? "java.exe" : "java")));
  const shell = probe.platform === "win32" || (found?.source === "PATH" && (javaOnPath || probe.env.JAVA_HOME)) ? undefined : await probe.shell();
  const have = new Set((probe.env.PATH ?? "").split(path.delimiter));
  const missing = (shell?.path ?? "").split(path.delimiter).filter((d) => d && !have.has(d));
  if (missing.length) mavenEnv.PATH = [probe.env.PATH, ...missing].filter(Boolean).join(path.delimiter);
  const javaHome = findJavaHome(probe, shell?.path);
  if (javaHome) mavenEnv.JAVA_HOME = javaHome;
  return {
    maven: found && mavenCommand(probe, found.file, quote),
    mavenSettings,
    mavenEnv: Object.keys(mavenEnv).length ? mavenEnv : undefined,
  };
}
/**
 * Every shared run configuration file below `root`: `.run/*.xml` in any folder (Android Studio
 * lets each module keep its own) and `.idea/runConfigurations/*.xml`, with the folders that hold
 * an `.idea` (IntelliJ projects of their own).
 */
export async function findRunFiles(root: string) {
  const files: string[] = [];
  const ideaDirs: string[] = [];
  const xmls = async (dir: string) =>
    (await fs.readdir(dir).catch(() => [] as string[]))
      .filter((n) => n.endsWith(".xml"))
      .sort()
      .map((n) => path.join(dir, n));
  let queue = [root];
  let visited = 0;
  for (let depth = 0; depth <= 8 && queue.length && visited < 8000; depth++) {
    const next: string[] = [];
    for (const dir of queue) {
      if (++visited > 8000) break;
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (e.name === ".run") files.push(...(await xmls(path.join(dir, e.name))));
        else if (e.name === ".idea") {
          ideaDirs.push(dir);
          files.push(...(await xmls(path.join(dir, e.name, "runConfigurations"))));
        } else if (!e.name.startsWith(".") && !skipped.has(e.name)) next.push(path.join(dir, e.name));
      }
    }
    queue = next;
  }
  return { files, ideaDirs };
}
/** Run configurations of the repository and of Gradle builds in its subfolders, by name. */
export async function loadRuns(
  root: string,
  initScript = "changes-workbench-run.gradle",
  maven: { home?: string; probe?: Probe } = {},
  shell?: string,
): Promise<RunConfiguration[]> {
  const modules = await findModules(root);
  const found = await findRunFiles(root);
  // A `.run` folder anywhere (a module's own, `feature/pay/.run`) belongs to the IntelliJ project
  // around it: the nearest folder with `.idea` or a Gradle settings file, else the repository.
  const owners = new Set([root, ...modules.map((m) => m.buildRoot), ...found.ideaDirs]);
  const ownerOf = (dir: string) => {
    for (let at = dir; ; at = path.dirname(at)) {
      if (owners.has(at)) return at;
      if (at === root || path.dirname(at) === at) return root;
    }
  };
  const runFiles = new Map<string, string[]>();
  for (const file of found.files) {
    const project = ownerOf(path.dirname(path.dirname(file)));
    runFiles.set(project, [...(runFiles.get(project) ?? []), file]);
  }
  const projects = [...new Set([root, ...modules.map((m) => m.buildRoot), ...runFiles.keys()])].sort(
    (a, b) => a.length - b.length,
  );
  const runs: RunConfiguration[] = [];
  const add = (run: RunConfiguration, project: string) => {
    if (runs.some((r) => r.name === run.name)) {
      // Modules often share a generated name (`ApplicationKt`, `MainKt`): name the module's folder.
      // The same name twice in one folder (`.run` and `.idea`) keeps the first, as IntelliJ does.
      const folder = path.dirname(path.dirname(run.file));
      const where = path.basename(folder) === ".idea" ? project : folder;
      const label = path.relative(root, where);
      if (!label || label.startsWith("..")) return;
      run.name = `${run.name} · ${label}`;
      if (runs.some((r) => r.name === run.name)) return;
    }
    runs.push(run);
  };
  const androidModules = new Set<string>();
  for (const project of projects) {
    const options: Partial<RunContext> = { modules, initScript, shell };
    // The project's own `.run` first, then the modules' ones, then `.idea`.
    const files = [...(runFiles.get(project) ?? [])].sort((a, b) => a.length - b.length || a.localeCompare(b));
    files.push(path.join(project, ".idea", "workspace.xml"));
    const xmls: [string, string][] = [];
    for (const file of files)
      try {
        xmls.push([file, await fs.readFile(file, "utf8")]);
      } catch {}
    if (modules.some((m) => m.kind === "maven") || xmls.some(([, x]) => /Maven/.test(x)))
      Object.assign(options, await mavenContext(project, xmls, maven.home, maven.probe));
    for (const [file, xml] of xmls) {
      let resolved: RunConfiguration[];
      try {
        resolved = resolveRuns(xml, file, project, options);
      } catch (e) {
        // One unreadable file must not hide the others: it shows up with the reason.
        resolved = [{ name: path.basename(file).replace(/(\.run)?\.xml$/, ""), type: "", file, cwd: project, env: {}, reason: `Could not read ${path.relative(root, file)}: ${e instanceof Error ? e.message : String(e)}` }];
      }
      for (const run of resolved) {
        if (run.android) androidModules.add(run.android.module);
        add(run, project);
      }
    }
  }
  // Android Studio creates a run configuration per app module; do the same when none is shared.
  for (const module of modules.filter((m) => m.android)) {
    const run: RunConfiguration = {
      name: path.basename(module.dir),
      type: "AndroidRunConfigurationType",
      file: path.join(module.dir, "build.gradle"),
      cwd: module.buildRoot,
      env: {},
    };
    if (androidModules.has(module.dir)) continue;
    androidRun(run, context(module.buildRoot, { modules, initScript }), module);
    if (runs.some((r) => r.name === run.name))
      run.name = path.relative(root, module.dir) || run.name;
    add(run, module.buildRoot);
  }
  return runs.sort((a, b) => a.name.localeCompare(b.name));
}
