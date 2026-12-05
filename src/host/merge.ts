/**
 * Three-way merge for the merge window: a line diff3 of base, yours and theirs, and Android
 * Studio's "Resolve simple conflicts" (the magic wand) on what is left.
 */

/** Pairs of equal items, `[indexInA, indexInB]`, increasing in both: a longest common subsequence. */
export function matches<T>(a: readonly T[], b: readonly T[], limit = 6000): [number, number][] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length,
    endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) endA--, endB--;
  const out: [number, number][] = [];
  for (let i = 0; i < start; i++) out.push([i, i]);
  const middle = myers(a.slice(start, endA), b.slice(start, endB), limit);
  for (const [i, j] of middle) out.push([i + start, j + start]);
  for (let i = endA, j = endB; i < a.length; i++, j++) out.push([i, j]);
  return out;
}

/** Myers' O((N+M)D) diff; past `limit` edits it gives up and reports no common items. */
function myers<T>(a: readonly T[], b: readonly T[], limit: number): [number, number][] {
  const n = a.length,
    m = b.length;
  if (!n || !m) return [];
  const max = n + m;
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, limit); d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) x++, y++;
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return [];
  // Walk the trace back from (n, m).
  const out: [number, number][] = [];
  let x = n,
    y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d];
    // `prev` holds v before step d, for k in [-d-1, d+1]; index k + d + 1.
    const at = (k: number) => prev[k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) out.push([--x, --y]);
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) out.push([--x, --y]);
  return out.reverse();
}

export type Chunk =
  | { kind: "ok"; lines: string[] }
  | { kind: "conflict"; base: string[]; ours: string[]; theirs: string[]; resolved?: string[]; how?: string };

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** diff3 of three sequences: stable runs, one-sided changes taken, and conflicts where both sides changed. */
export function diff3<T extends string>(base: readonly T[], ours: readonly T[], theirs: readonly T[]) {
  const toOurs = new Map(matches(base, ours));
  const toTheirs = new Map(matches(base, theirs));
  const out: Chunk[] = [];
  const ok = (lines: string[]) => {
    if (!lines.length) return;
    const last = out.at(-1);
    if (last?.kind === "ok") last.lines.push(...lines);
    else out.push({ kind: "ok", lines: [...lines] });
  };
  let i = 0,
    a = 0,
    b = 0;
  while (i < base.length || a < ours.length || b < theirs.length) {
    const from = i;
    while (i < base.length && toOurs.get(i) === a && toTheirs.get(i) === b) i++, a++, b++;
    if (i > from) {
      ok(base.slice(from, i));
      continue;
    }
    let j = i;
    while (j < base.length && !(toOurs.has(j) && toTheirs.has(j))) j++;
    const aEnd = j < base.length ? toOurs.get(j)! : ours.length;
    const bEnd = j < base.length ? toTheirs.get(j)! : theirs.length;
    const o = ours.slice(a, aEnd),
      t = theirs.slice(b, bEnd),
      s = base.slice(i, j);
    if (same(o, s)) ok(t);
    else if (same(t, s) || same(o, t)) ok(o);
    else out.push({ kind: "conflict", base: s, ours: o, theirs: t });
    i = j;
    a = aEnd;
    b = bEnd;
  }
  return out;
}

/** Lines with their terminators, so CRLF files and a missing last newline come back as they were. */
export const splitLines = (text: string) => (text ? (text.match(/[^\n]*\n|[^\n]+$/g) ?? []) : []);

