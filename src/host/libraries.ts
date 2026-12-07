import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { Zip } from "./zip";
import type { LibraryQuery } from "../shared";

/** Where a library declaration is: a file on disk, or an entry of a sources archive. */
export type LibraryHit =
  | { kind: "file"; file: string; line: number; column: number }
  | { kind: "zip"; archive: string; entry: string; label: string; line: number; column: number };
export type LibraryAnswer =
  | LibraryHit
  | { kind: "missing-sdk"; packageName: string }
  | undefined;

interface Artifact {
  group: string;
  artifact: string;
  version: string;
  file: string;
}
interface SourceFile {
  text: string;
  hit: (index: number) => LibraryHit;
}
interface IndexFile {
  version: number;
  jars: Record<string, { mtime: number; packages: string[] }>;
}
const INDEX_VERSION = 1;
const escape = (s: string) => s.replace(/[$]/g, "\\$&");
const SDK_PACKAGES = /^(?:android|com\.android|dalvik|org\.json|org\.xmlpull|org\.w3c\.dom|org\.xml\.sax)\./;
const JDK_PACKAGES = /^(?:java|javax|jdk|sun)\./;
/** Kotlin's and Java's default imports. */
export const KOTLIN_DEFAULTS = [
  "kotlin",
  "kotlin.annotation",
  "kotlin.collections",
  "kotlin.comparisons",
  "kotlin.io",
  "kotlin.ranges",
  "kotlin.sequences",
  "kotlin.text",
  "kotlin.jvm",
  "java.lang",
];
export const JAVA_DEFAULTS = ["java.lang"];

/** A type declared in a source text: `class Name`, `interface Name`, `object Name`… */
const typePattern = (name: string) =>
  new RegExp(
    String.raw`^[ \t]*(?:@[\w.]+(?:\([^)]*\))?\s+)*(?:(?:public|private|protected|internal|open|abstract|sealed|non-sealed|strictfp|data|final|static|inner|enum|annotation|value|inline|fun|expect|actual)\s+)*(?:class|interface|object|enum|record|@interface|typealias)\s+` +
      escape(name) +
      String.raw`\b`,
    "m",
  );
/** A function, property or method named `name`, extensions included. */
const memberPattern = (name: string) =>
  new RegExp(
    String.raw`^[ \t]*(?:@[\w.]+(?:\([^)\n]*\))?\s+)*(?:\b(?:(?:public|private|protected|internal|open|abstract|override|final|suspend|inline|operator|infix|external|actual|expect|const|lateinit|tailrec)\s+)*(?:fun|va[lr])\b[^=(\n{]*?[\s.]` +
      "`?" +
      escape(name) +
      "`?" +
      String.raw`\s*[(:=<\n{]|(?!return\b|new\b|throw\b|else\b|case\b)(?:(?:public|protected|private|static|final|abstract|synchronized|native|default)\s+)*(?:<[^>\n]*>\s*)?\w[\w.\[\]<>?, \t]*?[ \t]` +
      escape(name) +
      String.raw`\s*\()`,
    "gm",
  );
/** A Java field or constant, a Kotlin `const val`, or an enum constant: `RED,` `RED(1)`. */
const fieldPattern = (name: string) =>
  new RegExp(
    String.raw`^[ \t]*(?:@[\w.]+(?:\([^)\n]*\))?\s+)*(?:(?:(?:public|protected|private|static|final|volatile|transient)\s+)+[\w.]+(?:<[^()=;\n]*>)?(?:\[\])*\s+` +
      escape(name) +
      String.raw`\s*[=;]` +
      // Enum constants are capitalized; a lowercase name at the start of a line is an argument.
      (/^[A-Z]/.test(name) ? "|" + escape(name) + String.raw`\s*(?:\([^)\n]*\)\s*)?(?:\{|,|;|$)` : "") +
      ")",
    "gm",
  );
const lineColumn = (text: string, index: number) => {
  const before = text.slice(0, index);
  const line = before.split("\n").length - 1;
  return { line, column: index - before.lastIndexOf("\n") - 1 };
};
const compareVersions = (a: string, b: string) => {
  const pa = a.split(/[.-]/),
    pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "",
      y = pb[i] ?? "";
    const nx = Number(x),
      ny = Number(y);
    if (!Number.isNaN(nx) && !Number.isNaN(ny) && nx !== ny) return nx - ny;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};

