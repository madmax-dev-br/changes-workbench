import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { HttpLogParser, toCurl, type Exchange } from "../host/http";
import type { Devices } from "./devices";
import type { Logcat } from "./logcat";

const MAX_CALLS = 3000;
/** Bodies above this size are cut in the list sent to the view; the editor gets them whole. */
const VIEW_BODY = 256 * 1024;

/**
 * HTTP calls of the device's apps, from OkHttp's HttpLoggingInterceptor output in Logcat:
 * method, URL, status, time, headers and bodies, with Copy as cURL. Reads the Logcat stream, so it
 * costs no process of its own.
 */
export class Network implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private parser = new HttpLogParser();
  private calls = new Map<number, Exchange>();
  private changed = new Set<number>();
  private timer?: NodeJS.Timeout;
  private ready = false;
  private subs: vscode.Disposable[] = [];
  private attached?: vscode.Disposable;

  constructor(
    private logcat: Logcat,
    private devices: Devices,
    private mine: () => string[],
  ) {
    this.subs.push(
      vscode.window.registerWebviewViewProvider("changesWorkbench.network", this, { webviewOptions: { retainContextWhenHidden: true } }),
      vscode.commands.registerCommand("changesWorkbench.devices.network", async (d?: { serial: string }) => {
        await vscode.commands.executeCommand("setContext", "changesWorkbench.logcatOpened", true);
        await vscode.commands.executeCommand("changesWorkbench.network.focus");
        if (d?.serial) logcat.switchTo(d.serial);
      }),
      logcat.onLines((lines) => {
        for (const l of lines) {
          const e = this.parser.push(l);
          if (!e) continue;
          this.calls.set(e.id, e);
          this.changed.add(e.id);
        }
        while (this.calls.size > MAX_CALLS) this.calls.delete(this.calls.keys().next().value!);
        if (this.changed.size) this.timer ??= setTimeout(() => this.flush(), 150);
      }),
      logcat.onDidChangeDevice(() => {
        this.parser.reset();
        this.calls.clear();
        this.post({ type: "reset" });
        this.sendDevices();
      }),
      devices.onDidChange(() => this.sendDevices()),
    );
  }
  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    this.ready = false;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html();
    view.webview.onDidReceiveMessage((m) => void this.message(m));
    this.attached ??= this.logcat.attach();
    view.onDidDispose(() => {
      this.view = undefined;
      this.attached?.dispose();
      this.attached = undefined;
    });
  }
  private slim(e: Exchange): Exchange {
    const cut = (s: string) => (s.length > VIEW_BODY ? s.slice(0, VIEW_BODY) + `\n… ${s.length - VIEW_BODY} more characters (Open in Editor shows all)` : s);
    return { ...e, requestBody: cut(e.requestBody), responseBody: cut(e.responseBody) };
  }
  private flush() {
    this.timer = undefined;
    const calls = [...this.changed].map((id) => this.calls.get(id)).filter((e): e is Exchange => Boolean(e));
    this.changed.clear();
    this.post({ type: "calls", calls: calls.map((e) => this.slim(e)) });
  }
  private post(m: object) {
    if (this.ready) void this.view?.webview.postMessage(m);
  }
  private sendDevices() {
    this.post({
      type: "devices",
      devices: this.devices.online().map((d) => ({ serial: d.serial, label: `${this.devices.label(d)}${d.release ? ` · Android ${d.release}` : ""}` })),
      current: this.logcat.device,
    });
  }
  private async message(m: { type: string; id?: number; which?: string; serial?: string }) {
    const call = m.id === undefined ? undefined : this.calls.get(m.id);
    if (m.type === "ready") {
      this.ready = true;
      this.post({ type: "init", mine: this.mine() });
      this.sendDevices();
      this.post({ type: "calls", calls: [...this.calls.values()].map((e) => this.slim(e)) });
    } else if (m.type === "device" && m.serial) this.logcat.switchTo(m.serial);
    else if (m.type === "clear") {
      this.calls.clear();
      this.parser.reset();
    } else if (m.type === "curl" && call) {
      await vscode.env.clipboard.writeText(toCurl(call));
      void vscode.window.setStatusBarMessage("$(check) Copied as cURL", 2500);
    } else if (m.type === "copyUrl" && call) await vscode.env.clipboard.writeText(call.url);
    else if (m.type === "open" && call) {
      const body = m.which === "request" ? call.requestBody : call.responseBody;
      const headers = m.which === "request" ? call.requestHeaders : call.responseHeaders;
      const type = headers.find(([k]) => /^content-type$/i.test(k))?.[1] ?? "";
      let content = body;
      let language = /json/.test(type) ? "json" : /xml/.test(type) ? "xml" : /html/.test(type) ? "html" : "plaintext";
      try {
        content = JSON.stringify(JSON.parse(body), null, 2);
        language = "json";
      } catch {}
      const doc = await vscode.workspace.openTextDocument({ content, language });
      await vscode.window.showTextDocument(doc, { preview: true });
    }
  }
  private html() {
    const nonce = randomBytes(16).toString("base64");
    const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
  body { display: flex; flex-direction: column; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
  .bar { display: flex; gap: 6px; align-items: center; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); flex: none; }
  select, input[type=text] { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; padding: 2px 4px; font: inherit; }
  #filter { flex: 1; min-width: 100px; }
  button { background: transparent; color: var(--vscode-foreground); border: 1px solid transparent; border-radius: 3px; padding: 2px 6px; cursor: pointer; font: inherit; }
  button:hover { background: var(--vscode-toolbar-hoverBackground); }
  label { white-space: nowrap; display: flex; align-items: center; gap: 3px; }
  #count { opacity: .7; white-space: nowrap; }
  main { flex: 1; display: flex; min-height: 0; }
  #list { flex: 1 1 55%; overflow: auto; min-width: 0; }
  #details { flex: 1 1 45%; overflow: auto; border-left: 1px solid var(--vscode-panel-border); display: none; min-width: 0; }
  main.open #details { display: block; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
  th { position: sticky; top: 0; background: var(--vscode-panel-background, var(--vscode-editor-background)); text-align: left; font-weight: normal; opacity: .7; padding: 2px 6px; border-bottom: 1px solid var(--vscode-panel-border); }
  td { padding: 1px 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; height: 18px; }
  tr.call { cursor: pointer; } tr.call:hover { background: var(--vscode-list-hoverBackground); }
  tr.sel { background: var(--vscode-list-activeSelectionBackground) !important; color: var(--vscode-list-activeSelectionForeground); }
  .s2 { color: var(--vscode-charts-green); } .s3 { color: var(--vscode-charts-blue); } .s4 { color: var(--vscode-charts-yellow); } .s5, .err { color: var(--vscode-errorForeground); } .pending { opacity: .6; }
  .host { opacity: .6; }
  .tabs { display: flex; gap: 2px; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); position: sticky; top: 0; background: var(--vscode-panel-background, var(--vscode-editor-background)); }
  .tabs button.on { border-bottom: 1px solid var(--vscode-panelTitle-activeBorder); }
  .pane { padding: 6px 10px; }
  h4 { margin: 10px 0 4px; font-weight: 600; opacity: .8; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 1px 10px; margin: 0; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
  dt { opacity: .7; } dd { margin: 0; word-break: break-all; }
  pre { margin: 0; white-space: pre-wrap; word-break: break-all; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); background: var(--vscode-textCodeBlock-background); padding: 6px; border-radius: 3px; }
  .actions { display: flex; gap: 6px; margin: 6px 0; flex-wrap: wrap; }
  .actions button { border-color: var(--vscode-button-border, var(--vscode-panel-border)); }
  #empty { padding: 16px; opacity: .85; max-width: 760px; line-height: 1.5; }
  code { font-family: var(--vscode-editor-font-family); }
