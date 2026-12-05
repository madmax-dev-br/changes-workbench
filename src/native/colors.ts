import * as vscode from "vscode";

/**
 * Android Studio / IntelliJ file status colors (contributed as `changesWorkbench.status.*`, with
 * Darcula values for dark themes and IntelliJ Light values for light ones).
 */
const ID: Record<string, string> = {
  M: "changesWorkbench.status.modified",
  R: "changesWorkbench.status.modified",
  A: "changesWorkbench.status.added",
  C: "changesWorkbench.status.added",
  D: "changesWorkbench.status.deleted",
  U: "changesWorkbench.status.conflict",
  "?": "changesWorkbench.status.unversioned",
};
export const statusColor = (status: string) => (ID[status] ? new vscode.ThemeColor(ID[status]) : undefined);
export const STATUS_NAME: Record<string, string> = {
  M: "Modified",
  A: "Added",
  D: "Deleted",
  R: "Renamed",
  U: "Merge conflict",
  "?": "Unversioned",
};
