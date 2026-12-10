import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findAdb } from "../host/debug";
import { Libraries, declarationIn, declarationSnippet, queryFromSource, type LibraryHit } from "../host/libraries";
import { Navigator } from "../host/navigation";
import { RG_OK, run } from "../host/process";
import { inCommentOrString, rank, ripgrep, scanDeclarations, sources, type Declaration } from "../host/search";
import type { LibraryQuery, SymbolInfo } from "../shared";
import { debounce, errorMessage, posix, safe } from "./util";

const SOURCE = new RegExp(`\\.(${sources.join("|")})$`);
/** Library sources opened from a jar: `cwlib:/<artifact-version>/<entry>?<archive>`. */
export const LIB_SCHEME = "cwlib";
const NAV_LANGS = [
  { language: "kotlin", scheme: "file" },
  { language: "java", scheme: "file" },
  { language: "kotlin", scheme: LIB_SCHEME },
  { language: "java", scheme: LIB_SCHEME },
];
const libraryUri = (h: Extract<LibraryHit, { kind: "zip" }>) =>
  vscode.Uri.from({ scheme: LIB_SCHEME, path: `/${h.label}/${h.entry}`, query: h.archive });
/** A JDK with its sources (lib/src.zip): JAVA_HOME, the system's, or Android Studio's. */
function findJdk() {
  const homes = [process.env.JAVA_HOME];
  if (process.platform === "darwin") {
    try {
      homes.push(execFileSync("/usr/libexec/java_home", { encoding: "utf8", timeout: 3000 }).trim());
    } catch {}
    homes.push("/Applications/Android Studio.app/Contents/jbr/Contents/Home");
  } else homes.push("/opt/android-studio/jbr", path.join(process.env.ProgramFiles ?? "", "Android", "Android Studio", "jbr"));
  return homes.find((h) => h && existsSync(path.join(h, "lib", "src.zip")));
}
/** javap from a JDK or Android Studio's runtime, for libraries without sources. */
function findJavap() {
  const exe = process.platform === "win32" ? "javap.exe" : "javap";
  const homes = [process.env.JAVA_HOME];
  if (process.platform === "darwin") {
    try {
      homes.push(execFileSync("/usr/libexec/java_home", { encoding: "utf8", timeout: 3000 }).trim());
    } catch {}
    homes.push("/Applications/Android Studio.app/Contents/jbr/Contents/Home");
  } else homes.push("/opt/android-studio/jbr", path.join(process.env.ProgramFiles ?? "", "Android", "Android Studio", "jbr"));
  return homes.map((h) => h && path.join(h, "bin", exe)).find((f) => f && existsSync(f));
}
const INDEX_VERSION = 3;

/**
 * Classes and functions of one folder, read with one ripgrep pass the first time they are asked
 * for, saved to disk, and kept current file by file as files change.
 */
