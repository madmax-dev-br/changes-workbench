import type { LogLine } from "./logcat";

/** One HTTP call as OkHttp's HttpLoggingInterceptor wrote it to Logcat. */
export interface Exchange {
  id: number;
  pid: number;
  pkg: string;
  time: string;
  method: string;
  url: string;
  requestHeaders: [string, string][];
  requestBody: string;
  /** `17-byte body`, `binary 1024-byte body omitted`… */
  requestNote?: string;
  status?: number;
  message?: string;
  ms?: number;
  responseHeaders: [string, string][];
  responseBody: string;
  responseNote?: string;
  error?: string;
  done: boolean;
}
type Phase = "requestHeaders" | "requestBody" | "waiting" | "responseHeaders" | "responseBody";
interface State {
  exchange: Exchange;
  phase: Phase;
  /** Length of the last body piece: 4000 means Android cut a longer line there. */
  last?: number;
}

/** Tags OkHttp's logger uses on Android (`okhttp.OkHttpClient`; `OkHttp` for custom loggers). */
export const isHttpTag = (tag: string) => /^(?:okhttp\.OkHttpClient|OkHttp|OkHttpClient|HttpLoggingInterceptor|HttpLogging)$/i.test(tag);

const REQUEST = /^--> ([A-Z]+) (\S+)(?: (?:h2|http\/[\d.]+|h2_prior_knowledge|quic))?(?: \((.+)\))?$/;
const RESPONSE = /^<-- (\d{3})(?: (.*?))? (\S+) \((\d+)ms(?:, (.+))?\)$/;
const HEADER = /^([\w-]+): ?(.*)$/;

/**
 * Pairs requests with their responses. The interceptor logs a call's request and response from the
 * same thread, so calls running at the same time are told apart by process and thread.
 */
export class HttpLogParser {
  private open = new Map<string, State>();
  private nextId = 1;
  /** Feed one Logcat line; returns the call it changed, if any. */
  push(line: LogLine): Exchange | undefined {
    const [time, pid, tid, , tag, message, pkg] = line;
    if (!isHttpTag(tag)) return;
    const key = `${pid}:${tid}`;
    const state = this.open.get(key);
    const req = message.startsWith("--> ") && !message.startsWith("--> END") ? REQUEST.exec(message) : null;
    if (req) {
      const exchange: Exchange = {
        id: this.nextId++,
        pid,
        pkg,
        time,
        method: req[1],
        url: req[2],
        requestHeaders: [],
        requestBody: "",
        requestNote: req[3],
        responseHeaders: [],
        responseBody: "",
        done: false,
      };
      this.open.set(key, { exchange, phase: "requestHeaders" });
      return exchange;
    }
    if (message.startsWith("<-- HTTP FAILED: ")) {
      const exchange = state?.exchange ?? this.orphan(line, "");
      exchange.error = message.slice(17);
      exchange.done = true;
      this.open.delete(key);
      return exchange;
    }
    const res = message.startsWith("<-- ") && !message.startsWith("<-- END") ? RESPONSE.exec(message) : null;
    if (res) {
      const exchange = state?.exchange ?? this.orphan(line, res[3]);
      exchange.status = Number(res[1]);
      exchange.message = res[2];
      exchange.ms = Number(res[4]);
      if (!exchange.url) exchange.url = res[3];
      // BASIC level: one line, nothing follows.
      if (res[5]) {
        exchange.responseNote = res[5];
        exchange.done = true;
        this.open.delete(key);
      } else this.open.set(key, { exchange, phase: "responseHeaders" });
      return exchange;
    }
    if (!state) return;
    const { exchange } = state;
    if (message.startsWith("--> END")) {
      const note = /\((.+)\)$/.exec(message)?.[1];
      if (note) exchange.requestNote = note;
      state.phase = "waiting";
      return exchange;
    }
    if (message.startsWith("<-- END HTTP")) {
      const note = /\((.+)\)$/.exec(message)?.[1];
      if (note) exchange.responseNote = note;
      exchange.done = true;
      this.open.delete(key);
      return exchange;
    }
    switch (state.phase) {
      case "requestHeaders":
      case "responseHeaders": {
        if (message === "") {
          state.phase = state.phase === "requestHeaders" ? "requestBody" : "responseBody";
          state.last = undefined;
          return;
        }
        const h = HEADER.exec(message);
        if (!h) {
          // A body logged without the blank line before it.
          state.phase = state.phase === "requestHeaders" ? "requestBody" : "responseBody";
          state.last = undefined;
          return this.body(state, message);
        }
        (state.phase === "requestHeaders" ? exchange.requestHeaders : exchange.responseHeaders).push([h[1], h[2]]);
        return exchange;
      }
      case "requestBody":
      case "responseBody":
        return this.body(state, message);
    }
  }
  private body(state: State, text: string) {
    const e = state.exchange;
    // Android splits long messages at line breaks and every 4000 characters.
    const join = (body: string, first: boolean) => (first ? text : body + (state.last === 4000 ? "" : "\n") + text);
    if (state.phase === "requestBody") e.requestBody = join(e.requestBody, state.last === undefined);
    else e.responseBody = join(e.responseBody, state.last === undefined);
    state.last = text.length;
    return e;
  }
  /** A response whose request was not seen (Logcat started in between). */
  private orphan(line: LogLine, url: string): Exchange {
    return { id: this.nextId++, pid: line[1], pkg: line[6], time: line[0], method: "", url, requestHeaders: [], requestBody: "", responseHeaders: [], responseBody: "", done: false };
  }
  reset() {
    this.open.clear();
  }
}

/** The call as a `curl` command line. */
export function toCurl(e: Exchange) {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const parts = ["curl", ...(e.method && e.method !== "GET" ? ["-X", e.method] : []), q(e.url)];
  for (const [k, v] of e.requestHeaders) if (!/^content-length$/i.test(k)) parts.push("-H", q(`${k}: ${v}`));
  if (e.requestBody) parts.push("--data-raw", q(e.requestBody));
  return parts.join(" ");
}
