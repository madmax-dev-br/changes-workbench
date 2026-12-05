import assert from "node:assert/strict";
import test from "node:test";
import { diff3, hasConflictMarkers, matches, mergedText, resultEdits, smartMerge, splitLines } from "../src/host/merge";

test("finds a longest common subsequence", () => {
  const a = "abcabba".split(""),
    b = "cbabac".split("");
  const m = matches(a, b);
  assert.equal(m.length, 4);
  for (const [i, j] of m) assert.equal(a[i], b[j]);
  for (let k = 1; k < m.length; k++) assert.ok(m[k][0] > m[k - 1][0] && m[k][1] > m[k - 1][1]);
  assert.deepEqual(matches([], ["x"]), []);
  assert.deepEqual(matches(["x", "y"], ["x", "y"]), [[0, 0], [1, 1]]);
});

test("diff3 takes one-sided changes and flags overlapping ones", () => {
  const base = ["a\n", "b\n", "c\n", "d\n"];
  const ours = ["a\n", "B\n", "c\n", "d\n"];
  const theirs = ["a\n", "b\n", "c\n", "D\n", "e\n"];
  assert.deepEqual(diff3(base, ours, theirs), [{ kind: "ok", lines: ["a\n", "B\n", "c\n", "D\n", "e\n"] }]);
  const both = diff3(base, ["a\n", "X\n", "c\n", "d\n"], ["a\n", "Y\n", "c\n", "d\n"]);
  assert.deepEqual(both[1], { kind: "conflict", base: ["b\n"], ours: ["X\n"], theirs: ["Y\n"] });
});

test("resolves simple conflicts like Android Studio's magic wand", () => {
  // Different words of the same line.
  const words = smartMerge("call(a, b)\n", "call(x, b)\n", "call(a, y)\n");
  assert.equal(words.resolved, 1);
  assert.equal(mergedText(words), "call(x, y)\n");
  // Imports added on both sides, one removed by theirs.
  const imports = smartMerge(
    "import a.A\nimport a.B\n\nclass C\n",
    "import a.A\nimport a.B\nimport b.D\n\nclass C\n",
    "import a.A\nimport a.Z\n\nclass C\n",
  );
  assert.equal(imports.total, 1);
  assert.equal(imports.resolved, 1);
  assert.equal(mergedText(imports), "import a.A\nimport a.Z\nimport b.D\n\nclass C\n");
  // Whitespace only.
  assert.equal(smartMerge("f(a)\n", "f( a )\n", "f(a )\n").resolved, 1);
  // A real conflict stays, with Git's markers.
  const real = smartMerge("val x = 1\n", "val x = 2\n", "val x = 3\n");
  assert.equal(real.resolved, 0);
  const text = mergedText(real, { ours: "HEAD", base: "base", theirs: "feature" });
  assert.equal(text, "<<<<<<< HEAD\nval x = 2\n||||||| base\nval x = 1\n=======\nval x = 3\n>>>>>>> feature\n");
  assert.ok(hasConflictMarkers(text));
  assert.ok(!hasConflictMarkers("a\n=======\nb\n"));
});

test("keeps CRLF and a missing last newline", () => {
  assert.deepEqual(splitLines("a\r\nb"), ["a\r\n", "b"]);
  const r = smartMerge("a\r\nb\r\nc", "A\r\nb\r\nc", "a\r\nb\r\nC");
  assert.equal(mergedText(r), "A\r\nb\r\nC");
});

test("puts resolutions into the merge editor's result, leaving edited regions alone", () => {
  const base = "one\nkeep(a, b)\ntwo\nval x = 1\nthree\n";
  const ours = "one\nkeep(x, b)\ntwo\nval x = 2\nthree\n";
  const theirs = "one\nkeep(a, y)\ntwo\nval x = 3\nthree\nfour\n";
  const r = smartMerge(base, ours, theirs);
  assert.equal(r.total, 2);
  assert.equal(r.resolved, 1);
  // What the merge editor shows first: base in the conflicts, the rest merged.
  const initial = "one\nkeep(a, b)\ntwo\nval x = 1\nthree\nfour\n";
  assert.deepEqual(resultEdits(r, initial), [{ start: 1, end: 2, text: "keep(x, y)\n" }]);
  // Lines added above move the edit; a region already changed is skipped.
  assert.deepEqual(resultEdits(r, "// top\n" + initial), [{ start: 2, end: 3, text: "keep(x, y)\n" }]);
  assert.deepEqual(resultEdits(r, initial.replace("keep(a, b)", "mine()")), []);
  // Editors that show conflicts empty in the result.
  assert.deepEqual(resultEdits(r, "one\ntwo\nthree\nfour\n"), [{ start: 1, end: 1, text: "keep(x, y)\n" }]);
});

test("a large file merges quickly", () => {
  const lines = Array.from({ length: 20000 }, (_, i) => `line ${i}\n`);
  const ours = [...lines];
  ours[100] = "changed by us\n";
  const theirs = [...lines];
  theirs[19000] = "changed by them\n";
  const t = Date.now();
  const r = smartMerge(lines.join(""), ours.join(""), theirs.join(""));
  assert.equal(r.total, 0);
  assert.ok(Date.now() - t < 1000);
  assert.match(mergedText(r), /changed by us[\s\S]*changed by them/);
});