class DeclarationIndex {
  private byFile = new Map<string, Declaration[]>();
  /** By name, built when first asked for after a change. */
  private names?: Map<string, Declaration[]>;
  private ready?: Promise<void>;
  loaded = false;
  private dirty = new Set<string>();
  private deleted = new Set<string>();
  private save = debounce(() => void this.write(), 4000);
  building = false;
  constructor(
    readonly root: string,
    private rg: string | undefined,
    private file: string,
    private log?: vscode.LogOutputChannel,
  ) {}
  /** Declarations, from disk at once when known; a fresh scan follows in the background. */
  load(): Promise<void> {
    this.ready ??= (async () => {
      const saved = await fs
        .readFile(this.file, "utf8")
        .then((t) => JSON.parse(t) as { version: number; files: [string, Declaration[]][] })
        .catch(() => undefined);
      if (saved?.version === INDEX_VERSION) {
        this.byFile = new Map(saved.files);
        void this.rescan().catch((e) => this.log?.warn(`Index of ${this.root}: ${errorMessage(e)}`));
      } else await this.rescan();
      this.loaded = true;
    })().catch((e) => {
      // A failed scan is tried again on the next lookup instead of being kept forever.
      this.ready = undefined;
      this.log?.error(`Could not index ${this.root}: ${errorMessage(e)}`);
      throw e;
    });
    return this.ready;
  }
  private async rescan() {
    this.building = true;
    try {
      // Without ripgrep each lookup searches with Git instead.
      const all = this.rg ? await scanDeclarations(this.rg, this.root) : [];
      this.log?.info(`Indexed ${all.length} declarations in ${this.root}`);
      const next = new Map<string, Declaration[]>();
      for (const d of all) {
        let list = next.get(d.path);
        if (!list) next.set(d.path, (list = []));
        list.push(d);
      }
      this.byFile = next;
      this.names = undefined;
      this.save();
    } finally {
      this.building = false;
    }
  }
  /** A file changed: read only that file again (batched). */
  touch(rel: string, removed: boolean) {
    if (!this.ready) return;
    (removed ? this.deleted : this.dirty).add(rel);
    this.flush();
  }
  private flush = debounce(async () => {
    for (const f of this.deleted) this.byFile.delete(f);
    this.deleted.clear();
    this.names = undefined;
    const files = [...this.dirty];
    this.dirty.clear();
    if (files.length) {
      const found = this.rg ? await scanDeclarations(this.rg, this.root, undefined, files).catch(() => []) : [];
      for (const f of files) this.byFile.delete(f);
      for (const d of found) {
        const list = this.byFile.get(d.path) ?? [];
        list.push(d);
        this.byFile.set(d.path, list);
      }
      this.names = undefined;
    }
    this.save();
  }, 800);
  private async write() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify({ version: INDEX_VERSION, files: [...this.byFile] }));
  }
  named(name: string) {
    if (!this.names) {
      this.names = new Map();
      for (const d of this.all()) {
        const list = this.names.get(d.name);
        list ? list.push(d) : this.names.set(d.name, [d]);
      }
    }
    return this.names.get(name) ?? [];
  }
  *all() {
    for (const list of this.byFile.values()) yield* list;
  }
  files() {
    return this.byFile.size;
  }
}

/**
 * Kotlin and Java navigation without a language server: ⌘-click / ⌘B, hover, Find Usages, and
 * IntelliJ's Search Everywhere. Nothing is parsed or indexed until it is used.
 */
export class Navigation implements vscode.DefinitionProvider, vscode.HoverProvider, vscode.ReferenceProvider, vscode.WorkspaceSymbolProvider, vscode.Disposable {
  private navigators = new Map<string, Navigator>();
  private indexes = new Map<string, DeclarationIndex>();
  private fileLists = new Map<string, Promise<string[]>>();
  private subs: vscode.Disposable[] = [];
  private rg = ripgrep(vscode.env.appRoot);
  private log = vscode.window.createOutputChannel("Changes Workbench Navigation", { log: true });
  private libs?: Libraries;
  private sdk?: string;
  private sdkOffered = false;

