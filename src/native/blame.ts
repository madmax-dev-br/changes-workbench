import * as vscode from "vscode";
import path from "node:path";
import type { BlameLine } from "../shared";
import { gitAt } from "./commits";
import { SCHEME, parseGitUri } from "./content";
import type { Repos } from "./repos";
import { Lru, ago, debounce, longDate, posix, safe, shortDate } from "./util";

interface Blame {
  version: number;
  lines: BlameLine[];
  /** Repository the SHAs belong to (a submodule for its files). */
  dir: string;
  path: string;
}

/**
 * Git blame, IntelliJ style: "Annotate with Git Blame" in the gutter, plus the author of the line
 * under the cursor at the end of it and in the status bar. Blame is read once per document version.
 */
export class BlameController implements vscode.Disposable {
  private cache = new Lru<string, Blame>(40);
  private pending = new Map<string, Promise<Blame | undefined>>();
  private annotated = new Set<string>();
  private subs: vscode.Disposable[] = [];
  private lineDeco = vscode.window.createTextEditorDecorationType({
    after: {
      color: new vscode.ThemeColor("editorCodeLens.foreground"),
      margin: "0 0 0 3em",
      fontStyle: "italic",
    },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
  });
  private gutterDeco = vscode.window.createTextEditorDecorationType({
    before: {
      color: new vscode.ThemeColor("editorCodeLens.foreground"),
      margin: "0 1.2em 0 0",
      width: "24ch",
    },
  });
  private status = vscode.window.createStatusBarItem("changesWorkbench.blame", vscode.StatusBarAlignment.Left, 50);

