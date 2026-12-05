import * as vscode from "vscode";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDeviceLines, readFrames, type Device } from "../host/adb";
import { run } from "../host/process";
import { safe } from "./util";


/**
 * Connected phones and emulators, kept live by one `adb track-devices` process (no polling),
 * started only once something asks for devices.
 */
export class Devices implements vscode.TreeDataProvider<Device | { avd: string }>, vscode.Disposable {
  private list: Device[] = [];
  private avds: string[] = [];
  private tracker?: ChildProcess;
  private details = new Map<string, Promise<void>>();
  private emitter = new vscode.EventEmitter<undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private changed = new vscode.EventEmitter<void>();
  /** The device list or the selected device changed. */
  readonly onDidChange = this.changed.event;
  private status = vscode.window.createStatusBarItem("changesWorkbench.device", vscode.StatusBarAlignment.Left, 98);
  private subs: vscode.Disposable[] = [];
  readonly view: vscode.TreeView<Device | { avd: string }>;
  private adbPath = "adb";
  private wanted = false;
  private error = "";

  constructor(private memento: vscode.Memento) {
    this.status.name = "Target device";
    this.status.command = "changesWorkbench.devices.select";
    this.view = vscode.window.createTreeView("changesWorkbench.devices", { treeDataProvider: this });
    this.subs.push(
      this.view,
      this.emitter,
      this.changed,
      this.status,
      this.view.onDidChangeVisibility(() => this.view.visible && this.start()),
      vscode.commands.registerCommand("changesWorkbench.devices.select", safe((d?: Device) => this.select(d))),
      vscode.commands.registerCommand("changesWorkbench.devices.refresh", safe(() => this.restart())),
      vscode.commands.registerCommand("changesWorkbench.devices.startEmulator", safe((n?: { avd: string }) => this.startEmulator(n?.avd))),
      vscode.commands.registerCommand("changesWorkbench.devices.logcat", safe((d?: Device) => this.logcat(d))),
      vscode.commands.registerCommand("changesWorkbench.devices.copySerial", (d: Device) => vscode.env.clipboard.writeText(d.serial)),
    );
  }
  /** Use the adb of the project's SDK (local.properties) when known. */
  setAdb(adb: string) {
    if (adb === this.adbPath) return;
    this.adbPath = adb;
    if (this.tracker) this.restart();
  }
  get adb() {
    return this.adbPath;
  }
  /** Start following devices (and show the device in the status bar). */
  start() {
    this.wanted = true;
    if (this.tracker) return;
    this.error = "";
    let buffer = "";
    const child = spawn(this.adbPath, ["track-devices", "-l"], { windowsHide: true });
    this.tracker = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const { frames, rest } = readFrames(buffer + chunk);
      buffer = rest;
      if (frames.length) this.update(parseDeviceLines(frames.at(-1)!));
    });
    child.on("error", (e) => {
      this.error = /ENOENT/.test(String(e)) ? "adb not found: install the Android SDK platform-tools." : String(e);
      this.tracker = undefined;
      this.update([]);
    });
    child.on("close", () => {
      if (this.tracker !== child) return;
      this.tracker = undefined;
      // adb's server restarted or was killed: follow it again shortly.
      if (this.wanted) setTimeout(() => this.wanted && this.start(), 2000);
    });
    void this.loadAvds();
  }
  private restart() {
    const t = this.tracker;
    this.tracker = undefined;
    t?.kill();
    this.start();
  }
  private update(devices: Device[]) {
    const known = new Map(this.list.map((d) => [d.serial, d]));
    this.list = devices.map((d) => ({ ...known.get(d.serial), ...d }));
    for (const d of this.list) if (d.state === "device") void this.describe(d);
    this.render();
  }
  private describe(d: Device) {
    const key = `${d.serial}`;
    if (this.details.has(key)) return this.details.get(key);
    const job = (async () => {
      const [release, avd] = await Promise.all([
        run(this.adbPath, ["-s", d.serial, "shell", "getprop", "ro.build.version.release"], os.homedir(), { timeout: 8000 })
          .then((b) => b.toString().trim())
          .catch(() => undefined),
        d.emulator
          ? run(this.adbPath, ["-s", d.serial, "emu", "avd", "name"], os.homedir(), { timeout: 8000 })
              .then((b) => b.toString().split("\n")[0].trim())
              .catch(() => undefined)
          : undefined,
      ]);
      const current = this.list.find((x) => x.serial === d.serial);
      if (current) Object.assign(current, { release, avd: avd || undefined });
      this.render();
    })();
    this.details.set(key, job);
    void job.finally(() => setTimeout(() => this.details.delete(key), 60000));
    return job;
  }
  private emulatorTool() {
    const sdk = path.dirname(path.dirname(this.adbPath));
    const tool = path.join(sdk, "emulator", process.platform === "win32" ? "emulator.exe" : "emulator");
    return existsSync(tool) ? tool : undefined;
  }
  private async loadAvds() {
    const tool = this.emulatorTool();
    if (!tool) return;
    this.avds = (await run(tool, ["-list-avds"], os.homedir(), { timeout: 10000 }).catch(() => Buffer.from("")))
      .toString()
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("INFO") && !l.includes(" "));
    this.render();
  }
  /** Online devices. */
  online() {
    return this.list.filter((d) => d.state === "device");
  }
  label(d: Device) {
    return d.avd ? d.avd.replace(/_/g, " ") : d.model;
  }
  /** The chosen device; the only one connected when nothing was chosen. */
  selected(): Device | undefined {
    const online = this.online();
    const saved = this.memento.get<string>("device");
    return online.find((d) => d.serial === saved) ?? (online.length === 1 ? online[0] : undefined);
  }
  /** The device to run on, asking when several are connected and none was chosen. */
  async target(): Promise<Device | undefined> {
    this.start();
    if (!this.list.length) await new Promise((r) => setTimeout(r, 600));
    const chosen = this.selected();
    if (chosen) return chosen;
    return this.select();
  }
  private render() {
    const d = this.selected();
    const online = this.online();
    this.status.text = d
      ? `$(device-mobile) ${this.label(d)}${d.release ? ` · ${d.release}` : ""}`
      : online.length
        ? `$(device-mobile) Choose device (${online.length})`
        : "$(device-mobile) No device";
    this.status.tooltip = d ? `Running on ${this.label(d)} (${d.serial}). Click to change.` : "Choose the phone or emulator to run on";
    if (this.wanted) this.status.show();
    this.view.description = online.length ? `${online.length} connected` : undefined;
    this.emitter.fire(undefined);
    this.changed.fire();
  }
  async select(device?: Device): Promise<Device | undefined> {
    this.start();
    if (device) {
      await this.memento.update("device", device.serial);
      this.render();
      return device;
    }
    type Item = vscode.QuickPickItem & { device?: Device; avd?: string };
    const current = this.selected();
    const running = new Set(this.list.map((d) => d.avd).filter(Boolean));
    const items: Item[] = [
      ...this.list.map((d) => ({
        label: `$(${d.state === "device" ? "device-mobile" : "warning"}) ${this.label(d)}`,
        description: [d.release && `Android ${d.release}`, d.serial, d.state !== "device" && d.state, d.serial === current?.serial && "selected"]
          .filter(Boolean)
          .join(" · "),
        device: d.state === "device" ? d : undefined,
      })),
      ...this.avds
        .filter((a) => !running.has(a))
        .map((avd) => ({ label: `$(play) ${avd.replace(/_/g, " ")}`, description: "start emulator", avd })),
    ];
    if (!items.length) {
      void vscode.window.showWarningMessage(this.error || "No phone or emulator is connected. Connect a device with USB debugging, or create an emulator in Android Studio's Device Manager.");
      return;
    }
    const picked = await vscode.window.showQuickPick(items, { title: "Run on device" });
    if (picked?.avd) {
      await this.startEmulator(picked.avd);
      return;
    }
    if (picked?.device) return this.select(picked.device);
  }
  private async startEmulator(avd?: string) {
    const tool = this.emulatorTool();
    if (!tool) throw new Error("The Android emulator was not found next to adb.");
    if (!avd) {
      await this.loadAvds();
      avd = await vscode.window.showQuickPick(this.avds, { title: "Start emulator" });
      if (!avd) return;
    }
    const child = spawn(tool, ["-avd", avd], { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", (e) => void vscode.window.showErrorMessage(`Emulator: ${e.message}`));
    child.unref();
    void vscode.window.setStatusBarMessage(`$(loading~spin) Starting ${avd}…`, 15000);
  }
  private async logcat(d?: Device) {
    const device = d ?? (await this.target());
    if (!device) return;
    const terminal = vscode.window.createTerminal({ name: `Logcat · ${this.label(device)}` });
    terminal.sendText(`"${this.adbPath}" -s ${device.serial} logcat -v color`);
    terminal.show();
  }

  getChildren(node?: Device | { avd: string }) {
    if (node) return [];
    this.start();
    const running = new Set(this.list.map((d) => d.avd).filter(Boolean));
    return [...this.list, ...this.avds.filter((a) => !running.has(a)).map((avd) => ({ avd }))];
  }
  getTreeItem(node: Device | { avd: string }): vscode.TreeItem {
    if (!("serial" in node)) {
      const item = new vscode.TreeItem(node.avd.replace(/_/g, " "));
      item.description = "emulator · off";
      item.iconPath = new vscode.ThemeIcon("vm-outline");
      item.contextValue = "avd";
      item.tooltip = "Start this emulator";
      return item;
    }
    const selected = this.selected()?.serial === node.serial;
    const item = new vscode.TreeItem(this.label(node));
    item.description = [node.release && `Android ${node.release}`, node.state !== "device" && node.state, selected && "● selected"]
      .filter(Boolean)
      .join(" · ");
    item.iconPath = new vscode.ThemeIcon(
      node.state !== "device" ? "warning" : node.emulator ? "vm-running" : "device-mobile",
      selected ? new vscode.ThemeColor("charts.green") : undefined,
    );
    item.tooltip = `${node.serial}\n${node.state === "unauthorized" ? "Accept the USB debugging prompt on the phone." : node.state}`;
    item.contextValue = node.state === "device" ? "device" : "device.offline";
    item.command = node.state === "device" ? { command: "changesWorkbench.devices.select", title: "Select", arguments: [node] } : undefined;
    return item;
  }
  dispose() {
    this.wanted = false;
    this.tracker?.kill();
    for (const s of this.subs) s.dispose();
  }
}
