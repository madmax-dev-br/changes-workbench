import * as vscode from "vscode";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { compileFilter, parseLogcatLine, parsePs, stackFrame, type LogLine } from "../host/logcat";
import { run } from "../host/process";
import type { Devices } from "./devices";
import { safe } from "./util";

/**
 * Android Studio's Logcat in the bottom panel: one device at a time, `package:mine` by default,
 * level and text filters, and stack frames that open the file. Lines stream from one
 * `adb logcat` process and are filtered and drawn in the view (only the visible rows).
 */
export class Logcat implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private child?: ChildProcess;
  private serial?: string;
  private pids = new Map<number, string>();
  private psAt = 0;
  private psRunning?: Promise<void>;
  private pending: LogLine[] = [];
  private flushTimer?: NodeJS.Timeout;
  private subs: vscode.Disposable[] = [];
  private ready = false;
  private linesEmitter = new vscode.EventEmitter<LogLine[]>();
  /** Lines as they arrive, for the Network view; also while the Logcat view is closed. */
  readonly onLines = this.linesEmitter.event;
  private deviceEmitter = new vscode.EventEmitter<string>();
  readonly onDidChangeDevice = this.deviceEmitter.event;
  private consumers = 0;

  constructor(
    private devices: Devices,
    private memento: vscode.Memento,
    private mine: () => string[],
  ) {
    this.subs.push(
      vscode.window.registerWebviewViewProvider("changesWorkbench.logcat", this, { webviewOptions: { retainContextWhenHidden: true } }),
      vscode.commands.registerCommand("changesWorkbench.devices.logcat", safe((d?: { serial: string }) => this.show(d?.serial))),
      devices.onDidChange(() => this.devicesChanged()),
      this.linesEmitter,
      this.deviceEmitter,
    );
  }
  get device() {
    return this.serial;
  }
  /** Keep reading the device's log for another consumer (the Network view). */
  attach(): vscode.Disposable {
    this.consumers++;
    this.devices.start();
    const serial = this.serial ?? this.devices.selected()?.serial ?? this.devices.online()[0]?.serial;
    if (serial && !this.child) this.follow(serial, true);
    return new vscode.Disposable(() => {
      this.consumers--;
      if (!this.consumers && !this.view) this.stop();
    });
  }
  /** Read another device's log. */
  switchTo(serial: string) {
    this.follow(serial);
  }
  /** Open the panel on a device (the selected one by default). */
  async show(serial?: string) {
    serial ??= this.serial ?? (await this.devices.target())?.serial;
    if (!serial) return;
    // Shown for any device, even in a project without Android apps.
    await vscode.commands.executeCommand("setContext", "changesWorkbench.logcatOpened", true);
    await vscode.commands.executeCommand("changesWorkbench.logcat.focus");
    this.follow(serial);
  }
  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    this.ready = false;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html();
    view.webview.onDidReceiveMessage((m) => void this.message(m));
    view.onDidDispose(() => {
      this.view = undefined;
      if (!this.consumers) this.stop();
    });
    this.devices.start();
  }
  private async message(m: { type: string; [k: string]: unknown }) {
    if (m.type === "ready") {
      this.ready = true;
      this.post({ type: "init", filter: this.memento.get("logcat.filter", "package:mine "), mine: this.mine() });
      this.devicesChanged();
      const serial = this.serial ?? this.devices.selected()?.serial ?? this.devices.online()[0]?.serial;
      if (serial) this.follow(serial, true);
    } else if (m.type === "device") this.follow(String(m.serial));
    else if (m.type === "filter") await this.memento.update("logcat.filter", String(m.value));
    else if (m.type === "clear") {
      if (this.serial) await run(this.devices.adb, ["-s", this.serial, "logcat", "-c"], process.cwd(), { timeout: 5000 }).catch(() => {});
    } else if (m.type === "restart" && this.serial) this.follow(this.serial, true);
    else if (m.type === "open") await this.openFrame(String(m.message));
  }
  private post(m: object) {
    if (this.ready) void this.view?.webview.postMessage(m);
  }
  private devicesChanged() {
    const online = this.devices.online();
    this.post({
      type: "devices",
      devices: online.map((d) => ({ serial: d.serial, label: `${this.devices.label(d)}${d.release ? ` · Android ${d.release}` : ""}` })),
      current: this.serial,
    });
    // The device came back (emulator restarted, cable plugged in again): resume.
    if (this.serial && !this.child && (this.view || this.consumers) && online.some((d) => d.serial === this.serial)) this.follow(this.serial, true);
    if (this.serial && !online.some((d) => d.serial === this.serial)) this.post({ type: "status", text: "Device disconnected" });
  }
  private follow(serial: string, force = false) {
    if (serial === this.serial && this.child && !force) return;
    this.stop();
    if (serial !== this.serial) {
      this.pids.clear();
      this.post({ type: "reset" });
    }
    const changed = serial !== this.serial;
    this.serial = serial;
    if (changed) this.deviceEmitter.fire(serial);
    this.post({ type: "current", serial, mine: this.mine() });
    if (!this.view && !this.consumers) return;
    void this.refreshPids();
    // The recent history, then live lines.
    const child = spawn(this.devices.adb, ["-s", serial, "logcat", "-v", "threadtime", "-T", "3000"], { windowsHide: true });
    this.child = child;
    this.post({ type: "status", text: "" });
    let rest = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      for (const l of lines) {
        const line = parseLogcatLine(l);
        if (!line) continue;
        line[6] = this.pids.get(line[1]) ?? "";
        if (!line[6]) void this.refreshPids();
        this.pending.push(line);
      }
      this.flushTimer ??= setTimeout(() => this.flush(), 80);
    });
    child.on("error", (e) => this.post({ type: "status", text: e.message }));
    child.on("close", () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.post({ type: "status", text: "Logcat stopped" });
    });
  }
  private flush() {
    this.flushTimer = undefined;
    if (!this.pending.length) return;
    // Lines whose process was unknown get their package once `ps` has answered.
    for (const l of this.pending) if (!l[6]) l[6] = this.pids.get(l[1]) ?? "";
    this.post({ type: "lines", lines: this.pending });
    this.linesEmitter.fire(this.pending);
    this.pending = [];
  }
  /** Package names by pid; read again when an unknown process logs, at most every 1.5 s. */
  private refreshPids() {
    if (this.psRunning || Date.now() - this.psAt < 1500 || !this.serial) return this.psRunning;
    const serial = this.serial;
    this.psRunning = (async () => {
      try {
        let out = await run(this.devices.adb, ["-s", serial, "shell", "ps", "-A", "-o", "PID,NAME"], process.cwd(), { timeout: 8000 }).catch(() => undefined);
        // Android 7 and older: plain `ps`.
        if (!out || !/PID/.test(out.toString().split("\n")[0])) out = await run(this.devices.adb, ["-s", serial, "shell", "ps"], process.cwd(), { timeout: 8000 }).catch(() => undefined);
        if (out && serial === this.serial) for (const [pid, name] of parsePs(out.toString())) this.pids.set(pid, name);
      } finally {
        this.psAt = Date.now();
        this.psRunning = undefined;
      }
    })();
    return this.psRunning;
  }
  private stop() {
    const child = this.child;
    this.child = undefined;
    child?.kill();
  }
  /** A stack frame's file in the workspace, at its line. */
  private async openFrame(message: string) {
    const frame = stackFrame(message);
    if (!frame) return;
    const files = await vscode.workspace.findFiles(`**/${frame.file}`, "**/{build,node_modules,.gradle}/**", 50);
    const dir = frame.cls.split(".").slice(0, -1).join("/");
    const file = files.find((f) => dir && f.path.includes(`/${dir}/`)) ?? files[0];
    if (!file) {
      void vscode.window.setStatusBarMessage(`${frame.file} is not in this workspace`, 3000);
      return;
    }
    const pos = new vscode.Position(Math.max(frame.line - 1, 0), 0);
    await vscode.window.showTextDocument(file, { selection: new vscode.Range(pos, pos), preview: true });
  }
  private html() {
    const nonce = randomBytes(16).toString("base64");
    const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
  body { display: flex; flex-direction: column; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
  .bar { display: flex; gap: 6px; align-items: center; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); flex: none; }
  select, input { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; padding: 2px 4px; font: inherit; }
  select:focus, input:focus { outline: 1px solid var(--vscode-focusBorder); }
  #filter { flex: 1; min-width: 120px; font-family: var(--vscode-editor-font-family); }
  button { background: transparent; color: var(--vscode-foreground); border: 1px solid transparent; border-radius: 3px; padding: 2px 6px; cursor: pointer; font: inherit; }
  button:hover { background: var(--vscode-toolbar-hoverBackground); }
  button.on { background: var(--vscode-inputOption-activeBackground); border-color: var(--vscode-inputOption-activeBorder); }
  #status { opacity: .7; white-space: nowrap; }
  #scroll { flex: 1; overflow: auto; position: relative; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
  #rows { position: absolute; left: 0; right: 0; }
  .row { height: 18px; line-height: 18px; white-space: pre; padding: 0 8px; }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  .t, .p { opacity: .55; } .g { color: var(--vscode-textLink-foreground); }
  .L { display: inline-block; width: 1.4em; text-align: center; border-radius: 2px; font-weight: bold; margin: 0 4px; }
  .V .L { opacity: .6; } .D .L { color: var(--vscode-charts-blue); } .I .L { color: var(--vscode-charts-green); }
  .W, .W .L { color: var(--vscode-charts-yellow); } .E, .E .L { color: var(--vscode-errorForeground); } .A, .A .L { color: var(--vscode-charts-purple); }
  a { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: underline; }
  #empty { position: absolute; top: 40%; width: 100%; text-align: center; opacity: .6; }
</style></head><body>
<div class="bar">
  <select id="device" title="Device"></select>
  <input id="filter" spellcheck="false" placeholder="package:mine  tag:OkHttp  level:WARN  -tag:Choreographer  is:crash  text  /regex/" title="Android Studio's Logcat query: package:mine, package:, tag:, -tag:, level:, is:crash, is:stacktrace, message:, text or /regex/">
  <span id="count"></span><span id="status"></span>
  <button id="wrap" title="Soft-wrap">↵</button>
  <button id="pause" title="Pause scrolling (new lines are kept)">⏸</button>
  <button id="clear" title="Clear Logcat (also on the device)">⌫</button>
  <button id="restart" title="Restart Logcat">↻</button>
</div>
<div id="scroll"><div id="rows"></div><div id="empty">No device connected.</div></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
// Bundlers may name functions with a helper; inside the view it does nothing.
const __name = (f) => f;
const compileFilter = ${compileFilter.toString()};
const MAX = 200000, H = 18;
let all = [], shown = [], mine = [], test = () => true, paused = false, wrap = false, stick = true;
const $ = (id) => document.getElementById(id);
const scroll = $("scroll"), rows = $("rows"), filter = $("filter"), device = $("device");
const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const frame = /\\(([\\w$]+\\.(?:kt|java)):(\\d+)\\)/;
function row(l, i) {
  const msg = esc(l[5]).replace(frame, (m) => '<a data-i="' + i + '">' + m + "</a>");
  const pkg = l[6] || l[1];
  return '<div class="row ' + l[3] + '"><span class="t">' + l[0] + '</span> <span class="p">' + esc(String(pkg)).padEnd(28).slice(0, 40) + '</span><span class="L">' + l[3] + '</span><span class="g">' + esc(l[4]) + "</span>  " + msg + "</div>";
}
function draw() {
  $("empty").style.display = shown.length || device.options.length ? "none" : "";
  $("count").textContent = all.length ? (shown.length === all.length ? all.length : shown.length + " / " + all.length) + " lines" : "";
  if (wrap) {
    // Soft-wrapped rows have no fixed height: the last 3000 are drawn.
    if (scroll.firstChild && scroll.firstChild.id === "spacer") scroll.firstChild.style.height = "0";
    rows.style.top = "0";
    const from = Math.max(0, shown.length - 3000);
    rows.innerHTML = shown.slice(from).map((l, k) => row(l, from + k)).join("");
    rows.querySelectorAll(".row").forEach((r) => { r.style.whiteSpace = "pre-wrap"; r.style.height = "auto"; });
    if (stick) scroll.scrollTop = scroll.scrollHeight;
    return;
  }
  const total = shown.length * H;
  if (!scroll.firstChild || scroll.firstChild.id !== "spacer") { const s = document.createElement("div"); s.id = "spacer"; scroll.prepend(s); }
  scroll.firstChild.style.height = total + "px";
  if (stick) scroll.scrollTop = total;
  const first = Math.max(0, Math.floor(scroll.scrollTop / H) - 20);
  const count = Math.ceil(scroll.clientHeight / H) + 40;
  rows.style.top = first * H + "px";
  rows.innerHTML = shown.slice(first, first + count).map((l, k) => row(l, first + k)).join("");
}
let scheduled = false;
const redraw = () => { if (!scheduled) { scheduled = true; requestAnimationFrame(() => { scheduled = false; draw(); }); } };
function refilter() {
  test = compileFilter(filter.value, mine);
  shown = all.filter(test);
  stick = true;
  redraw();
}
scroll.addEventListener("scroll", () => {
  stick = !paused && scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - H * 2;
  if (!wrap) redraw();
});
new ResizeObserver(redraw).observe(scroll);
let typing;
filter.addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(() => { refilter(); vscode.postMessage({ type: "filter", value: filter.value }); vscode.setState({ filter: filter.value }); }, 150); });
device.addEventListener("change", () => vscode.postMessage({ type: "device", serial: device.value }));
$("pause").onclick = () => { paused = !paused; $("pause").classList.toggle("on", paused); stick = !paused; redraw(); };
$("wrap").onclick = () => { wrap = !wrap; $("wrap").classList.toggle("on", wrap); redraw(); };
$("clear").onclick = () => { all = []; shown = []; redraw(); vscode.postMessage({ type: "clear" }); };
$("restart").onclick = () => { all = []; shown = []; redraw(); vscode.postMessage({ type: "restart" }); };
rows.addEventListener("click", (e) => {
  const a = e.target.closest("a");
  if (a) vscode.postMessage({ type: "open", message: shown[Number(a.dataset.i)][5] });
});
window.addEventListener("message", ({ data: m }) => {
  if (m.type === "init") { filter.value = vscode.getState()?.filter ?? m.filter; mine = m.mine; refilter(); }
  else if (m.type === "current") { mine = m.mine; device.value = m.serial; refilter(); }
  else if (m.type === "reset") { all = []; shown = []; redraw(); }
  else if (m.type === "status") $("status").textContent = m.text ? " · " + m.text : "";
  else if (m.type === "devices") {
    device.innerHTML = m.devices.map((d) => '<option value="' + d.serial + '">' + esc(d.label) + "</option>").join("");
    if (m.current && m.devices.some((d) => d.serial === m.current)) device.value = m.current;
    redraw();
  } else if (m.type === "lines") {
    for (const l of m.lines) { all.push(l); if (test(l)) shown.push(l); }
    if (all.length > MAX) { all = all.slice(all.length - MAX * 0.8); shown = all.filter(test); }
    if (!paused) redraw();
  }
});
vscode.postMessage({ type: "ready" });
</script></body></html>`;
  }
  dispose() {
    this.stop();
    for (const s of this.subs) s.dispose();
  }
}