</style></head><body>
<div class="bar">
  <select id="device" title="Device"></select>
  <input id="filter" type="text" spellcheck="false" placeholder="Filter: URL, method, status (404, 5xx), text in bodies">
  <label title="Only the apps of this project"><input id="mine" type="checkbox" checked> My apps</label>
  <span id="count"></span>
  <button id="clear" title="Clear">⌫</button>
</div>
<main id="main">
  <div id="list">
    <table><colgroup><col style="width:9ch"><col style="width:6ch"><col><col style="width:8ch"><col style="width:11ch"><col style="width:13ch"></colgroup>
    <thead><tr><th>Time</th><th>Status</th><th>Request</th><th>Duration</th><th>Size</th><th>App</th></tr></thead><tbody id="rows"></tbody></table>
    <div id="empty">
      <b>No HTTP calls yet.</b> Calls appear here as your app logs them with OkHttp's logging interceptor (Retrofit included), on the device selected above.
      If you see none, add it to the debug client:
      <pre>// build.gradle: debugImplementation("com.squareup.okhttp3:logging-interceptor:4.12.0")
OkHttpClient.Builder()
    .addInterceptor(HttpLoggingInterceptor().apply { level = HttpLoggingInterceptor.Level.BODY })
    .build()</pre>
      Level <code>BODY</code> shows headers and bodies; <code>HEADERS</code> and <code>BASIC</code> show less. Lines tagged <code>okhttp.OkHttpClient</code> or <code>OkHttp</code> are read.
    </div>
  </div>
  <div id="details"></div>
