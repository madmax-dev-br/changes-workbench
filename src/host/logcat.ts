/** One logcat entry: time, pid, tid, level, tag, message, and the app's package once known. */
export type LogLine = [time: string, pid: number, tid: number, level: string, tag: string, message: string, pkg: string];

const THREADTIME = /^(\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.*?)\s*:(?: (.*))?$/;
/** A `logcat -v threadtime` line; undefined for separators such as `--------- beginning of main`. */
export function parseLogcatLine(line: string): LogLine | undefined {
  const m = THREADTIME.exec(line.replace(/\r$/, ""));
  if (!m) return;
  return [m[1], Number(m[2]), Number(m[3]), m[4] === "F" ? "A" : m[4], m[5], m[6] ?? "", ""];
}
/** `ps -A -o PID,NAME` (or the older `ps` with the name last): package or process name by pid. */
export function parsePs(output: string) {
  const map = new Map<number, string>();
  const lines = output.split("\n");
  const header = lines[0]?.trim().split(/\s+/) ?? [];
  const pidColumn = Math.max(header.indexOf("PID"), 0);
  for (const line of lines.slice(1)) {
    const f = line.trim().split(/\s+/);
    const pid = Number(f[pidColumn]);
    const name = f.at(-1);
    if (pid && name && !name.startsWith("[")) map.set(pid, name);
  }
  return map;
}

/**
 * Android Studio's Logcat query, compiled to a predicate: `package:mine`, `package:com.app`,
 * `tag:OkHttp`, `-tag:Choreographer`, `level:WARN` (or `level:W`), `is:crash`, `is:stacktrace`, and
 * free text (case-insensitive; `/regex/` for a regular expression). Terms are ANDed; repeated
 * `package:` and `tag:` terms are ORed. Self-contained: it also runs inside the Logcat view.
 */
export function compileFilter(query: string, mine: string[]) {
  const levels = "VDIWEA";
  const names: Record<string, string> = { VERBOSE: "V", DEBUG: "D", INFO: "I", WARN: "W", WARNING: "W", ERROR: "E", ASSERT: "A", FATAL: "A" };
  const packages: ((p: string) => boolean)[] = [];
  const tags: ((t: string) => boolean)[] = [];
  const tests: ((l: LogLine) => boolean)[] = [];
  const text = (v: string) => {
    if (v.length > 2 && v.startsWith("/") && v.endsWith("/")) {
      try {
        const r = new RegExp(v.slice(1, -1), "i");
        return (s: string) => r.test(s);
      } catch {}
    }
    const low = v.toLowerCase();
    return (s: string) => s.toLowerCase().includes(low);
  };
  const tokens = query.match(/-?\w+:(?:"[^"]*"|\S+)|"[^"]*"|\S+/g) ?? [];
  for (const raw of tokens) {
    const negate = raw.startsWith("-") && raw.includes(":");
    const token = negate ? raw.slice(1) : raw;
    const m = /^(\w+):(.*)$/.exec(token);
    const value = m ? m[2].replace(/^"|"$/g, "") : token.replace(/^"|"$/g, "");
    const key = m?.[1].toLowerCase();
    if (key === "package" || key === "pkg") {
      const ok = value === "mine" ? (p: string) => mine.some((id) => p === id || p.startsWith(id + ":")) : text(value);
      if (negate) tests.push((l) => !ok(l[6]));
      else packages.push(ok);
    } else if (key === "tag") {
      const ok = text(value);
      if (negate) tests.push((l) => !ok(l[4]));
      else tags.push(ok);
    } else if (key === "level") {
      const min = levels.indexOf(names[value.toUpperCase()] ?? value.toUpperCase()[0]);
      if (min >= 0) tests.push((l) => levels.indexOf(l[3]) >= min);
    } else if (key === "is" && value === "crash") tests.push((l) => l[3] === "A" || (l[3] === "E" && (l[4] === "AndroidRuntime" || /FATAL EXCEPTION/.test(l[5]))));
    else if (key === "is" && value === "stacktrace") tests.push((l) => /^\s+at\s|^Caused by:|Exception|Error:/.test(l[5]));
    else if (key === "message" || key === "msg") {
      const ok = text(value);
      tests.push(negate ? (l) => !ok(l[5]) : (l) => ok(l[5]));
    } else {
      const ok = text(raw.replace(/^"|"$/g, ""));
      tests.push((l) => ok(l[5]) || ok(l[4]));
    }
  }
  return (l: LogLine) => (!packages.length || packages.some((p) => p(l[6]))) && (!tags.length || tags.some((t) => t(l[4]))) && tests.every((t) => t(l));
}
/** `at com.shop.Cart.add(Cart.kt:42)`: the file, line and class a stack frame points to. */
export function stackFrame(message: string) {
  const m = /\bat\s+([\w$.]+)\.[\w$<>]+\(([\w$]+\.(?:kt|java)):(\d+)\)/.exec(message) ?? /\(([\w$]+\.(?:kt|java)):(\d+)\)/.exec(message);
  if (!m) return;
  return m.length === 4 ? { cls: m[1], file: m[2], line: Number(m[3]) } : { cls: "", file: m[1], line: Number(m[2]) };
}
