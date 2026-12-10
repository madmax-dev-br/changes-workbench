import { Worker } from "node:worker_threads";
import path from "node:path";
import * as fs from "node:fs/promises";
import { hash, inside, type Buffers } from "./git";
import { RG_OK, run } from "./process";
import type { LibraryQuery, ParsedFile, Navigation, SymbolInfo } from "../shared";
import { JAVA_DEFAULTS, KOTLIN_DEFAULTS } from "./libraries";
interface CacheEntry {
  digest: string;
  parsed: ParsedFile;
  bytes: number;
}
const escape = (word: string) => word.replace(/[$]/g, "\\$&");
/** A line declaring `word` in Kotlin (including extensions such as `fun Double.toMoney`) or Java. */
export const declarationPattern = (word: string) =>
  String.raw`(?:\b(?:fun|va[lr]|class|interface|object|typealias)\b[^=(\n]*?[\s.]` +
  escape(word) +
  String.raw`\b|\b[\w>\]]+\s+` +
  escape(word) +
  String.raw`\s*[(;=])`;
/** `fun Double.toMoney()` or `val String.initials`: declared on a receiver type. */
const isExtension = (symbol: SymbolInfo, word: string) =>
  new RegExp(
    String.raw`\b(?:fun|va[lr])\b[^(=:]*\.\s*` +
      "`?" +
      escape(word) +
      String.raw`\b`,
  ).test(symbol.signature);