</main>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let calls = new Map(), mine = [], selected, tab = "response", order = [];
const size = (e) => { const m = /(\\d+)-byte/.exec(e.responseNote || ""); const n = m ? Number(m[1]) : e.responseBody.length; return e.status === undefined ? "" : n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB"; };
const statusText = (e) => e.error ? "failed" : e.status ?? "…";
const statusClass = (e) => e.error ? "err" : e.status ? "s" + String(e.status)[0] : "pending";
function matches(e) {
  if ($("mine").checked && mine.length && !mine.some((id) => e.pkg === id || e.pkg.startsWith(id + ":"))) return false;
  const q = $("filter").value.trim().toLowerCase();
  if (!q) return true;
  return q.split(/\\s+/).every((t) => {
    if (/^[1-5]xx$/.test(t)) return String(e.status ?? "")[0] === t[0];
    if (/^\\d{3}$/.test(t)) return String(e.status) === t;
    return (e.method + " " + e.url + " " + (e.error || "")).toLowerCase().includes(t) || e.requestBody.toLowerCase().includes(t) || e.responseBody.toLowerCase().includes(t);
  });
}
function rowHtml(e) {
  let host = "", path = e.url;
  try { const u = new URL(e.url); host = u.host; path = u.pathname + u.search; } catch {}
  return '<tr class="call' + (e.id === selected ? " sel" : "") + '" data-id="' + e.id + '"><td>' + esc(e.time.slice(6, 14)) + '</td><td class="' + statusClass(e) + '">' + esc(statusText(e)) +
    '</td><td title="' + esc(e.method + " " + e.url) + '"><b>' + esc(e.method) + "</b> " + esc(path) + ' <span class="host">' + esc(host) + "</span></td><td>" + (e.ms !== undefined ? e.ms + " ms" : "") +
    "</td><td>" + size(e) + '</td><td title="' + esc(e.pkg) + '">' + esc(e.pkg.split(".").pop()) + "</td></tr>";
}
let scheduled = false;
function render() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    const list = [...calls.values()].filter(matches);
    const atBottom = $("list").scrollTop + $("list").clientHeight >= $("list").scrollHeight - 30;
    $("rows").innerHTML = list.slice(-1500).map(rowHtml).join("");
    $("empty").style.display = calls.size ? "none" : "";
    $("count").textContent = calls.size ? (list.length === calls.size ? calls.size : list.length + " / " + calls.size) + " calls" : "";
    if (atBottom) $("list").scrollTop = $("list").scrollHeight;
    details();
  });
}
function pretty(body, headers) {
  if (!body) return "";
  try { return JSON.stringify(JSON.parse(body), null, 2); } catch { return body; }
}
function headersHtml(h) { return h.length ? "<dl>" + h.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") + "</dl>" : '<div class="host">No headers logged.</div>'; }
function details() {
  const e = calls.get(selected);
  $("main").classList.toggle("open", Boolean(e));
  if (!e) return;
  const t = (name, label) => '<button data-tab="' + name + '" class="' + (tab === name ? "on" : "") + '">' + label + "</button>";
  let pane = "";
  if (tab === "overview") {
    pane = "<dl><dt>URL</dt><dd>" + esc(e.url) + "</dd><dt>Method</dt><dd>" + esc(e.method || "?") + '</dd><dt>Status</dt><dd class="' + statusClass(e) + '">' + esc(e.error ? "Failed: " + e.error : (e.status ?? "waiting…") + " " + (e.message || "")) +
      "</dd><dt>Duration</dt><dd>" + (e.ms !== undefined ? e.ms + " ms" : "") + "</dd><dt>Started</dt><dd>" + esc(e.time) + "</dd><dt>App</dt><dd>" + esc(e.pkg || e.pid) + "</dd>" +
      (e.requestNote ? "<dt>Request body</dt><dd>" + esc(e.requestNote) + "</dd>" : "") + (e.responseNote ? "<dt>Response body</dt><dd>" + esc(e.responseNote) + "</dd>" : "") + "</dl>";
  } else {
    const req = tab === "request";
    const body = req ? e.requestBody : e.responseBody;
    pane = "<h4>Headers</h4>" + headersHtml(req ? e.requestHeaders : e.responseHeaders) + "<h4>Body</h4>" +
      (body ? '<div class="actions"><button data-open="' + tab + '">Open in Editor</button></div><pre>' + esc(pretty(body)) + "</pre>" : '<div class="host">' + esc((req ? e.requestNote : e.responseNote) || "No body logged (level HEADERS or BASIC, or none sent).") + "</div>");
  }
  $("details").innerHTML = '<div class="tabs">' + t("overview", "Overview") + t("request", "Request") + t("response", "Response") +
    '<span style="flex:1"></span><button data-act="curl" title="Copy as cURL">cURL</button><button data-act="copyUrl" title="Copy URL">URL</button><button data-act="close" title="Close">✕</button></div><div class="pane">' + pane + "</div>";
}
$("rows").addEventListener("click", (ev) => { const tr = ev.target.closest("tr"); if (!tr) return; selected = Number(tr.dataset.id); render(); });
$("details").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  if (b.dataset.tab) { tab = b.dataset.tab; details(); }
  else if (b.dataset.open) vscode.postMessage({ type: "open", id: selected, which: b.dataset.open });
  else if (b.dataset.act === "close") { selected = undefined; render(); }
  else if (b.dataset.act) vscode.postMessage({ type: b.dataset.act, id: selected });
});
document.addEventListener("keydown", (ev) => {
  if (ev.target.tagName === "INPUT" || selected === undefined) return;
  const list = [...calls.values()].filter(matches);
  const i = list.findIndex((e) => e.id === selected);
  if (ev.key === "ArrowDown" && list[i + 1]) { selected = list[i + 1].id; render(); ev.preventDefault(); }
  if (ev.key === "ArrowUp" && list[i - 1]) { selected = list[i - 1].id; render(); ev.preventDefault(); }
  if (ev.key === "Escape") { selected = undefined; render(); }
});
$("filter").addEventListener("input", render);
$("mine").addEventListener("change", render);
$("device").addEventListener("change", () => vscode.postMessage({ type: "device", serial: $("device").value }));
$("clear").onclick = () => { calls.clear(); selected = undefined; render(); vscode.postMessage({ type: "clear" }); };
window.addEventListener("message", ({ data: m }) => {
  if (m.type === "init") { mine = m.mine; render(); }
  else if (m.type === "reset") { calls.clear(); selected = undefined; render(); }
  else if (m.type === "devices") {
    $("device").innerHTML = m.devices.length ? m.devices.map((d) => '<option value="' + esc(d.serial) + '">' + esc(d.label) + "</option>").join("") : "<option>No device</option>";
    if (m.current) $("device").value = m.current;
  } else if (m.type === "calls") {
    for (const e of m.calls) calls.set(e.id, e);
    while (calls.size > ${MAX_CALLS}) calls.delete(calls.keys().next().value);
    render();
  }
});
vscode.postMessage({ type: "ready" });
</script></body></html>`;
  }
  dispose() {
    this.attached?.dispose();
    for (const s of this.subs) s.dispose();
  }
}
