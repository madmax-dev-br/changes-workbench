import * as vscode from "vscode";

/** A small least-recently-used cache: immutable Git data (blobs, commit files) never goes stale. */
export class Lru<K, V> {
  private map = new Map<K, V>();
  constructor(private limit: number) {}
  get(key: K) {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }
  set(key: K, value: V) {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.limit)
      this.map.delete(this.map.keys().next().value as K);
    return value;
  }
  delete(key: K) {
    this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
}

/** Runs `task` once calls stop for `ms`; a pending run can be forced with `flush`. */
export function debounce(task: () => void, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const call = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      task();
    }, ms);
  };
  call.flush = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    task();
  };
  call.cancel = () => clearTimeout(timer);
  return call;
}

const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31536000],
  ["month", 2592000],
  ["week", 604800],
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
];
const relative = new Intl.RelativeTimeFormat(vscode.env.language || "en", {
  numeric: "auto",
});
/** "3 days ago" from a Unix time in seconds. */
export function ago(seconds: number) {
  const diff = seconds - Date.now() / 1000;
  for (const [unit, size] of units)
    if (Math.abs(diff) >= size)
      return relative.format(Math.round(diff / size), unit);
  return relative.format(0, "minute");
}
const dateFormat = new Intl.DateTimeFormat(vscode.env.language || "en", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export const shortDate = (seconds: number) =>
  dateFormat.format(new Date(seconds * 1000));
export const longDate = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString(vscode.env.language || "en");

export const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message : String(e);
/** Wraps a command so a failure shows a message instead of an unhandled rejection. */
export function safe<A extends unknown[]>(fn: (...args: A) => unknown) {
  return async (...args: A) => {
    try {
      await fn(...args);
    } catch (e) {
      if (errorMessage(e) !== "Cancelled")
        void vscode.window.showErrorMessage(errorMessage(e));
    }
  };
}

export const posix = (p: string) => p.split("\\").join("/");
