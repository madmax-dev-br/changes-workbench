import * as vscode from "vscode";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Navigator } from "../host/navigation";
import { run } from "../host/process";
import { rank, ripgrep, scanDeclarations, sources, type Declaration } from "../host/search";
import type { SymbolInfo } from "../shared";
import { debounce, errorMessage, posix, safe } from "./util";

const SOURCE = new RegExp(`\\.(${sources.join("|")})$`);
const NAV_LANGS = [
  { language: "kotlin", scheme: "file" },
  { language: "java", scheme: "file" },
];
const INDEX_VERSION = 1;

/**
 * Classes and functions of one folder, read with one ripgrep pass the first time they are asked
 * for, saved to disk, and kept current file by file as files change.
 */
class DeclarationIndex {
  private byFile = new Map<string, Declaration[]>();
  private ready?: Promise<void>;
  private dirty = new Set<string>();
  private deleted = new Set<string>();
  private save = debounce(() => void this.write(), 4000);
  building = false;
  constructor(
    readonly root: string,
    private rg: string,
    private file: string,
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
        void this.rescan();
      } else await this.rescan();
    })();
    return this.ready;
  }
  private async rescan() {
    this.building = true;
    try {
      const all = await scanDeclarations(this.rg, this.root);
      const next = new Map<string, Declaration[]>();
      for (const d of all) {
        let list = next.get(d.path);
        if (!list) next.set(d.path, (list = []));
        list.push(d);
      }
      this.byFile = next;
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
    const files = [...this.dirty];
    this.dirty.clear();
    if (files.length) {
      const found = await scanDeclarations(this.rg, this.root, undefined, files).catch(() => []);
      for (const f of files) this.byFile.delete(f);
      for (const d of found) {
        const list = this.byFile.get(d.path) ?? [];
        list.push(d);
        this.byFile.set(d.path, list);
      }
    }
    this.save();
  }, 800);
  private async write() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify({ version: INDEX_VERSION, files: [...this.byFile] }));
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

  constructor(private context: vscode.ExtensionContext) {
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
      this.navigators.set(folder, nav);
    }
    return nav;
  }
  private index(folder: string) {
    let index = this.indexes.get(folder);
    if (!index) {
      const id = createHash("sha1").update(folder).digest("hex").slice(0, 16);
      index = new DeclarationIndex(folder, this.rg, path.join(this.context.globalStorageUri.fsPath, "index", `${id}.json`));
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
      if (!token.isCancellationRequested && !/Cancelled/.test(errorMessage(e))) console.warn("Navigation:", e);
    }
  }
  private location(folder: string, s: SymbolInfo) {
    return new vscode.Location(vscode.Uri.file(path.resolve(folder, s.path)), new vscode.Position(s.line, s.column));
  }
  async provideDefinition(doc: vscode.TextDocument, pos: vscode.Position, token: vscode.CancellationToken) {
    const r = await this.resolve(doc, pos, token);
    if (!r?.nav.candidates.length) return;
    return r.nav.candidates.map((s) => this.location(r.folder, s));
  }
  async provideHover(doc: vscode.TextDocument, pos: vscode.Position, token: vscode.CancellationToken) {
    if (!doc.getWordRangeAtPosition(pos)) return;
    const r = await this.resolve(doc, pos, token);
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
  async provideReferences(doc: vscode.TextDocument, pos: vscode.Position, _c: vscode.ReferenceContext, token: vscode.CancellationToken) {
    if (!this.enabled(doc.languageId)) return;
    const folder = this.folderOf(doc.uri.fsPath);
    const range = doc.getWordRangeAtPosition(pos, /[\w$]+/);
    if (!folder || !range) return;
    const word = doc.getText(range);
    const abort = new AbortController();
    token.onCancellationRequested(() => abort.abort());
    const out = await run(
      this.rg,
      ["--json", "-w", "-F", "--no-messages", "-g", "*.kt", "-g", "*.kts", "-g", "*.java", "-e", word, "./"],
      folder,
      { signal: abort.signal, timeout: 20000, maxBytes: 64 * 1024 * 1024 },
    ).catch(() => Buffer.alloc(0));
    const result: vscode.Location[] = [];
    for (const line of out.toString().split("\n")) {
      if (!line.startsWith('{"type":"match"')) continue;
      const data = JSON.parse(line).data;
      const text: string = data.lines?.text ?? "";
      const uri = vscode.Uri.file(path.join(folder, data.path.text));
      for (const m of data.submatches as { start: number }[]) {
        const col = Buffer.from(text).subarray(0, m.start).toString().length;
        result.push(new vscode.Location(uri, new vscode.Range(data.line_number - 1, col, data.line_number - 1, col + word.length)));
      }
      if (result.length > 2000) break;
    }
    return result;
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
      list = run(this.rg, ["--files", "--null", "--no-messages"], folder, { timeout: 60000, maxBytes: 256 * 1024 * 1024 })
        .then((b) => b.toString().split("\0").filter(Boolean).map((f) => posix(f).replace(/^\.\//, "")))
        .catch(() => []);
      this.fileLists.set(folder, list);
    }
    return list;
  }
  private async rebuild() {
    for (const f of this.folders()) await fs.rm(path.join(this.context.globalStorageUri.fsPath, "index"), { recursive: true, force: true }).then(() => this.indexes.delete(f));
    this.fileLists.clear();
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