const reEscape = (word: string) => word.replace(/[$]/g, "\\$&");
const KEYWORDS = new Set(
  "package import class interface object fun val var if else when return for while do try catch finally throw this super null true false is as in by override private public protected internal open abstract sealed data companion const lateinit suspend inline enum annotation typealias static final void new extends implements instanceof switch case default break continue synchronized volatile transient native throws boolean int long short byte char float double".split(" "),
);
const LOCAL_KINDS = ["variable", "parameter", "formal_parameter"];
const TYPE_KINDS = ["class", "interface", "enum", "object", "record", "type_alias"];
/** The type a declaration's signature gives `name`: `name: Type`, `name = Type(…)`, `Type name`. */
export function declaredType(signature: string, name: string) {
  const n = reEscape(name);
  const last = (t: string) => t.split(".").at(-1)!;
  const kotlin = new RegExp(String.raw`\b${n}\s*:\s*([\w.]+)`).exec(signature);
  if (kotlin && /^[A-Z]/.test(last(kotlin[1]))) return last(kotlin[1]);
  const java = new RegExp(String.raw`(?:^|[\s(,])([A-Z][\w.]*)(?:<[^;=\n]*>)?(?:\[\])*\s+${n}\b`).exec(signature);
  if (java) return last(java[1]);
  const ctor = new RegExp(
    String.raw`\b${n}\b[^=\n]*=\s*(?:new\s+)?(?:[\w.]+\.)?([A-Z]\w*)\s*(?:<[^>\n]*>)?\s*[({]`,
  ).exec(signature);
  if (ctor) return ctor[1];
  // `val vm by viewModels<MainViewModel>()`
  const by = /\bby\s+\w+\s*<\s*(?:[\w.]+\.)?([A-Z]\w*)/.exec(signature);
  if (by) return by[1];
}
/** Supertypes named in a class header: `class A(...) : B(), C` or `class A extends B implements C`. */
export function supertypes(signature: string) {
  const header = signature.replace(/\{[^]*$/, "");
  const java = /\b(?:extends|implements)\b([^{]*)/.exec(header);
  let list = java?.[1];
  if (!list) {
    // The first `:` outside parentheses and type parameters.
    let depth = 0;
    for (let i = 0; i < header.length; i++) {
      const c = header[i];
      if (c === "(" || c === "<") depth++;
      else if (c === ")" || c === ">") depth--;
      else if (c === ":" && depth === 0) {
        list = header.slice(i + 1);
        break;
      }
    }
  }
  if (!list) return [];
  return [...list.replace(/<[^<>]*>/g, "").matchAll(/(?:^|[\s,])(?:[\w]+\.)*([A-Z]\w*)/g)].map((m) => m[1]);
}
/** Where the name of the call around `offset` starts, when `offset` is inside its parentheses. */
export function enclosingCall(text: string, offset: number) {
  let depth = 0;
  for (let i = offset - 1; i >= 0 && offset - i < 4000; i--) {
    const c = text[i];
    if (c === ")" || c === "]") depth++;
    else if (c === "[") depth--;
    else if (c === "(") {
      if (depth) {
        depth--;
        continue;
      }
      // `foo(`, `foo<T>(`, `@Foo(`
      const head = text.slice(Math.max(0, i - 200), i);
      const m = /([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\s*$/.exec(head);
      return m ? i - head.length + m.index : undefined;
    } else if ((c === "{" || c === "}" || c === ";") && depth === 0) return;
  }
}
interface StaticChain {
  /** The package written before the type, or the whole chain when it has no type. */
  pkg?: string;
  type?: string;
  /** Types nested in `type`, outermost first (`Build.VERSION`: ["VERSION"]). */
  nested: string[];
}
/**
 * A receiver that names a type rather than a value: `Build.VERSION`, `MeasurePhase`,
 * `android.os.Build`, or a bare package such as `com.shop.core`. Undefined for values (`cart`,
 * `list.first()`), told apart by `isValue` for the first name.
 */
export function staticChain(receiver: string, isValue: (name: string) => boolean, roots?: Set<string>): StaticChain | undefined {
  const m = /(?:^|[^\w$.\])?!])\s*((?:[A-Za-z_][\w$]*\s*\.\s*)*[A-Za-z_][\w$]*)$/.exec(receiver);
  if (!m) return;
  const parts = m[1].split(/\s*\.\s*/);
  if (["this", "super", "it"].includes(parts[0]) || isValue(parts[0])) return;
  const k = parts.findIndex((p) => /^[A-Z]/.test(p));
  if (k < 0) return parts.length > 1 && (!roots || roots.has(parts[0])) ? { pkg: parts.join("."), nested: [] } : undefined;
  if (k > 0 && roots && !roots.has(parts[0])) return;
  // A lowercase name after the type is a nested type only when it is not a member: `Manifest.permission`.
  const pkg = k > 0 ? parts.slice(0, k).join(".") : undefined;
  return { pkg, type: parts[k], nested: parts.slice(k + 1) };
}
/** The job's answer, or "Cancelled" as soon as this caller's signal aborts (the job goes on). */
function untilAborted<T>(job: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return job;
  if (signal.aborted) return Promise.reject(new Error("Cancelled"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("Cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    job.then(
      (v) => {
        signal.removeEventListener("abort", abort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", abort);
        reject(e);
      },
    );
  });
}
export interface IndexedDeclaration {
  path: string;
  type: boolean;
}
export class Navigator {
  private worker?: Worker;
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve: (value: ParsedFile) => void; reject: (e: Error) => void }
  >();
  private answers = new Map<string, Navigation>();
  private resolving = new Map<string, { promise: Promise<Navigation>; controller: AbortController; waiters: number }>();
  private parsing = new Map<string, Promise<ParsedFile>>();
  private cache = new Map<string, CacheEntry>();
  private bytes = 0;
  private files?: Promise<string[]>;
  public stats = { parses: 0, hits: 0, filesListed: 0, searches: 0 };
  /** ripgrep from VS Code or Cursor; Git's grep is used without it. */
  public ripgrep?: string;
  /** Files declaring a name, from the declaration index; undefined while it is not ready. */
  public declarations?: (name: string) => Promise<IndexedDeclaration[] | undefined>;
  constructor(
    private root: string,
    private dist: string,
    private assets: string,
    private getBuffers: () => Buffers = () => new Map(),
    private limit = 64 * 1024 * 1024,
  ) {}
  private start() {
    if (this.worker) return;
    this.worker = new Worker(path.join(this.dist, "parser-worker.cjs"), {
      workerData: { assets: this.assets },
    });
    this.worker.on("message", ({ id, result, error }) => {
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      error ? request.reject(new Error(error)) : request.resolve(result);
    });
    this.worker.on("error", (error) => {
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
      this.worker = undefined;
    });
  }
  async parse(
    file: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<ParsedFile> {
    if (signal?.aborted) throw new Error("Cancelled");
    const digest = hash(text),
      entry = this.cache.get(file);
    if (entry?.digest === digest) {
      this.stats.hits++;
      this.cache.delete(file);
      this.cache.set(file, entry);
      return entry.parsed;
    }
    if (Buffer.byteLength(text) > 2 * 1024 * 1024)
      throw new Error("File too large for lightweight navigation");
    // One parse per file version: a ⌘-hover that was cancelled leaves its parse to the click
    // that follows, instead of queueing the same work again behind it in the worker.
    const key = `${file}\0${digest}`;
    let job = this.parsing.get(key);
    if (!job) {
      this.start();
      const id = ++this.nextId;
      this.stats.parses++;
      job = new Promise<ParsedFile>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.worker!.postMessage({ id, file, text });
      }).then((parsed) => {
        const old = this.cache.get(file);
        if (old) {
          this.bytes -= old.bytes;
          this.cache.delete(file);
        }
        const bytes = Buffer.byteLength(text) + JSON.stringify(parsed).length * 2;
        this.cache.set(file, { digest, parsed, bytes });
        this.bytes += bytes;
        while (this.bytes > this.limit && this.cache.size) {
          const k = this.cache.keys().next().value!;
          this.bytes -= this.cache.get(k)!.bytes;
          this.cache.delete(k);
        }
        return parsed;
      });
      this.parsing.set(key, job);
      void job.finally(() => this.parsing.delete(key)).catch(() => {});
    }
    return untilAborted(job, signal);
  }
  async importedFiles(file: string, text: string, signal?: AbortSignal) {
    const parsed = await this.parse(file, text, signal);
    const wanted = new Map<string, string>();
    for (const i of parsed.imports) {
      const parts = i.path.split(".");
      const name = parts.at(-1)!;
      if (name !== "*" && /^[A-Z]/.test(name))
        wanted.set(name, parts.slice(0, -1).join("/"));
    }
    if (!wanted.size) return [];
    const files = await this.listFiles();
    return files.filter((f) => {
      const name = path.basename(f).replace(/\.(kt|kts|java)$/, "");
      const pkg = wanted.get(name);
      return pkg !== undefined && path.dirname(f).endsWith(pkg);
    });
  }
  /**
   * Files a definition lookup in `file` depends on: the likely targets, then what the file and the
   * targets import or share a package with (their types pick overloads and member receivers).
   */
  async relatedFiles(
    file: string,
    text: string,
    targets: string[],
    signal?: AbortSignal,
  ) {
    const files = await this.listFiles();
    const siblings = (of: string) =>
      files
        .filter((f) => f !== of && path.dirname(f) === path.dirname(of))
        .slice(0, 8);
    const local = targets.filter((t) => !/^[a-z][\w+.-]*:/i.test(t));
    const related = [
      ...local,
      ...(await this.importedFiles(file, text, signal)),
      ...siblings(file),
    ];
    for (const target of local.slice(0, 4)) {
      if (signal?.aborted) throw new Error("Cancelled");
      const source = await this.read(target).catch(() => undefined);
      if (source === undefined) continue;
      related.push(
        ...(await this.importedFiles(target, source, signal).catch(() => [])),
        ...siblings(target),
      );
    }
    return [...new Set(related)].filter((f) => f !== file).slice(0, 24);
  }
  invalidateFiles() {
    this.files = undefined;
    this.answers.clear();
  }
  /** Kotlin and Java files containing `pattern` (a regex when `regex`, else a whole word). */
  private async grep(pattern: string, regex: boolean, signal?: AbortSignal) {
    const globs = ["*.kt", "*.kts", "*.java"];
    try {
      const out = this.ripgrep
        ? await run(
            this.ripgrep,
            [
              "-l",
              "--null",
              "--no-messages",
              ...globs.flatMap((g) => ["-g", g]),
              ...(regex ? ["-e", pattern] : ["-F", "-w", "-e", pattern]),
              "./",
            ],
            this.root,
            { signal, timeout: 30000, maxBytes: 16 * 1024 * 1024, okCodes: RG_OK },
          )
        : await run(
            "git",
            [
              "grep",
              "-l",
              "-z",
              "--untracked",
              ...(regex ? ["-P", "-e", pattern] : ["-F", "-w", "-e", pattern]),
              "--",
              ...globs,
            ],
            this.root,
            // git grep exits 1 when nothing matched.
            { signal, timeout: 30000, maxBytes: 16 * 1024 * 1024, okCodes: [0, 1] },
          );
      return out
        .toString()
        .split("\0")
        .filter(Boolean)
        .map((f) => f.replace(/^\.\//, ""));
    } catch (e) {
      if (signal?.aborted) throw e;
      console.warn("Navigation search failed:", e);
      return [];
    }
  }
  async listFiles() {
    // ripgrep walks into submodules and nested repositories too, still honoring .gitignore.
    this.files ??= (this.ripgrep
      ? run(
          this.ripgrep,
          ["--files", "--null", "--no-messages", "-g", "*.kt", "-g", "*.kts", "-g", "*.java"],
          this.root,
          { timeout: 120000, maxBytes: 64 * 1024 * 1024, okCodes: RG_OK },
        ).then((b) => Buffer.from(b.toString().replace(/(^|\0)\.\//g, "$1")))
      : run(
      "git",
      [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        "*.kt",
        "*.kts",
        "*.java",
      ],
      this.root,
    ))
      .then((b) => {
        const files = [...new Set(b.toString().split("\0").filter(Boolean))];
        this.stats.filesListed = files.length;
        return files;
      })
      .catch((e) => {
        this.files = undefined;
        throw e;
      });
    return this.files;
  }
  private async read(file: string) {
    const full = path.resolve(this.root, file);
    if (!inside(this.root, full)) throw new Error("Outside workspace");
    const buffer = this.getBuffers().get(full);
    if (buffer) return buffer.text;
    const real = await fs.realpath(full);
    if (!inside(await fs.realpath(this.root), real))
      throw new Error("Symlink outside workspace");
    const stat = await fs.stat(real);
    if (stat.size > 2 * 1024 * 1024) throw new Error("File too large");
    return fs.readFile(real, "utf8");
  }
  async resolve(
    file: string,
    text: string,
    line: number,
    column: number,
    signal?: AbortSignal,
  ): Promise<Navigation> {
    if (signal?.aborted) throw new Error("Cancelled");
    const key = JSON.stringify([file, hash(text), line, column]);
    const cached = this.answers.get(key);
    if (cached) {
      this.stats.hits++;
      this.answers.delete(key);
      this.answers.set(key, cached);
      return cached;
    }
    // The editor asks the same position several times at once (⌘-hover underline, hover, the
    // click itself): they share one search, which stops only when every one of them gave up.
    let job = this.resolving.get(key);
    if (!job) {
      const controller = new AbortController();
      const shared = {
        controller,
        waiters: 0,
        promise: this.resolveUncached(file, text, line, column, controller.signal).then((result) => {
          this.answers.set(key, result);
          while (this.answers.size > 256)
            this.answers.delete(this.answers.keys().next().value!);
          return result;
        }),
      };
      job = shared;
      this.resolving.set(key, shared);
      void shared.promise.finally(() => this.resolving.delete(key)).catch(() => {});
    }
    const current = job;
    current.waiters++;
    const leave = () => {
      if (--current.waiters <= 0 && !this.answers.has(key)) {
        current.controller.abort();
        this.resolving.delete(key);
      }
    };
    signal?.addEventListener("abort", leave, { once: true });
    try {
      return await untilAborted(current.promise, signal);
    } finally {
      if (!signal?.aborted) {
        signal?.removeEventListener("abort", leave);
        current.waiters--;
      }
    }
  }
  private async resolveUncached(
    file: string,
    text: string,
    line: number,
    column: number,
    signal?: AbortSignal,
  ): Promise<Navigation> {
    const lines = text.split("\n");
    const selected = lines[line] ?? "";
    const col = Math.min(column, selected.length);
    const left = selected.slice(0, col).match(/[\w$`]+$/)?.[0] ?? "";
    const right = selected.slice(col).match(/^[\w$`]+/)?.[0] ?? "";
    const word = (left + right).replace(/`/g, "");
    const none = (note?: string): Navigation => ({ word, candidates: [], confidence: "none", note });
    if (!word || KEYWORDS.has(word)) return none();
    const offset =
      lines.slice(0, line).reduce((n, s) => n + s.length + 1, 0) + col;
    const parsed = await this.parse(file, text, signal);
    // `import a.b.C` and `package a.b` are qualified names, not member calls.
    const qualified = /^\s*(?:import|package)\b/.test(selected);
    const memberAccess =
      !qualified && /\.\s*$/.test(selected.slice(0, col - left.length));
    const locals = parsed.symbols.filter(
      (s) =>
        s.name === word &&
        offset >= s.scopeStart &&
        offset <= s.scopeEnd &&
        (!LOCAL_KINDS.includes(s.kind) || s.start <= offset),
    );
    // On a declaration's own name: that declaration.
    const self = parsed.symbols.find((s) => s.name === word && s.start <= offset && offset <= s.end);
    if (self) return { word, candidates: [self], confidence: "local" };
    // `Text(text = …)`: a named argument is the parameter of the function called.
    const end = offset - left.length + (left + right).length;
    if (!memberAccess && /^\s*=(?!=)/.test(text.slice(end, end + 40))) {
      const call = enclosingCall(text, offset - left.length);
      if (call !== undefined) {
        const before = text.slice(0, call);
        const callLine = before.split("\n").length - 1;
        const callee = await this.resolve(file, text, callLine, call - before.lastIndexOf("\n") - 1 + 1, signal);
        const params: SymbolInfo[] = [];
        for (const fn of callee.candidates) {
          const owner = fn.path === file ? parsed : await this.parseFile(fn.path, signal).catch(() => undefined);
          for (const s of owner?.symbols ?? [])
            if (s.name === word && ["parameter", "property", "formal_parameter"].includes(s.kind) && s.start > fn.start && s.line <= fn.endLine)
              params.push(s);
        }
        if (params.length) return { word, candidates: params, confidence: params.length === 1 ? "local" : "candidate" };
        if (callee.library) return { ...none(), library: { ...callee.library, parameter: word } };
      }
    }
    if (locals.length && !memberAccess) {
      const nearest = Math.min(...locals.map((s) => s.scopeEnd - s.scopeStart));
      const candidates = locals.filter(
        (s) => s.scopeEnd - s.scopeStart === nearest,
      );
      return {
        word,
        candidates,
        confidence: candidates.length === 1 ? "local" : "candidate",
      };
    }
    const found = (candidates: SymbolInfo[], sure: boolean): Navigation => ({
      word,
      candidates,
      confidence: sure && candidates.length === 1 ? "import" : "candidate",
    });
    const enclosing = parsed.symbols
      .filter((s) => TYPE_KINDS.includes(s.kind) && s.line <= line && s.endLine >= line)
      .sort((a, b) => b.line - a.line)[0];
    // `calc.total()`: the receiver's type, then the member in that class or its supertypes.
    let receiverType: string | undefined;
    let statics: StaticChain | undefined;
    const java = file.endsWith(".java");
    if (memberAccess) {
      const receiver = selected
        .slice(0, col - left.length)
        .replace(/\s*(?:\?\.|!!\.|\.)\s*$/, "");
      const roots = new Set([
        ...["java", "javax", "kotlin", "kotlinx", "android", "androidx", "com", "org", "net", "io", "dev", "br", "me"],
        ...[parsed.packageName, ...parsed.imports.map((i) => i.path)].map((p) => p.split(".")[0]).filter(Boolean),
      ]);
      statics = staticChain(
        receiver,
        (name) => parsed.symbols.some((s) => s.name === name && offset >= s.scopeStart && offset <= s.scopeEnd && !TYPE_KINDS.includes(s.kind)),
        roots,
      );
      // `com.shop.core.Cart` or `kotlin.math.max`: a name qualified with its package.
      if (statics && !statics.type) {
        const pkg = statics.pkg!;
        const inPackage = await this.inPackage(word, pkg, signal);
        if (inPackage.length) return found(inPackage, true);
        return { ...none(`${pkg}.${word} is in a library.`), library: { name: word, packages: [pkg] } };
      }
      receiverType =
        statics && !statics.nested.length
          ? statics.type
          : ((await this.typeOf(receiver, parsed, offset, line, new Set(), signal)) ?? statics?.nested.at(-1));
      if (receiverType) {
        const members = await this.memberOf(receiverType, word, parsed, signal);
        if (members.length) return found(members, true);
      }
    } else if (enclosing && !qualified) {
      // A method or property inherited from a superclass of this project.
      const inherited = await this.memberOf(enclosing.name, word, parsed, signal);
      if (inherited.length) return found(inherited, true);
    }
    const imports = parsed.imports.filter(
      (i) =>
        i.alias === word ||
        i.path.endsWith("." + word) ||
        i.path.endsWith(".*"),
    );
    const wantedNames = new Set([
      word,
      ...imports
        .filter((i) => i.alias === word)
        .map((i) => i.path.split(".").at(-1)!),
    ]);
    const files = await this.listFiles();
    let candidates = files.filter((f) =>
      wantedNames.has(path.basename(f).replace(/\.(kt|kts|java)$/, "")),
    );
    let declaring: string[] = [];
    const indexed = this.declarations
      ? await Promise.all([...wantedNames].map((n) => this.declarations!(n)))
      : [undefined];
    if (indexed.every(Boolean))
      declaring = [...new Set(indexed.flatMap((list) => list!.map((d) => d.path)))];
    else if (candidates.length < 16) {
      // The index is not ready yet: search the files instead.
      this.stats.searches++;
      declaring = await this.grep(declarationPattern(word), true, signal);
    }
    candidates.push(...declaring);
    candidates = [...new Set(candidates)].filter((f) => f !== file);
    const dir = path.dirname(file);
    const shared = (f: string) => {
      const a = dir.split("/"),
        b = path.dirname(f).split("/");
      let n = 0;
      while (n < a.length && a[n] === b[n]) n++;
      return n;
    };
    // Declaring files first, then the closest folders (the same module).
    candidates.sort(
      (a, b) =>
        Number(!declaring.includes(a)) - Number(!declaring.includes(b)) ||
        shared(b) - shared(a),
    );
    const definitions: SymbolInfo[] = [];
    const imported: SymbolInfo[] = [];
    const samePackage: SymbolInfo[] = [];
    const topLevel: SymbolInfo[] = [];
    // `total.toMoney()`: an extension imported (or declared in this package).
    const extensions: SymbolInfo[] = [];
    for (const other of candidates.slice(0, 24)) {
      if (signal?.aborted) throw new Error("Cancelled");
      try {
        const result = await this.parseFile(other, signal);
        for (const symbol of result.symbols) {
          if (!wantedNames.has(symbol.name) || LOCAL_KINDS.includes(symbol.kind))
            continue;
          // Members of a class are reached through an instance, not by their bare name.
          const member = result.symbols.some(
            (c) =>
              TYPE_KINDS.includes(c.kind) &&
              c !== symbol &&
              symbol.start > c.start &&
              symbol.line <= c.endLine,
          );
          definitions.push(symbol);
          const isImported = imports.some(
            (i) =>
              i.path === `${result.packageName}.${symbol.name}` ||
              i.path === `${result.packageName}.*`,
          );
          const visible = isImported || result.packageName === parsed.packageName;
          if (memberAccess) {
            if (visible && isExtension(symbol, word)) extensions.push(symbol);
            continue;
          }
          if (member && !TYPE_KINDS.includes(symbol.kind)) continue;
          topLevel.push(symbol);
          if (isImported) imported.push(symbol);
          else if (result.packageName === parsed.packageName) samePackage.push(symbol);
        }
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }
    const library = this.librarySearch(word, parsed, java);
    if (memberAccess) {
      if (extensions.length) return found(extensions, true);
      // The member of a library type (Activity, JSONObject…), or an extension from a library.
      // `Build.VERSION.SDK_INT`: VERSION is a type nested in android.os.Build.
      let owner = receiverType ? this.librarySearch(receiverType, parsed, java) : undefined;
      if (statics?.type) {
        const base = statics.pkg ? [statics.pkg] : this.librarySearch(statics.type, parsed, java).packages;
        owner = statics.nested.length
          ? { name: statics.nested.at(-1)!, packages: base.map((b) => [b, statics!.type, ...statics!.nested.slice(0, -1)].join(".")) }
          : { name: statics.type, packages: base };
      }
      const query: LibraryQuery = { name: word, packages: library.packages, owner };
      if (receiverType) return { ...none(`${receiverType}.${word} is in a library.`), library: query };
      const members = definitions.filter((s) => !TYPE_KINDS.includes(s.kind));
      return members.length && members.length <= 3
        ? found(members, false)
        : { ...none("The receiver's type is not known."), library: query };
    }
    if (imported.length) return found(imported, true);
    // Imported from a package that is not in this project: a library.
    if (imports.some((i) => i.alias === word || i.path.endsWith("." + word)))
      return { ...none(`${word} is in a library.`), library };
    if (samePackage.length) return found(samePackage, true);
    // Not imported and in another package: only a guess, offered when there are few.
    return topLevel.length && topLevel.length <= 3
      ? found(topLevel, false)
      : {
          ...none(topLevel.length ? "Declarations with this name are in other packages and not imported." : undefined),
          library,
        };
  }
  /** Top-level declarations named `word` in package `pkg` of this project. */
  private async inPackage(word: string, pkg: string, signal?: AbortSignal) {
    const indexed = await this.declarations?.(word);
    const files = indexed
      ? [...new Set(indexed.map((d) => d.path))]
      : (await this.listFiles()).filter((f) => path.basename(f).replace(/\.(kt|kts|java)$/, "") === word);
    const out: SymbolInfo[] = [];
    for (const f of files.slice(0, 24)) {
      const parsed = await this.parseFile(f, signal).catch(() => undefined);
      if (parsed?.packageName !== pkg) continue;
      for (const s of parsed.symbols)
        if (s.name === word && !LOCAL_KINDS.includes(s.kind) && !parsed.symbols.some((c) => TYPE_KINDS.includes(c.kind) && c !== s && s.start > c.start && s.line <= c.endLine))
          out.push(s);
    }
    return out;
  }
  /** Where a name the project does not declare may come from: its import, `.*` imports, defaults. */
  private librarySearch(name: string, parsed: ParsedFile, java: boolean) {
    const explicit = parsed.imports.find(
      (i) => i.alias === name || (!i.alias && i.path.endsWith("." + name)),
    );
    if (explicit) {
      const parts = explicit.path.split(".");
      return { name: parts.at(-1)!, packages: [parts.slice(0, -1).join(".")] };
    }
    const wildcards = parsed.imports
      .filter((i) => i.path.endsWith(".*"))
      .map((i) => i.path.slice(0, -2));
    return {
      name,
      packages: [
        ...new Set([parsed.packageName, ...wildcards, ...(java ? JAVA_DEFAULTS : KOTLIN_DEFAULTS)]),
      ].filter(Boolean),
    };
  }
  private async parseFile(file: string, signal?: AbortSignal) {
    return this.parse(file, await this.read(file), signal);
  }
  /** Classes named `type`, nearest first: the imported one, then the same package, then any. */
  private async findTypes(type: string, from: ParsedFile, signal?: AbortSignal) {
    const indexed = await this.declarations?.(type);
    const files = indexed
      ? [...new Set(indexed.filter((d) => d.type).map((d) => d.path))]
      : (await this.listFiles()).filter(
          (f) => path.basename(f).replace(/\.(kt|kts|java)$/, "") === type,
        );
    const dir = (pkg: string) => pkg.replace(/\./g, "/");
    const imported = from.imports.find(
      (i) => i.alias === type || i.path.endsWith("." + type),
    );
    const score = (f: string) =>
      f === from.path
        ? 0
        : imported &&
            path.dirname(f).endsWith(dir(imported.path.split(".").slice(0, -1).join(".")))
          ? 0
          : from.packageName && path.dirname(f).endsWith(dir(from.packageName))
            ? 1
            : 2;
    files.sort((a, b) => score(a) - score(b));
    const found: { file: ParsedFile; cls: SymbolInfo }[] = [];
    for (const f of files.slice(0, 6)) {
      if (found.length && score(f) === 2) break;
      try {
        const parsed = f === from.path ? from : await this.parseFile(f, signal);
        for (const cls of parsed.symbols)
          if (cls.name === type && TYPE_KINDS.includes(cls.kind))
            found.push({ file: parsed, cls });
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }
    return found;
  }
  /** Members named `word` declared in `type`, or else in its supertypes. */
  private async memberOf(
    type: string,
    word: string,
    from: ParsedFile,
    signal?: AbortSignal,
    seen = new Set<string>(),
  ): Promise<SymbolInfo[]> {
    if (seen.has(type) || seen.size > 8) return [];
    seen.add(type);
    const classes = await this.findTypes(type, from, signal);
    const found: SymbolInfo[] = [];
    for (const { file, cls } of classes)
      for (const s of file.symbols)
        if (
          s.name === word &&
          s !== cls &&
          s.start > cls.start &&
          s.line <= cls.endLine &&
          !LOCAL_KINDS.includes(s.kind)
        )
          found.push(s);
    if (found.length) return found;
    for (const { file, cls } of classes.slice(0, 2))
      for (const sup of supertypes(cls.signature)) {
        const inherited = await this.memberOf(sup, word, file, signal, seen);
        if (inherited.length) return inherited;
      }
    return [];
  }
  /** The type of `a`, `a.b.c`, `this`, `super` or `Type(…)`, as far as signatures tell it. */
  private async typeOf(
    expression: string,
    parsed: ParsedFile,
    offset: number,
    line: number,
    seen: Set<string>,
    signal?: AbortSignal,
  ) {
    const ctor = /(?:^|[^\w.])(?:\w+\.)*([A-Z]\w*)\s*(?:<[^<>()]*>)?\([^()]*\)$/.exec(expression);
    if (ctor) return ctor[1];
    const chain = /((?:[\w$]+\s*(?:\?\.|!!\.|\.)\s*)*[\w$]+)$/.exec(expression)?.[1];
    if (!chain) return;
    const parts = chain.split(/\s*(?:\?\.|!!\.|\.)\s*/);
    const enclosing = parsed.symbols
      .filter((s) => TYPE_KINDS.includes(s.kind) && s.line <= line && s.endLine >= line)
      .sort((a, b) => b.line - a.line)[0];
    let type: string | undefined;
    const first = parts[0];
    if (first === "this") type = enclosing?.name;
    else if (first === "super") type = enclosing && supertypes(enclosing.signature)[0];
    else if (/^[A-Z]/.test(first)) type = first;
    else {
      const visible = parsed.symbols
        .filter(
          (s) =>
            s.name === first &&
            offset >= s.scopeStart &&
            offset <= s.scopeEnd &&
            (!LOCAL_KINDS.includes(s.kind) || s.start <= offset),
        )
        .sort((a, b) => a.scopeEnd - a.scopeStart - (b.scopeEnd - b.scopeStart));
      for (const s of visible) if ((type = declaredType(s.signature, first))) break;
      // A property inherited from a supertype of the enclosing class.
      if (!type && enclosing)
        for (const m of await this.memberOf(enclosing.name, first, parsed, signal, new Set(seen)))
          if ((type = declaredType(m.signature, first))) break;
    }
    for (const part of parts.slice(1)) {
      if (!type) return;
      if (/^[A-Z]/.test(part)) {
        type = part;
        continue;
      }
      const members = await this.memberOf(type, part, parsed, signal, new Set(seen));
      type = undefined;
      for (const m of members) if ((type = declaredType(m.signature, part))) break;
    }
    return type;
  }
  dispose() {
    this.worker?.terminate();
    this.worker = undefined;
    for (const p of this.pending.values()) p.reject(new Error("Disposed"));
    this.pending.clear();
    this.cache.clear();
    this.answers.clear();
    this.bytes = 0;
  }
}