const IMPORT = /^\s*(?:import|package|from\s+\S+\s+import|using|#include|@import)\b|^\s*$/;
const tokens = (lines: string[]) => lines.join("").match(/\w+|\s+|[^\w\s]/g) ?? [];
const squash = (lines: string[]) => lines.join("").replace(/\s+/g, "");

/**
 * Android Studio's "Resolve simple conflicts", for one conflict: changes to different words of the
 * same lines merge, import lists are joined, and sides that differ only in whitespace take yours.
 * Undefined when it needs a person.
 */
export function resolveSimple(c: { base: string[]; ours: string[]; theirs: string[] }): { lines: string[]; how: string } | undefined {
  const { base, ours, theirs } = c;
  if (same(ours, theirs)) return { lines: ours, how: "same change" };
  if (same(ours, base)) return { lines: theirs, how: "theirs only" };
  if (same(theirs, base)) return { lines: ours, how: "yours only" };
  // Import lists: both sides' additions, without what either side removed.
  if (ours.length + theirs.length && [...base, ...ours, ...theirs].every((l) => IMPORT.test(l))) {
    const key = (l: string) => l.trim();
    const removed = new Set(base.map(key).filter((l) => l && (!ours.some((o) => key(o) === l) || !theirs.some((t) => key(t) === l))));
    const seen = new Set<string>();
    const kept = [...ours, ...theirs].filter((l) => {
      const k = key(l);
      if (!k) return false;
      if (removed.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const imports = ours.filter((l) => key(l));
    const sorted = imports.every((l, i) => i === 0 || key(imports[i - 1]) <= key(l));
    if (sorted) kept.sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
    const eol = /\r\n$/.test(ours[0] ?? theirs[0] ?? "") ? "\r\n" : "\n";
    const lines = kept.map((l) => (l.endsWith("\n") ? l : l + eol));
    // Keep a blank line that closes the block on both sides.
    if (ours.length && !key(ours.at(-1)!) && theirs.length && !key(theirs.at(-1)!)) lines.push(ours.at(-1)!);
    return { lines, how: "imports joined" };
  }
  if (squash(ours) === squash(theirs)) return { lines: ours, how: "whitespace only" };
  // Word by word: both sides edited different parts of the same lines.
  const words = diff3(tokens(base), tokens(ours), tokens(theirs));
  if (words.every((w) => w.kind === "ok")) {
    const text = words.flatMap((w) => (w.kind === "ok" ? w.lines : [])).join("");
    return { lines: splitLines(text), how: "words merged" };
  }
  return undefined;
}

export interface MergeResult {
  chunks: Chunk[];
  /** Conflicts in all, and how many the simple rules resolved. */
  total: number;
  resolved: number;
}
/** Line diff3, then the simple rules on every conflict. */
export function smartMerge(base: string, ours: string, theirs: string, simple = true): MergeResult {
  const chunks = diff3(splitLines(base), splitLines(ours), splitLines(theirs));
  let total = 0,
    resolved = 0;
  for (const c of chunks)
    if (c.kind === "conflict") {
      total++;
      const r = simple ? resolveSimple(c) : undefined;
      if (r) {
        c.resolved = r.lines;
        c.how = r.how;
        resolved++;
      }
    }
  return { chunks, total, resolved };
}

/** The merged text; conflicts left are written with Git's diff3 markers. */
export function mergedText(result: MergeResult, labels = { ours: "yours", base: "base", theirs: "theirs" }) {
  const eol = (lines: string[]) => (lines.length && !lines.at(-1)!.endsWith("\n") ? [...lines.slice(0, -1), lines.at(-1)! + "\n"] : lines);
  const out: string[] = [];
  for (const c of result.chunks) {
    if (c.kind === "ok") out.push(...c.lines);
    else if (c.resolved) out.push(...c.resolved);
    else
      out.push(
        `<<<<<<< ${labels.ours}\n`,
        ...eol(c.ours),
        `||||||| ${labels.base}\n`,
        ...eol(c.base),
        "=======\n",
        ...eol(c.theirs),
        `>>>>>>> ${labels.theirs}\n`,
      );
  }
  return out.join("");
}

/**
 * Edits that put the resolved conflicts into a merge editor's result, which starts with the
 * non-conflicting changes applied and each conflict either as the base or empty (it depends on the
 * editor's version). Regions the person already changed are left alone. Line numbers are 0-based;
 * `end` is exclusive.
 */
export function resultEdits(result: MergeResult, current: string) {
  const initial: string[] = [];
  const regions: { start: number; end: number; lines: string[] }[] = [];
  for (const c of result.chunks) {
    if (c.kind === "ok") initial.push(...c.lines);
    else {
      if (c.resolved) regions.push({ start: initial.length, end: initial.length + c.base.length, lines: c.resolved });
      initial.push(...c.base);
    }
  }
  const doc = splitLines(current);
  const map = new Map(matches(initial, doc));
  const edits: { start: number; end: number; text: string }[] = [];
  for (const r of regions) {
    // The base, still there in one piece.
    const first = map.get(r.start);
    if (r.end > r.start && first !== undefined) {
      let whole = true;
      for (let k = r.start; k < r.end; k++) if (map.get(k) !== first + (k - r.start)) whole = false;
      if (whole) {
        edits.push({ start: first, end: first + (r.end - r.start), text: r.lines.join("") });
        continue;
      }
    }
    // Or nothing between the lines around it, which are still neighbours.
    const before = r.start > 0 ? map.get(r.start - 1) : -1;
    const after = r.end < initial.length ? map.get(r.end) : doc.length;
    if (before === undefined || after === undefined || after !== before + 1) continue;
    edits.push({ start: before + 1, end: before + 1, text: r.lines.join("") });
  }
  return edits;
}

/** Conflict markers still in a file (Git's style, with or without the base section). */
export const hasConflictMarkers = (text: string) => /^<<<<<<< .*$[\s\S]*?^=======\r?$[\s\S]*?^>>>>>>> /m.test(text);