  constructor(private repos: Repos) {
    this.status.name = "Git Blame (current line)";
    const cursor = debounce(() => void this.showLine(), 120);
    const edited = debounce(() => {
      void this.showLine();
      this.repaintAnnotations();
    }, 1200);
    this.subs.push(
      this.lineDeco,
      this.gutterDeco,
      this.status,
      vscode.window.onDidChangeTextEditorSelection(() => cursor()),
      vscode.window.onDidChangeActiveTextEditor(() => {
        cursor();
        this.syncContext();
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => this.repaintAnnotations()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        const editor = vscode.window.activeTextEditor;
        if (editor?.document !== e.document) return;
        editor.setDecorations(this.lineDeco, []);
        edited();
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.cache.delete(doc.uri.toString());
        this.annotated.delete(doc.uri.toString());
      }),
      repos.onDidChange(({ head }) => {
        if (head) this.cache.clear();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("changesWorkbench.blame")) void this.showLine();
      }),
      vscode.commands.registerCommand("changesWorkbench.toggleBlame", safe((uri?: vscode.Uri) => this.toggle(uri))),
      vscode.commands.registerCommand("changesWorkbench.blame.show", safe(() => this.showLineCommit())),
      vscode.commands.registerCommand("changesWorkbench.blame.close", safe((uri?: vscode.Uri) => this.close(uri))),
      vscode.commands.registerCommand(
        "changesWorkbench.blame.toggleLine",
        safe(async () => {
          const config = vscode.workspace.getConfiguration("changesWorkbench.blame");
          const on = !this.enabled();
          await config.update("currentLine", on, vscode.ConfigurationTarget.Global);
          void vscode.window.setStatusBarMessage(on ? "$(eye) Line blame on" : "$(eye-closed) Line blame off", 2500);
        }),
      ),
    );
    void this.showLine();
    this.syncContext();
  }
  private enabled() {
    return vscode.workspace.getConfiguration("changesWorkbench.blame").get("currentLine", true);
  }
  private syncContext() {
    const uri = vscode.window.activeTextEditor?.document.uri.toString();
    void vscode.commands.executeCommand("setContext", "changesWorkbench.annotated", Boolean(uri && this.annotated.has(uri)));
  }
  /** Where a document's history lives: its repository and path, and the revision for `cwgit` documents. */
  private async locate(doc: vscode.TextDocument) {
    if (doc.uri.scheme === SCHEME) {
      const ref = parseGitUri(doc.uri);
      if (!/^[0-9a-f]{40,64}$/.test(ref.ref)) return;
      return { dir: ref.root, path: ref.path, rev: ref.ref };
    }
    if (doc.uri.scheme !== "file") return;
    await this.repos.all();
    const repo = this.repos.of(doc.uri.fsPath);
    if (!repo) return;
    const subs = repo.snapshot?.submodules ?? (await repo.read()).submodules;
    const rel = posix(path.relative(repo.root, doc.uri.fsPath));
    const sub = subs.filter((s) => rel.startsWith(`${s}/`)).sort((a, b) => b.length - a.length)[0];
    const dir = sub ? path.join(repo.root, sub) : repo.root;
    return { dir, path: posix(path.relative(dir, doc.uri.fsPath)), rev: undefined };
  }
  async blame(doc: vscode.TextDocument): Promise<Blame | undefined> {
    const key = doc.uri.toString();
    const hit = this.cache.get(key);
    if (hit?.version === doc.version) return hit;
    const pendingKey = `${key}@${doc.version}`;
    let job = this.pending.get(pendingKey);
    if (!job) {
      job = (async () => {
        if (doc.lineCount > 50000) return;
        const at = await this.locate(doc);
        if (!at) return;
        const lines = await gitAt(at.dir).blame(at.path, doc.getText(), at.rev);
        const blame = { version: doc.version, lines, dir: at.dir, path: at.path };
        this.cache.set(key, blame);
        return blame;
      })()
        .catch(() => undefined)
        .finally(() => this.pending.delete(pendingKey));
      this.pending.set(pendingKey, job);
    }
    return job;
  }
  private async showLine() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.enabled()) {
      editor?.setDecorations(this.lineDeco, []);
      this.status.hide();
      return;
    }
    const doc = editor.document;
    const blame = await this.blame(doc);
    if (editor !== vscode.window.activeTextEditor || doc.version !== blame?.version) {
      if (!blame) this.status.hide();
      return;
    }
    const lineNo = editor.selection.active.line;
    const line = blame.lines[lineNo];
    if (!line) {
      editor.setDecorations(this.lineDeco, []);
      this.status.hide();
      return;
    }
    const text = line.local ? "You · uncommitted" : `${line.author}, ${ago(line.time)} · ${line.summary}`;
    // The annotation gutter already says it.
    if (!this.annotated.has(doc.uri.toString()) && editor.selection.isEmpty)
      editor.setDecorations(this.lineDeco, [
        {
          range: new vscode.Range(lineNo, Number.MAX_SAFE_INTEGER, lineNo, Number.MAX_SAFE_INTEGER),
          renderOptions: { after: { contentText: truncate(text, 80) } },
          hoverMessage: this.hover(line, blame),
        },
      ]);
    else editor.setDecorations(this.lineDeco, []);
    this.status.text = `$(git-commit) ${line.local ? "You (uncommitted)" : `${line.author}, ${ago(line.time)}`}`;
    this.status.tooltip = this.hover(line, blame);
    this.status.command = line.local ? undefined : "changesWorkbench.blame.show";
    this.status.show();
  }
  private async showLineCommit() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const blame = await this.blame(editor.document);
    const line = blame?.lines[editor.selection.active.line];
    if (line && !line.local && blame)
      await vscode.commands.executeCommand("changesWorkbench.showCommit", blame.dir, line.sha, line.path);
  }
  private hover(line: BlameLine, blame: Blame) {
    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = { enabledCommands: ["changesWorkbench.showCommit", "changesWorkbench.blame.copy", "changesWorkbench.blame.close", "changesWorkbench.blame.toggleLine"] };
    if (line.local) {
      md.appendMarkdown("$(edit) **Uncommitted changes**");
      return md;
    }
    const args = encodeURIComponent(JSON.stringify([blame.dir, line.sha, line.path]));
    md.appendMarkdown(`$(git-commit) \`${line.sha.slice(0, 10)}\` · **${esc(line.author)}** · ${longDate(line.time)} (${ago(line.time)})\n\n`);
    md.appendText(line.summary);
    md.appendMarkdown(`\n\n[$(diff-multiple) Show commit](command:changesWorkbench.showCommit?${args})`);
    if (line.path !== blame.path) md.appendMarkdown(` · from \`${esc(line.path)}\``);
    md.appendMarkdown(
      this.annotated.size && vscode.window.activeTextEditor && this.annotated.has(vscode.window.activeTextEditor.document.uri.toString())
        ? " · [$(close) Close Annotations](command:changesWorkbench.blame.close)"
        : " · [$(eye-closed) Hide Line Blame](command:changesWorkbench.blame.toggleLine)",
    );
    return md;
  }
  private async toggle(uri?: vscode.Uri) {
    const editor =
      (uri && vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString())) ||
      vscode.window.activeTextEditor;
    if (!editor) return;
    const key = editor.document.uri.toString();
    if (this.annotated.delete(key)) {
      editor.setDecorations(this.gutterDeco, []);
    } else {
      this.annotated.add(key);
      await this.annotate(editor);
    }
    this.syncContext();
    void this.showLine();
  }
  /** IntelliJ's "Close Annotations"; every annotated editor when none is given or active. */
  private close(uri?: vscode.Uri) {
    const key = (uri ?? vscode.window.activeTextEditor?.document.uri)?.toString();
    const keys = key && this.annotated.has(key) ? [key] : [...this.annotated];
    for (const k of keys) {
      this.annotated.delete(k);
      for (const editor of vscode.window.visibleTextEditors) if (editor.document.uri.toString() === k) editor.setDecorations(this.gutterDeco, []);
    }
    this.syncContext();
    void this.showLine();
  }
  private repaintAnnotations() {
    for (const editor of vscode.window.visibleTextEditors)
      if (this.annotated.has(editor.document.uri.toString())) void this.annotate(editor);
  }
  private async annotate(editor: vscode.TextEditor) {
    const blame = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "Git blame" },
      () => this.blame(editor.document),
    );
    if (!blame) {
      this.annotated.delete(editor.document.uri.toString());
      void vscode.window.showInformationMessage("No Git history for this file.");
      return;
    }
    const times = blame.lines.filter((l) => !l.local).map((l) => l.time);
    const min = Math.min(...times);
    const max = Math.max(...times);
    const decorations: vscode.DecorationOptions[] = [];
    let previous = "";
    for (const line of blame.lines) {
      const at = line.line - 1;
      if (at >= editor.document.lineCount) break;
      const first = line.sha !== previous;
      previous = line.sha;
      // Newer lines get a stronger tint, as IntelliJ's annotation colors do.
      const heat = line.local ? 1 : max > min ? (line.time - min) / (max - min) : 1;
      const label = line.local ? "Uncommitted" : `${shortDate(line.time)} ${line.author}`;
      decorations.push({
        range: new vscode.Range(at, 0, at, 0),
        hoverMessage: this.hover(line, blame),
        renderOptions: {
          before: {
            contentText: first ? pad(truncate(label, 23), 23) : pad("", 23),
            backgroundColor: line.local
              ? "rgba(80,160,80,0.25)"
              : `rgba(90,140,220,${(0.06 + heat * 0.22).toFixed(3)})`,
          },
        },
      });
    }
    editor.setDecorations(this.gutterDeco, decorations);
  }
  dispose() {
    for (const s of this.subs) s.dispose();
  }
}
const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// Non-breaking spaces keep the column width inside decoration text.
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
const esc = (s: string) => s.replace(/[\\`*_{}[\]()#+\-.!<>|]/g, "\\$&");
