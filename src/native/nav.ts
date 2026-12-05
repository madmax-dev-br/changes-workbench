import * as vscode from "vscode";

/** One entry of a file list the diff editor can step through (a change, or a commit's file). */
export interface NavEntry {
  /** The document the diff shows on its right side, used to find the entry again. */
  key: string;
  open(preview: boolean): Thenable<unknown>;
}

/**
 * IntelliJ's Alt+Left / Alt+Right in a diff: the last list a diff was opened from (Changes or a
 * commit) and the position in it.
 */
export class Navigator implements vscode.Disposable {
  private list: NavEntry[] = [];
  private index = -1;
  private sub: vscode.Disposable;
  constructor() {
    this.sub = vscode.window.onDidChangeActiveTextEditor(() => this.sync());
  }
  async open(list: NavEntry[], index: number, preview = true) {
    this.list = list;
    this.index = index;
    await list[index]?.open(preview);
    this.sync();
  }
  private sync() {
    const uri = vscode.window.activeTextEditor?.document.uri.toString();
    const at = uri ? this.list.findIndex((e) => e.key === uri) : -1;
    if (at >= 0) this.index = at;
    void vscode.commands.executeCommand(
      "setContext",
      "changesWorkbench.inList",
      at >= 0,
    );
  }
  async step(delta: number) {
    if (!this.list.length) return;
    const next = this.index + delta;
    if (next < 0 || next >= this.list.length) {
      void vscode.window.setStatusBarMessage(
        delta > 0 ? "Last file in the list" : "First file in the list",
        2000,
      );
      return;
    }
    this.index = next;
    await this.list[next].open(true);
  }
  dispose() {
    this.sub.dispose();
  }
}