  constructor(private context: vscode.ExtensionContext) {
    this.log.info(this.rg ? `ripgrep: ${this.rg}` : "ripgrep not found: searching with git grep");
    const watcher = vscode.workspace.createFileSystemWatcher("**/*");
    const changed = (removed: boolean) => (uri: vscode.Uri) => {
      const folder = this.folderOf(uri.fsPath);
      if (!folder) return;
      const rel = posix(path.relative(folder, uri.fsPath));
      if (rel.split("/").some((p) => p === "build" || p === "node_modules" || p.startsWith("."))) return;
      if (removed || !SOURCE.test(rel)) this.fileLists.delete(folder);
      if (SOURCE.test(rel)) {
        this.indexes.get(folder)?.touch(rel, removed);
        this.navigators.get(folder)?.invalidateFiles();
      }
    };
    watcher.onDidChange(changed(false));
    watcher.onDidCreate((uri) => {
      changed(false)(uri);
      const folder = this.folderOf(uri.fsPath);
      if (folder) this.fileLists.delete(folder);
    });
    watcher.onDidDelete(changed(true));
    this.subs.push(
      watcher,
      this.log,
      vscode.workspace.registerTextDocumentContentProvider(LIB_SCHEME, {
        provideTextDocumentContent: (uri) => this.libraries().read(uri.query, uri.path.split("/").slice(2).join("/")),
      }),
      vscode.languages.registerDefinitionProvider(NAV_LANGS, this),
      vscode.languages.registerHoverProvider(NAV_LANGS, this),
      vscode.languages.registerReferenceProvider(NAV_LANGS, this),
      vscode.languages.registerWorkspaceSymbolProvider(this),
      vscode.commands.registerCommand("changesWorkbench.searchEverywhere", safe((mode?: Mode) => this.searchEverywhere(mode ?? "all"))),
      vscode.commands.registerCommand("changesWorkbench.gotoClass", safe(() => this.searchEverywhere("classes"))),
      vscode.commands.registerCommand("changesWorkbench.gotoSymbol", safe(() => this.searchEverywhere("symbols"))),
      vscode.commands.registerCommand("changesWorkbench.rebuildIndex", safe(() => this.rebuild())),
    );
  }
  private folderOf(file: string) {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
    return folder?.uri.scheme === "file" ? folder.uri.fsPath : undefined;
  }
  private navigator(folder: string) {
    let nav = this.navigators.get(folder);
    if (!nav) {
      const ext = this.context.extensionPath;
      nav = new Navigator(folder, path.join(ext, "dist"), path.join(ext, "assets"), () => {
        // Unsaved editors are read as they are on screen.
        const map = new Map<string, { text: string; version: number }>();
        for (const d of vscode.workspace.textDocuments)
          if (d.isDirty && d.uri.scheme === "file") map.set(d.uri.fsPath, { text: d.getText(), version: d.version });
        return map;
      });
      nav.ripgrep = this.rg;
      // Declarations come from the index; the first lookup waits a little for it to load.
      const index = this.index(folder);
      nav.declarations = async (name) => {
        if (!index.loaded) await Promise.race([index.load(), new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
        return index.loaded ? index.named(name) : undefined;
      };
      this.navigators.set(folder, nav);
    }
    return nav;
  }
  private index(folder: string) {
    let index = this.indexes.get(folder);
    if (!index) {
      const id = createHash("sha1").update(folder).digest("hex").slice(0, 16);
      index = new DeclarationIndex(folder, this.rg, path.join(this.context.globalStorageUri.fsPath, "index", `${id}.json`), this.log);
      this.indexes.set(folder, index);
    }
    return index;
  }
  private enabled(language: string) {
    const setting = vscode.workspace.getConfiguration("changesWorkbench").get<string>("navigation", "on");
    if (setting === "off") return false;
    // With a real language server for that language, let it answer alone.
    if (setting === "auto")
      return !(language === "java" ? ["redhat.java"] : ["fwcd.kotlin", "jetbrains.kotlin"]).some((id) => vscode.extensions.getExtension(id)?.isActive);
    return true;
  }
  private async resolve(doc: vscode.TextDocument, pos: vscode.Position, token: vscode.CancellationToken) {
    if (!this.enabled(doc.languageId)) return;
    const folder = this.folderOf(doc.uri.fsPath);
    if (!folder) return;
    const abort = new AbortController();
    token.onCancellationRequested(() => abort.abort());
    const rel = posix(path.relative(folder, doc.uri.fsPath));
    try {
      return { folder, nav: await this.navigator(folder).resolve(rel, doc.getText(), pos.line, pos.character, abort.signal) };
    } catch (e) {
      if (!token.isCancellationRequested && !/Cancelled/.test(errorMessage(e))) this.log.warn(`Go to declaration in ${rel}: ${errorMessage(e)}`);
    }
  }
  /** The declaration's name as a range: ⌘-click on it then shows its usages, as in Android Studio. */
  private location(folder: string, s: SymbolInfo) {
    return new vscode.Location(vscode.Uri.file(path.resolve(folder, s.path)), new vscode.Range(s.line, s.column, s.line, s.column + s.name.length));
  }
  async provideDefinition(doc: vscode.TextDocument, pos: vscode.Position, token: vscode.CancellationToken) {
    if (this.outsideProject(doc)) {
      const hit = await this.inLibrarySource(doc, pos);
      return hit && this.libraryLocation(hit);
    }
    const r = await this.resolve(doc, pos, token);
    if (!r?.nav.candidates.length) {
      if (!r?.nav.library || token.isCancellationRequested) return;
      const hit = await this.findInLibraries(r.nav.library, true);
      return hit && this.libraryLocation(hit);
    }
    // A guess (same name, not type-checked) only adds noise next to a language server's answer.
    if (r.nav.confidence === "candidate" && this.languageServer(doc.languageId)) return;
    return r.nav.candidates.map((s) => this.location(r.folder, s));
  }
  private languageServer(language: string) {
    return (language === "java" ? ["redhat.java", "oracle.oracle-java"] : ["fwcd.kotlin", "jetbrains.kotlin"]).some(
      (id) => vscode.extensions.getExtension(id)?.isActive,
    );
  }
  /** Library sources and SDK files: not part of a workspace folder. */
  private outsideProject(doc: vscode.TextDocument) {
    return doc.uri.scheme === LIB_SCHEME || (doc.uri.scheme === "file" && !this.folderOf(doc.uri.fsPath));
  }
  private libraries() {
    if (!this.libs) {
      const adb = findAdb(this.folders());
      this.sdk = path.isAbsolute(adb) ? path.dirname(path.dirname(adb)) : undefined;
      this.libs = new Libraries({
        storage: path.join(this.context.globalStorageUri.fsPath, "libraries"),
        gradleHome: process.env.GRADLE_USER_HOME ?? path.join(os.homedir(), ".gradle"),
        sdk: this.sdk,
        jdk: findJdk(),
        javap: findJavap(),
        download: () => vscode.workspace.getConfiguration("changesWorkbench").get("navigation.downloadSources", true),
        fetch: async (url) => {
          const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
          return res.ok ? Buffer.from(await res.arrayBuffer()) : undefined;
        },
      });
    }
    return this.libs;
  }
  /** A library declaration; sources are downloaded the first time, as Android Studio does. */
  private async findInLibraries(q: LibraryQuery, offerSdk: boolean) {
    const search = this.libraries().find(q).catch((e) => {
      console.warn("Library sources:", e);
      return undefined;
    });
    vscode.window.setStatusBarMessage("$(sync~spin) Looking in library sources…", search);
    const answer = await search;
    if (answer?.kind === "missing-sdk") {
      if (offerSdk) void this.offerSdkSources(answer.packageName);
      return;
    }
    return answer;
  }
  private libraryLocation(hit: LibraryHit) {
    const uri = hit.kind === "file" ? vscode.Uri.file(hit.file) : libraryUri(hit);
    return new vscode.Location(uri, new vscode.Position(hit.line, hit.column));
  }
  /** ⌘-click inside a library source: the same file first, then the libraries it imports from. */
  private async inLibrarySource(doc: vscode.TextDocument, pos: vscode.Position): Promise<LibraryHit | undefined> {
    const range = doc.getWordRangeAtPosition(pos, /[\w$]+/);
    if (!range) return;
    const word = doc.getText(range);
    if (/^(?:fun|val|var|class|interface|object|return|if|else|when|for|while|import|package|public|private|protected|internal|override|static|final|void|new|null|true|false|this|super)$/.test(word)) return;
    const text = doc.getText();
    const own = declarationIn(text, word);
    if (own !== undefined && doc.offsetAt(range.start) !== own) {
      const at = doc.positionAt(own);
      if (doc.uri.scheme === "file") return { kind: "file", file: doc.uri.fsPath, line: at.line, column: at.character };
      return { kind: "zip", archive: doc.uri.query, entry: doc.uri.path.split("/").slice(2).join("/"), label: doc.uri.path.split("/")[1], line: at.line, column: at.character };
    }
    return this.findInLibraries(queryFromSource(text, word, doc.languageId === "java"), true);
  }
  private async offerSdkSources(pkg: string) {
    if (this.sdkOffered) return;
    this.sdkOffered = true;
    const tools = this.sdk ? path.join(this.sdk, "cmdline-tools") : "";
    const versions = existsSync(tools) ? readdirSync(tools) : [];
    const dir = versions.includes("latest") ? "latest" : versions.sort().at(-1);
    const sdkmanager = dir ? path.join(tools, dir, "bin", process.platform === "win32" ? "sdkmanager.bat" : "sdkmanager") : undefined;
    const choice = await vscode.window.showInformationMessage(
      `The Android SDK sources are not installed, so Android classes cannot be opened. Install "${pkg}"?`,
      ...(sdkmanager && existsSync(sdkmanager) ? ["Install"] : []),
    );
    if (choice !== "Install" || !sdkmanager) return;
    const terminal = vscode.window.createTerminal({ name: "Android SDK sources" });
    terminal.show();
    terminal.sendText(`"${sdkmanager}" "${pkg}"`);
  }
  private async libraryHover(hit: LibraryHit, language: string) {
    const text = hit.kind === "file" ? await fs.readFile(hit.file, "utf8") : await this.libraries().read(hit.archive, hit.entry);
    const { signature, doc } = declarationSnippet(text, hit.line);
    const md = new vscode.MarkdownString();
    md.appendCodeblock(signature, language);
    if (doc) md.appendMarkdown(`${doc.slice(0, 1500)}\n\n`);
    md.appendMarkdown(`*${hit.kind === "zip" ? `${hit.label} · ${hit.entry}` : path.basename(hit.file)}*`);
    return new vscode.Hover(md);
  }
  async provideHover(doc: vscode.TextDocument, pos: vscode.Position, token: vscode.CancellationToken) {
    if (!doc.getWordRangeAtPosition(pos)) return;
    if (this.outsideProject(doc)) {
      const hit = await this.inLibrarySource(doc, pos);
      return hit && !token.isCancellationRequested ? this.libraryHover(hit, doc.languageId) : undefined;
    }
    const r = await this.resolve(doc, pos, token);
    if (r && !r.nav.candidates.length && r.nav.library && !token.isCancellationRequested) {
      // Hovering never asks to install anything.
      const hit = await this.findInLibraries(r.nav.library, false);
      return hit && !token.isCancellationRequested ? this.libraryHover(hit, doc.languageId).catch(() => undefined) : undefined;
    }
    const shown = r?.nav.candidates.filter((s) => !["variable", "parameter", "formal_parameter"].includes(s.kind) || r.nav.confidence === "local");
    if (!r || !shown?.length || shown.length > 3) return;
    const md = new vscode.MarkdownString();
    for (const s of shown) {
      md.appendCodeblock(s.signature, doc.languageId);
      if (s.documentation) md.appendMarkdown(`${s.documentation}\n\n`);
      md.appendMarkdown(`*${s.path}:${s.line + 1}*\n\n`);
    }
    if (r.nav.confidence === "candidate") md.appendMarkdown("_Matching declarations (not type-checked)._");
    return new vscode.Hover(md);
  }
  /** Find Usages: whole-word matches in Kotlin and Java files (comments and strings included). */
  private async isDeclaration(doc: vscode.TextDocument, pos: vscode.Position, token: vscode.CancellationToken) {
    const r = await this.resolve(doc, pos, token);
    const s = r?.nav.candidates[0];
    return r?.nav.confidence === "local" && s?.line === pos.line && s.column === pos.character && path.resolve(r.folder, s.path) === doc.uri.fsPath;
  }
  async provideReferences(doc: vscode.TextDocument, pos: vscode.Position, _context: vscode.ReferenceContext, token: vscode.CancellationToken) {
    if (!this.enabled(doc.languageId)) return;
    const folder = this.folderOf(doc.uri.fsPath);
    const range = doc.getWordRangeAtPosition(pos, /[\w$]+/);
    if (!folder || !range) return;
    const word = doc.getText(range);
    const abort = new AbortController();
    token.onCancellationRequested(() => abort.abort());
    const matches = await this.wordMatches(word, folder, abort.signal).catch((e) => {
      if (!token.isCancellationRequested) {
        this.log.error(`Find Usages of ${word} in ${folder}: ${errorMessage(e)}`);
        void vscode.window.showWarningMessage(`Find Usages of ${word} could not search the project: ${errorMessage(e)}`, "Show Log").then((c) => c && this.log.show());
      }
      return [];
    });
    const result: vscode.Location[] = [];
    for (const { file, line: lineNumber, text, columns } of matches) {
      const data = { line_number: lineNumber };
      const uri = vscode.Uri.file(path.join(folder, file));
      for (const col of columns) {
        // Usages in code only, as Android Studio lists them: not in comments or strings.
        if (inCommentOrString(text, col)) continue;
        // The declaration itself is where the search started, not a usage.
        if (uri.fsPath === doc.uri.fsPath && data.line_number - 1 === range.start.line && col === range.start.character && (await this.isDeclaration(doc, range.start, token))) continue;
        result.push(new vscode.Location(uri, new vscode.Range(data.line_number - 1, col, data.line_number - 1, col + word.length)));
      }
      if (result.length > 2000) break;
    }
    return result;
  }
  /**
   * Whole-word matches of `word` in Kotlin and Java files: ripgrep, else `git grep`. A folder that
   * cannot be read does not lose the matches found elsewhere.
   */
  private async wordMatches(word: string, folder: string, signal: AbortSignal) {
    const found: { file: string; line: number; text: string; columns: number[] }[] = [];
    if (this.rg) {
      const out = await run(
        this.rg,
        ["--json", "-w", "-F", "-g", "*.kt", "-g", "*.kts", "-g", "*.java", "-e", word, "./"],
        folder,
        { signal, timeout: 60000, maxBytes: 128 * 1024 * 1024, okCodes: RG_OK },
      );
      for (const line of out.toString().split("\n")) {
        if (!line.startsWith('{"type":"match"')) continue;
        const data = JSON.parse(line).data;
        const text: string = data.lines?.text ?? "";
        found.push({
          file: (data.path?.text ?? "").replace(/^\.\//, ""),
          line: data.line_number,
          text,
          columns: (data.submatches as { start: number }[]).map((m) => Buffer.from(text).subarray(0, m.start).toString().length),
        });
      }
      return found;
    }
    const out = await run(
      "git",
      ["grep", "-n", "-z", "-w", "-F", "--untracked", "-e", word, "--", "*.kt", "*.kts", "*.java"],
      folder,
      { signal, timeout: 60000, maxBytes: 128 * 1024 * 1024, okCodes: [0, 1] },
    );
    const escaped = word.replace(/[$]/g, "\\$");
    const whole = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, "g");
    for (const record of out.toString().split("\n")) {
      const [file, line, ...rest] = record.split("\0");
      if (!file || !line) continue;
      const text = rest.join("\0");
      found.push({ file, line: Number(line), text, columns: [...text.matchAll(whole)].map((m) => m.index!) });
    }
    return found;
  }
  async provideWorkspaceSymbols(query: string, token: vscode.CancellationToken) {
    if (!query) return [];
    const out: vscode.SymbolInformation[] = [];
    for (const folder of this.folders()) {
      const index = this.index(folder);
      await index.load();
      if (token.isCancellationRequested) return;
      for (const d of rank(index.all(), query, (d) => d.name, 200, (d) => (d.type ? 1 : 0)))
        out.push(
          new vscode.SymbolInformation(
            d.name,
            d.type ? vscode.SymbolKind.Class : vscode.SymbolKind.Function,
            path.posix.dirname(d.path),
            new vscode.Location(vscode.Uri.file(path.join(folder, d.path)), new vscode.Position(d.line, d.column)),
          ),
        );
    }
    return out;
  }
  private folders() {
    return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
  }
  private files(folder: string) {
    let list = this.fileLists.get(folder);
    if (!list) {
      list = (this.rg
        ? run(this.rg, ["--files", "--null", "--no-messages"], folder, { timeout: 120000, maxBytes: 256 * 1024 * 1024, okCodes: RG_OK })
        : run("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], folder, { timeout: 120000, maxBytes: 256 * 1024 * 1024 })
      )
        .then((b) => b.toString().split("\0").filter(Boolean).map((f) => posix(f).replace(/^\.\//, "")))
        .catch(() => []);
      this.fileLists.set(folder, list);
    }
    return list;
  }
  private async rebuild() {
    for (const f of this.folders()) await fs.rm(path.join(this.context.globalStorageUri.fsPath, "index"), { recursive: true, force: true }).then(() => this.indexes.delete(f));
    this.fileLists.clear();
    for (const n of this.navigators.values()) n.dispose();
    this.navigators.clear();
    await Promise.all(this.folders().map((f) => this.index(f).load()));
    void vscode.window.setStatusBarMessage("Declaration index rebuilt", 3000);
  }

  /** IntelliJ's Search Everywhere: classes, files and symbols, camel-hump matching. */
  private async searchEverywhere(mode: Mode) {
    type Item = vscode.QuickPickItem & { uri?: vscode.Uri; pos?: vscode.Position; mode?: Mode };
    const qp = vscode.window.createQuickPick<Item>();
    const tabs: Record<Mode, string> = { all: "All", classes: "Classes", files: "Files", symbols: "Symbols" };
    const order: Mode[] = ["all", "classes", "files", "symbols"];
    const buttons = order.map((m) => ({ mode: m, iconPath: new vscode.ThemeIcon(m === "all" ? "search" : m === "classes" ? "symbol-class" : m === "files" ? "file" : "symbol-method"), tooltip: tabs[m] }));
    qp.matchOnDescription = false;
    qp.matchOnDetail = false;
    let current = mode;
    const editor = vscode.window.activeTextEditor;
    const selected = editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection).trim() : "";
    if (selected && !selected.includes("\n")) qp.value = selected;
    const folders = this.folders();
    const indexes = folders.map((f) => this.index(f));
    let loaded = false;
    const update = async () => {
      qp.title = `Search Everywhere · ${tabs[current]}  (Tab: next tab)`;
      qp.placeholder = current === "files" ? "File name or path" : "Name, or camel humps (PriCal finds PriceCalculator)";
      const query = qp.value.trim();
      if (!query) {
        qp.items = [];
        return;
      }
      const items: Item[] = [];
      const wantDecls = current !== "files";
      const wantFiles = current === "all" || current === "files";
      for (let i = 0; i < folders.length; i++) {
        const folder = folders[i];
        const multi = folders.length > 1 ? `${path.basename(folder)} · ` : "";
        if (wantDecls) {
          const decls = rank(
            [...indexes[i].all()].filter((d) => current !== "classes" || d.type),
            query,
            (d) => d.name,
            current === "all" ? 25 : 80,
            (d) => (d.type ? 1 : 0),
          );
          for (const d of decls)
            items.push({
              label: `$(${d.type ? "symbol-class" : "symbol-method"}) ${d.name}`,
              description: `${multi}${d.path}:${d.line + 1}`,
              detail: undefined,
              alwaysShow: true,
              uri: vscode.Uri.file(path.join(folder, d.path)),
              pos: new vscode.Position(d.line, d.column),
            });
        }
        if (wantFiles) {
          const files = await this.files(folder);
          const byPath = /[\\/]/.test(query);
          for (const f of rank(files, query, (f) => (byPath ? f : path.posix.basename(f)), current === "all" ? 20 : 80))
            items.push({
              label: `$(file) ${path.posix.basename(f)}`,
              description: `${multi}${path.posix.dirname(f) === "." ? "" : path.posix.dirname(f)}`,
              alwaysShow: true,
              uri: vscode.Uri.file(path.join(folder, f)),
            });
        }
      }
      if (query !== qp.value.trim()) return;
      qp.items = items;
      qp.busy = !loaded || indexes.some((x) => x.building);
    };
    qp.buttons = buttons;
    qp.onDidTriggerButton((b) => {
      current = (b as (typeof buttons)[number]).mode;
      void update();
    });
    qp.onDidChangeValue(() => void update());
    qp.onDidAccept(async () => {
      const item = qp.selectedItems[0];
      if (!item?.uri) return;
      qp.hide();
      await vscode.window.showTextDocument(item.uri, item.pos ? { selection: new vscode.Range(item.pos, item.pos) } : {});
    });
    // Tab moves to the next tab, as in IntelliJ.
    const tab = vscode.commands.registerCommand("changesWorkbench.searchEverywhere.nextTab", () => {
      current = order[(order.indexOf(current) + 1) % order.length];
      void update();
    });
    void vscode.commands.executeCommand("setContext", "changesWorkbench.searchEverywhere", true);
    qp.onDidHide(() => {
      tab.dispose();
      void vscode.commands.executeCommand("setContext", "changesWorkbench.searchEverywhere", false);
      qp.dispose();
    });
    qp.busy = true;
    qp.show();
    void update();
    await Promise.all(indexes.map((x) => x.load())).catch(() => {});
    loaded = true;
    void update();
  }
  dispose() {
    for (const n of this.navigators.values()) n.dispose();
    for (const s of this.subs) s.dispose();
  }
}
type Mode = "all" | "classes" | "files" | "symbols";