/**
 * Library and SDK sources for navigation, as Android Studio finds them: the jars Gradle downloaded
 * say which artifact holds a package; its sources jar is taken from Gradle's cache or downloaded
 * once; the Android SDK's and the JDK's sources are read where they are installed.
 */
export class Libraries {
  private packages?: Promise<Map<string, Artifact[]>>;
  private zips = new Map<string, Promise<Zip | undefined>>();
  private kotlinPackages = new Map<string, Promise<Map<string, string[]>>>();
  private downloads = new Map<string, Promise<string | undefined>>();
  constructor(
    private options: {
      storage: string;
      gradleHome: string;
      sdk?: string;
      jdk?: string;
      /** javap, to show classes of libraries without sources. */
      javap?: string;
      download: () => boolean;
      fetch?: (url: string) => Promise<Buffer | undefined>;
    },
  ) {}

  private answers = new Map<string, Promise<LibraryAnswer>>();
  private texts = new Map<string, string>();
  private textBytes = 0;
  /** Answers are remembered; only a missing SDK is asked again, as it may be installed since. */
  find(q: LibraryQuery): Promise<LibraryAnswer> {
    const key = JSON.stringify(q);
    let answer = this.answers.get(key);
    if (!answer) {
      answer = this.search(q).then((a) => (a && a.kind !== "missing-sdk" && q.parameter ? this.parameterOf(a, q.parameter) : a));
      this.answers.set(key, answer);
      void answer.then(
        (a) => a?.kind === "missing-sdk" && this.answers.delete(key),
        () => this.answers.delete(key),
      );
      while (this.answers.size > 4000) this.answers.delete(this.answers.keys().next().value!);
    }
    return answer;
  }
  /** The parameter `name` in the declaration at `hit`, or the declaration itself. */
  private async parameterOf(hit: LibraryHit, name: string): Promise<LibraryHit> {
    const text = hit.kind === "zip" ? await this.read(hit.archive, hit.entry) : await fs.readFile(hit.file, "utf8");
    const lines = text.split("\n");
    const start = lines.slice(0, hit.line).reduce((n, l) => n + l.length + 1, 0) + hit.column;
    const m = new RegExp(String.raw`[(,\s]((?:va[lr]\s+)?)` + escape(name) + String.raw`\s*:`).exec(text.slice(start, start + 6000));
    if (!m) return hit;
    const at = start + m.index + 1 + m[1].length;
    return { ...hit, ...lineColumn(text, at) };
  }
  private async search(q: LibraryQuery): Promise<LibraryAnswer> {
    const seen = new Set<string>();
    if (q.owner) {
      const hit = await this.member(q.owner.name, q.owner.packages, q.name, seen);
      if (hit) return hit;
    }
    // `list.joinToString()`: an extension on the receiver's type or one of its supertypes.
    const receivers = [...new Set([q.owner?.name, ...[...seen].map((t) => t.split(".").at(-1)!)])].filter(
      (r): r is string => Boolean(r),
    );
    let missing: LibraryAnswer;
    // `AdRequest.Builder`, `Icons.Outlined`: a type nested in the owner.
    if (q.owner && /^[A-Z]/.test(q.name))
      for (const pkg of q.owner.packages) {
        const type = await this.typeSource(`${pkg}.${q.owner.name}`, q.name);
        if (type?.kind === "type") return type.file.hit(type.index);
      }
    for (const pkg of q.packages) {
      const type = await this.typeSource(pkg, q.name);
      if (type?.kind === "missing-sdk") missing ??= type;
      else if (type) return type.file.hit(type.index);
    }
    for (const pkg of q.packages) {
      const top = await this.topLevel(pkg, q.name, receivers);
      if (top) return top;
    }
    if (q.owner && SDK_PACKAGES.test(q.owner.packages[0] + ".") && !(await this.sdkSources()))
      return { kind: "missing-sdk", packageName: await this.sdkPackage() };
    return missing;
  }
  /** `name` declared in the type `owner`, or in its supertypes. */
  private async member(owner: string, packages: string[], name: string, seen: Set<string>): Promise<LibraryHit | undefined> {
    if (seen.size > 8) return;
    for (const pkg of packages) {
      if (seen.has(`${pkg}.${owner}`)) continue;
      seen.add(`${pkg}.${owner}`);
      const type = await this.typeSource(pkg, owner);
      if (!type || type.kind === "missing-sdk") continue;
      const { file, index } = type;
      const body = file.text.slice(index);
      const m = memberPattern(name).exec(body) ?? fieldPattern(name).exec(body);
      // Only inside this type's body: a later type of the same file does not count.
      const next = /^(?:public\s+|internal\s+|private\s+)?(?:(?:abstract|open|sealed|data|final)\s+)*(?:class|interface|object)\s+\w+/m.exec(
        body.slice(1),
      );
      if (m && (!next || m.index < next.index + 1)) {
        const at = m.index + m[0].lastIndexOf(name);
        return file.hit(index + at);
      }
      // Supertypes, resolved with this file's imports and package.
      const header = body.slice(0, (body.indexOf("{") + 1 || 400) - 1);
      const supers = [...header.replace(/<[^<>]*>/g, "").matchAll(/(?:extends|implements|:|,)\s*(?:[\w]+\.)*([A-Z]\w*)/g)].map((x) => x[1]);
      const imports = [...file.text.matchAll(/^import\s+(?:static\s+)?([\w.]+)/gm)].map((x) => x[1]);
      const own = /^package\s+([\w.]+)/m.exec(file.text)?.[1] ?? pkg;
      for (const s of supers) {
        const explicit = imports.find((i) => i.endsWith("." + s));
        const where = explicit ? [explicit.slice(0, -s.length - 1)] : [own, ...KOTLIN_DEFAULTS];
        const hit = await this.member(s, where, name, seen);
        if (hit) return hit;
      }
    }
  }
  /** The file declaring type `name` of package `pkg`, and where in it. */
  private async typeSource(
    pkg: string,
    name: string,
  ): Promise<{ kind: "type"; file: SourceFile; index: number } | { kind: "missing-sdk"; packageName: string } | undefined> {
    if (!pkg) return;
    const last = pkg.split(".").at(-1)!;
    // `import android.widget.LinearLayout.LayoutParams`: a nested type.
    if (/^[A-Z]/.test(last)) {
      const outer = await this.typeSource(pkg.split(".").slice(0, -1).join("."), last);
      if (outer?.kind !== "type") return outer;
      const m = typePattern(name).exec(outer.file.text.slice(outer.index));
      return m ? { kind: "type", file: outer.file, index: outer.index + m.index + m[0].lastIndexOf(name) } : outer;
    }
    const dir = pkg.replace(/\./g, "/");
    const found = (file: SourceFile) => {
      const m = typePattern(name).exec(file.text);
      return m ? { kind: "type" as const, file, index: m.index + m[0].lastIndexOf(name) } : undefined;
    };
    if (SDK_PACKAGES.test(pkg + ".") || (JDK_PACKAGES.test(pkg + ".") && !this.options.jdk)) {
      const sources = await this.sdkSources();
      if (!sources) return SDK_PACKAGES.test(pkg + ".") ? { kind: "missing-sdk", packageName: await this.sdkPackage() } : undefined;
      const file = path.join(sources, dir, `${name}.java`);
      const text = await fs.readFile(file, "utf8").catch(() => undefined);
      return text === undefined ? undefined : found({ text, hit: (i) => ({ kind: "file", file, ...lineColumn(text, i) }) });
    }
    if (JDK_PACKAGES.test(pkg + ".") && this.options.jdk) {
      const archive = path.join(this.options.jdk, "lib", "src.zip");
      const zip = await this.zip(archive);
      const entry = zip && [...zip.entries.keys()].find((e) => e.endsWith(`/${dir}/${name}.java`) || e === `${dir}/${name}.java`);
      if (!zip || !entry) return;
      return found(await this.zipFile(zip, archive, entry, "JDK"));
    }
    // The artifacts whose classes include this type; without one (a typealias), the first few.
    const all = await this.artifactsFor(dir, Infinity);
    const holding: Artifact[] = [];
    for (const a of all) if ((await this.classes(a.file)).has(`${dir}/${name}.class`)) holding.push(a);
    for (const a of holding.length ? holding : all.slice(0, 6)) {
      const archive = await this.sourcesJar(a);
      const zip = archive && (await this.zip(archive));
      if (!zip || !archive) continue;
      const label = `${a.artifact}-${a.version}`;
      const named = [...zip.entries.keys()].filter((e) => {
        const base = path.posix.basename(e);
        return (base === `${name}.kt` || base === `${name}.java`) && path.posix.dirname(e).endsWith(dir);
      });
      for (const entry of named) {
        const hit = found(await this.zipFile(zip, archive, entry, label));
        if (hit) return hit;
      }
      if (!(await this.namesIn(zip, archive, pkg, label)).has(name)) continue;
      for (const entry of (await this.kotlinFiles(zip, archive)).get(pkg) ?? []) {
        const hit = found(await this.zipFile(zip, archive, entry, label));
        if (hit) return hit;
      }
    }
    // No sources published (Play Services, closed SDKs): the class decompiled, as Android Studio shows it.
    for (const a of holding) {
      const stub = await this.decompiled(a, pkg, name).catch(() => undefined);
      if (stub) {
        const hit = found(stub);
        if (hit) return hit;
      }
    }
  }
  private classLists = new Map<string, Promise<Set<string>>>();
  /** The `.class` entries of a jar, or of an aar's classes.jar. */
  private classes(file: string) {
    let set = this.classLists.get(file);
    if (!set) {
      set = (async () => {
        let zip = await Zip.open(file);
        try {
          if (file.endsWith(".aar")) {
            const inner = zip.entries.has("classes.jar") ? await zip.read("classes.jar") : undefined;
            await zip.close();
            if (!inner) return new Set<string>();
            zip = await Zip.fromBuffer(inner);
          }
          return new Set([...zip.entries.keys()].filter((e) => e.endsWith(".class")));
        } finally {
          await zip.close();
        }
      })().catch(() => new Set<string>());
      this.classLists.set(file, set);
      while (this.classLists.size > 400) this.classLists.delete(this.classLists.keys().next().value!);
    }
    return set;
  }
  /** A Java view of a class without sources, from `javap`, with its nested classes. */
  private async decompiled(a: Artifact, pkg: string, name: string): Promise<SourceFile | undefined> {
    const javap = this.options.javap ?? (this.options.jdk && path.join(this.options.jdk, "bin", process.platform === "win32" ? "javap.exe" : "javap"));
    if (!javap) return;
    const dir = pkg.replace(/\./g, "/");
    const file = path.join(this.options.storage, "decompiled", a.group, `${a.artifact}-${a.version}`, dir, `${name}.java`);
    const cached = await fs.readFile(file, "utf8").catch(() => undefined);
    const source = (text: string): SourceFile => ({ text, hit: (i) => ({ kind: "file", file, ...lineColumn(text, i) }) });
    if (cached !== undefined) return source(cached);
    let jar = a.file;
    if (a.file.endsWith(".aar")) {
      jar = path.join(this.options.storage, "classes", a.group, `${a.artifact}-${a.version}.jar`);
      if (!(await fs.stat(jar).catch(() => undefined))) {
        const aar = await Zip.open(a.file);
        try {
          await fs.mkdir(path.dirname(jar), { recursive: true });
          await fs.writeFile(jar, await aar.read("classes.jar"));
        } finally {
          await aar.close();
        }
      }
    }
    const nested = [...(await this.classes(a.file))]
      .filter((e) => e.startsWith(`${dir}/${name}$`) && !/\$\d/.test(e))
      .map((e) => e.slice(0, -6).replace(/\//g, "."));
    const out = await new Promise<string>((resolve, reject) =>
      execFile(javap, ["-protected", "-cp", jar, `${pkg}.${name}`, ...nested.slice(0, 60)], { maxBuffer: 16 * 1024 * 1024, timeout: 20000 }, (e, stdout) =>
        e && !stdout ? reject(e) : resolve(stdout),
      ),
    );
    if (!out.trim()) return;
    const text = [
      `// ${name}: decompiled from ${a.group}:${a.artifact}:${a.version} (the library publishes no sources).`,
      `package ${pkg};`,
      "",
      out
        .replace(/^Compiled from .*\n/gm, "")
        // `class com.x.AdRequest$Builder` → `class Builder`, so the declarations can be found.
        .replace(/\b(class|interface|enum|@interface)\s+(?:[\w$]+[.$])*(\w+)/g, "$1 $2"),
    ].join("\n");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    return source(text);
  }
  /**
   * A top-level function or property of package `pkg`, as Kotlin files declare them: public ones
   * first, in a file named after it first, and extensions on `receivers` first.
   */
  private async topLevel(pkg: string, name: string, receivers: string[] = []): Promise<LibraryHit | undefined> {
    if (!pkg || SDK_PACKAGES.test(pkg + ".") || JDK_PACKAGES.test(pkg + ".")) return;
    const onReceiver = receivers.length
      ? new RegExp(String.raw`[\s.<](?:${receivers.map(escape).join("|")})(?:<[^\n]*?>)?\??\.` + "`?" + escape(name) + String.raw`\b`)
      : undefined;
    for (const a of await this.artifactsFor(pkg.replace(/\./g, "/"))) {
      const archive = await this.sourcesJar(a);
      const zip = archive && (await this.zip(archive));
      if (!zip || !archive) continue;
      if (!(await this.namesIn(zip, archive, pkg, `${a.artifact}-${a.version}`)).has(name)) continue;
      const entries = [...((await this.kotlinFiles(zip, archive)).get(pkg) ?? [])].sort(
        (x, y) => Number(path.posix.basename(y) === `${name}.kt`) - Number(path.posix.basename(x) === `${name}.kt`),
      );
      let fallback: LibraryHit | undefined;
      let hidden: LibraryHit | undefined;
      for (const entry of entries) {
        const file = await this.zipFile(zip, archive, entry, `${a.artifact}-${a.version}`);
        for (const m of file.text.matchAll(memberPattern(name))) {
          const hit = file.hit(m.index + m[0].lastIndexOf(name));
          if (/\b(?:private|internal)\b/.test(m[0])) {
            hidden ??= hit;
            continue;
          }
          if (!onReceiver || onReceiver.test(m[0])) return hit;
          fallback ??= hit;
        }
      }
      if (fallback ?? hidden) return fallback ?? hidden;
    }
  }
  private async zipFile(zip: Zip, archive: string, entry: string, label: string): Promise<SourceFile> {
    const key = `${archive}\0${entry}`;
    let text = this.texts.get(key);
    if (text === undefined) {
      text = await zip.text(entry);
      this.texts.set(key, text);
      this.textBytes += text.length;
      // About 64 MB of source text at most.
      while (this.textBytes > 32 * 1024 * 1024 && this.texts.size > 1) {
        const [k, v] = this.texts.entries().next().value!;
        this.texts.delete(k);
        this.textBytes -= v.length;
      }
    } else {
      this.texts.delete(key);
      this.texts.set(key, text);
    }
    return { text, hit: (i) => ({ kind: "zip", archive, entry, label, ...lineColumn(text, i) }) };
  }
  private declared = new Map<string, Promise<Set<string>>>();
  /** Names a package's Kotlin files declare, so a name they lack is skipped without a scan. */
  private namesIn(zip: Zip, archive: string, pkg: string, label: string) {
    const key = `${archive}\0${pkg}`;
    let names = this.declared.get(key);
    if (!names) {
      names = (async () => {
        const set = new Set<string>();
        for (const entry of (await this.kotlinFiles(zip, archive)).get(pkg) ?? []) {
          const { text } = await this.zipFile(zip, archive, entry, label);
          for (const m of text.matchAll(/\b(?:fun|va[lr]|class|interface|object|typealias)\b[^=(\n{]*?[\s.]`?(\w+)`?\s*(?=[(:={\n]|<(?![^>\n]*>\??\.)|$)/gm)) set.add(m[1]);
        }
        return set;
      })();
      this.declared.set(key, names);
    }
    return names;
  }
  /** Kotlin files by the package they declare (their folders need not match it). */
  private kotlinFiles(zip: Zip, archive: string) {
    let map = this.kotlinPackages.get(archive);
    if (!map) {
      map = (async () => {
        const out = new Map<string, string[]>();
        for (const name of zip.entries.keys()) {
          if (!name.endsWith(".kt")) continue;
          const head = (await zip.text(name).catch(() => "")).slice(0, 8000);
          const pkg = /^\s*package\s+([\w.]+)/m.exec(head)?.[1] ?? "";
          const list = out.get(pkg);
          list ? list.push(name) : out.set(pkg, [name]);
        }
        return out;
      })();
      this.kotlinPackages.set(archive, map);
    }
    return map;
  }
  /** Closes the archives kept open. */
  async close() {
    const open = [...this.zips.values()];
    this.zips.clear();
    await Promise.all(open.map((z) => z.then((x) => x?.close()).catch(() => {})));
  }
  zip(file: string) {
    let z = this.zips.get(file);
    if (!z) {
      z = Zip.open(file).catch(() => undefined);
      this.zips.set(file, z);
      // A few archives open at a time.
      while (this.zips.size > 24) {
        const [oldest, value] = this.zips.entries().next().value!;
        this.zips.delete(oldest);
        void value.then((x) => x?.close());
      }
    }
    return z;
  }
  async read(archive: string, entry: string) {
    const zip = await this.zip(archive);
    if (!zip) throw new Error(`Cannot open ${archive}`);
    return zip.text(entry);
  }
  private async sdkSources() {
    if (!this.options.sdk) return;
    const dirs = await fs.readdir(path.join(this.options.sdk, "sources")).catch(() => [] as string[]);
    const best = dirs.filter((d) => d.startsWith("android-")).sort((a, b) => compareVersions(b.slice(8), a.slice(8)))[0];
    return best && path.join(this.options.sdk, "sources", best);
  }
  /** The SDK Manager package with sources for the newest installed platform. */
  async sdkPackage() {
    const dirs = this.options.sdk ? await fs.readdir(path.join(this.options.sdk, "platforms")).catch(() => [] as string[]) : [];
    const best = dirs.filter((d) => d.startsWith("android-")).sort((a, b) => compareVersions(b.slice(8), a.slice(8)))[0];
    return `sources;${best ?? "android-36"}`;
  }

  /** Gradle's jars and aars by the packages their classes are in; read once, kept on disk. */
  private async artifactsFor(dir: string, limit = 12) {
    this.packages ??= this.indexPackages();
    const list = (await this.packages).get(dir) ?? [];
    // The newest version of each artifact.
    const best = new Map<string, Artifact>();
    for (const a of list) {
      const key = `${a.group}:${a.artifact}`;
      const old = best.get(key);
      if (!old || compareVersions(a.version, old.version) > 0) best.set(key, a);
    }
    return [...best.values()].slice(0, limit);
  }
  private async indexPackages() {
    const root = path.join(this.options.gradleHome, "caches", "modules-2", "files-2.1");
    const cacheFile = path.join(this.options.storage, "library-packages.json");
    const saved: IndexFile = await fs
      .readFile(cacheFile, "utf8")
      .then((t) => JSON.parse(t) as IndexFile)
      .catch(() => ({ version: INDEX_VERSION, jars: {} }));
    const jars: IndexFile["jars"] = saved.version === INDEX_VERSION ? saved.jars : {};
    const next: IndexFile = { version: INDEX_VERSION, jars: {} };
    const map = new Map<string, Artifact[]>();
    const list = async (d: string) => fs.readdir(d).catch(() => [] as string[]);
    for (const group of await list(root))
      for (const artifact of await list(path.join(root, group)))
        for (const version of await list(path.join(root, group, artifact)))
          for (const hash of await list(path.join(root, group, artifact, version)))
            for (const name of await list(path.join(root, group, artifact, version, hash))) {
              if (!/\.(jar|aar)$/.test(name) || /-(sources|javadoc)\.jar$/.test(name)) continue;
              const file = path.join(root, group, artifact, version, hash, name);
              const mtime = (await fs.stat(file).catch(() => undefined))?.mtimeMs ?? 0;
              let entry = jars[file];
              if (!entry || entry.mtime !== mtime) entry = { mtime, packages: await this.classPackages(file).catch(() => []) };
              next.jars[file] = entry;
              const a = { group, artifact, version, file };
              for (const p of entry.packages) {
                const l = map.get(p);
                l ? l.push(a) : map.set(p, [a]);
              }
            }
    await fs.mkdir(this.options.storage, { recursive: true });
    await fs.writeFile(cacheFile, JSON.stringify(next)).catch(() => {});
    return map;
  }
  private async classPackages(file: string) {
    let zip = await Zip.open(file);
    try {
      if (file.endsWith(".aar")) {
        const inner = zip.entries.has("classes.jar") ? await zip.read("classes.jar") : undefined;
        await zip.close();
        if (!inner) return [];
        zip = await Zip.fromBuffer(inner);
      }
      const dirs = new Set<string>();
      for (const name of zip.entries.keys()) if (name.endsWith(".class") && !name.startsWith("META-INF/")) dirs.add(path.posix.dirname(name));
      return [...dirs];
    } finally {
      await zip.close();
    }
  }
  /** The artifact's sources jar: Gradle's copy, one downloaded before, or a new download. */
  private sourcesJar(a: Artifact) {
    const key = `${a.group}:${a.artifact}:${a.version}`;
    let p = this.downloads.get(key);
    if (!p) {
      p = (async () => {
        const name = `${a.artifact}-${a.version}-sources.jar`;
        const versionDir = path.dirname(path.dirname(a.file));
        for (const hash of await fs.readdir(versionDir).catch(() => [] as string[])) {
          const f = path.join(versionDir, hash, name);
          if (await fs.stat(f).then(() => true, () => false)) return f;
        }
        const stored = path.join(this.options.storage, "sources", a.group, name);
        if (await fs.stat(stored).then(() => true, () => false)) return stored;
        if (!this.options.download() || !this.options.fetch) return;
        const rel = `${a.group.replace(/\./g, "/")}/${a.artifact}/${a.version}/${name}`;
        for (const repo of ["https://dl.google.com/dl/android/maven2", "https://repo1.maven.org/maven2"]) {
          const body = await this.options.fetch(`${repo}/${rel}`).catch(() => undefined);
          if (!body) continue;
          await fs.mkdir(path.dirname(stored), { recursive: true });
          await fs.writeFile(stored, body);
          return stored;
        }
      })();
      this.downloads.set(key, p);
      // Not published, or offline: asked again only after a while.
      void p.then((r) => {
        if (!r) setTimeout(() => this.downloads.delete(key), 10 * 60 * 1000).unref?.();
      });
    }
    return p;
  }
}

/** Where `word` is declared in this source text, if it is. */
export function declarationIn(text: string, word: string) {
  const type = typePattern(word).exec(text);
  if (type) return type.index + type[0].lastIndexOf(word);
  const member = memberPattern(word).exec(text) ?? fieldPattern(word).exec(text);
  if (member) return member.index + member[0].lastIndexOf(word);
}
/** A library query for a name used in a library source file, from that file's imports. */
export function queryFromSource(text: string, word: string, java: boolean): LibraryQuery {
  const imports = [...text.matchAll(/^import\s+(?:static\s+)?([\w.*]+)(?:\s+as\s+(\w+))?/gm)];
  const explicit = imports.find((m) => m[2] === word || (!m[2] && m[1].endsWith("." + word)));
  if (explicit) {
    const parts = explicit[1].split(".");
    return { name: parts.at(-1)!, packages: [parts.slice(0, -1).join(".")] };
  }
  const own = /^\s*package\s+([\w.]+)/m.exec(text)?.[1] ?? "";
  const wildcards = imports.filter((m) => m[1].endsWith(".*")).map((m) => m[1].slice(0, -2));
  return { name: word, packages: [...new Set([own, ...wildcards, ...(java ? JAVA_DEFAULTS : KOTLIN_DEFAULTS)])].filter(Boolean) };
}
/** The declaration at `line` with the comment above it, for a hover. */
export function declarationSnippet(text: string, line: number) {
  const lines = text.split("\n");
  const signature: string[] = [];
  for (let i = line; i < Math.min(lines.length, line + 6); i++) {
    const l = lines[i];
    const stop = l.search(/[{=]\s*$|\)\s*\{|\s=\s/);
    signature.push(stop >= 0 ? l.slice(0, stop + (l[stop] === ")" ? 1 : 0)).trimEnd() : l);
    if (stop >= 0 || /[;{]\s*$/.test(l)) break;
  }
  let doc = "";
  let j = line - 1;
  while (j >= 0 && /^\s*@/.test(lines[j])) j--;
  if (j >= 0 && /\*\/\s*$/.test(lines[j])) {
    const end = j;
    while (j >= 0 && !/\/\*\*/.test(lines[j])) j--;
    doc = lines
      .slice(Math.max(j, 0), end + 1)
      .join("\n")
      .replace(/^\s*\/\*\*\s?|\s*\*\/\s*$/g, "")
      .replace(/^\s*\* ?/gm, "")
      .replace(/<\/?p>/g, "\n")
      .replace(/\{@(?:link|code)\s+([^}]+)\}/g, "`$1`")
      .trim();
  }
  const indent = signature[0]?.match(/^\s*/)?.[0].length ?? 0;
  return { signature: signature.map((l) => l.slice(Math.min(indent, l.match(/^\s*/)![0].length))).join("\n"), doc };
}
