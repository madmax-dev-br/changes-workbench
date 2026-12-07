import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Libraries, declarationSnippet, queryFromSource } from "../src/host/libraries";
import { Zip } from "../src/host/zip";

/** A deflated zip with the given files. */
function zip(files: Record<string, string | Buffer>) {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const packed = zlib.deflateRawSync(data);
    const n = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(packed.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(n.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, n, packed);
    central.push(head, n);
    offset += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

test("reads entries of a zip without unpacking it", async () => {
  const z = await Zip.fromBuffer(zip({ "a/B.kt": "class B", "c.txt": "x".repeat(5000) }));
  assert.deepEqual([...z.entries.keys()], ["a/B.kt", "c.txt"]);
  assert.equal(await z.text("a/B.kt"), "class B");
  assert.equal((await z.text("c.txt")).length, 5000);
});

test("finds library declarations in Gradle's jars, downloads sources once, and reads the SDK", async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "cw-libs-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const cache = path.join(base, "gradle/caches/modules-2/files-2.1");
  const put = async (file: string, data: Buffer | string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  };
  // A jar whose sources jar is in Gradle's cache.
  await put(path.join(cache, "com.demo/widgets/1.0/h1/widgets-1.0.jar"), zip({ "com/demo/ui/Button.class": "", "com/demo/ui/ButtonsKt.class": "" }));
  await put(
    path.join(cache, "com.demo/widgets/1.0/h2/widgets-1.0-sources.jar"),
    zip({
      "commonMain/com/demo/ui/Button.kt": "package com.demo.ui\n\nopen class Base {\n    fun reset() {}\n}\n\n/** A button. */\nclass Button : Base() {\n    fun press(times: Int = 1): Boolean = true\n}\n",
      // Generated files need not sit in their package's folder.
      "commonMain/generated/Buttons.kt":
        "package com.demo.ui\n\nprivate fun helper() = 0\n\npublic fun Array<Int>.total(): Int = sum()\n\npublic fun Iterable<Int>.total(): Int = sum()\n",
    }),
  );
  // An aar with no sources: they are downloaded.
  await put(path.join(cache, "com.demo/cards/2.0/h3/cards-release.aar"), zip({ "classes.jar": zip({ "com/demo/cards/Card.class": "" }) }));
  // An older version is ignored.
  await put(path.join(cache, "com.demo/cards/1.0/h4/cards-release.aar"), zip({ "classes.jar": zip({ "com/demo/cards/Card.class": "" }) }));
  const fetched: string[] = [];
  const sdk = path.join(base, "sdk");
  await put(path.join(sdk, "platforms/android-36/android.jar"), "");
  const make = () =>
    remember(new Libraries({
      storage: path.join(base, "storage"),
      gradleHome: path.join(base, "gradle"),
      sdk,
      download: () => true,
      fetch: async (url) => {
        fetched.push(url);
        return url.startsWith("https://repo1.maven.org/") ? zip({ "com/demo/cards/Card.java": "package com.demo.cards;\n\npublic class Card {\n    public void flip() {}\n}\n" }) : undefined;
      },
    }));
  const remember = (l: Libraries) => (made.push(l), l);
  const made: Libraries[] = [];
  t.after(() => Promise.all(made.map((l) => l.close())));
  const libs = make();
  const at = (a: any) => (a?.kind === "zip" ? `${a.label}:${a.entry}:${a.line}` : a?.kind === "file" ? `${path.basename(a.file)}:${a.line}` : a?.kind);
  assert.equal(at(await libs.find({ name: "Button", packages: ["com.demo.ui"] })), "widgets-1.0:commonMain/com/demo/ui/Button.kt:7");
  assert.equal(at(await libs.find({ name: "press", packages: ["com.demo.ui"], owner: { name: "Button", packages: ["com.demo.ui"] } })), "widgets-1.0:commonMain/com/demo/ui/Button.kt:8");
  // Inherited from a supertype in the same package.
  assert.equal(at(await libs.find({ name: "reset", packages: [], owner: { name: "Button", packages: ["com.demo.ui"] } })), "widgets-1.0:commonMain/com/demo/ui/Button.kt:3");
  // An extension on the receiver's type wins over one on another type.
  assert.equal(at(await libs.find({ name: "total", packages: ["com.demo.ui"], owner: { name: "Iterable", packages: ["kotlin.collections"] } })), "widgets-1.0:commonMain/generated/Buttons.kt:6");
  assert.equal(at(await libs.find({ name: "total", packages: ["com.demo.ui"] })), "widgets-1.0:commonMain/generated/Buttons.kt:4");
  assert.equal(await libs.find({ name: "missing", packages: ["com.demo.ui"] }), undefined);
  // A named argument: the parameter in the declaration.
  const param: any = await libs.find({ name: "press", packages: [], owner: { name: "Button", packages: ["com.demo.ui"] }, parameter: "times" });
  assert.deepEqual([param.line, param.column], [8, 14]);
  // Downloaded from the second repository, the newest version only.
  assert.equal(at(await libs.find({ name: "flip", packages: [], owner: { name: "Card", packages: ["com.demo.cards"] } })), "cards-2.0:com/demo/cards/Card.java:3");
  assert.deepEqual(fetched, [
    "https://dl.google.com/dl/android/maven2/com/demo/cards/2.0/cards-2.0-sources.jar",
    "https://repo1.maven.org/maven2/com/demo/cards/2.0/cards-2.0-sources.jar",
  ]);
  // Without SDK sources, Android classes ask for them; once installed, they open.
  assert.deepEqual(await libs.find({ name: "onCreate", packages: [], owner: { name: "Activity", packages: ["android.app"] } }), {
    kind: "missing-sdk",
    packageName: "sources;android-36",
  });
  await put(path.join(sdk, "sources/android-36/android/app/Activity.java"), "package android.app;\n\npublic class Activity {\n    protected void onCreate(Bundle savedInstanceState) {\n    }\n}\n");
  assert.equal(at(await libs.find({ name: "onCreate", packages: [], owner: { name: "Activity", packages: ["android.app"] } })), "Activity.java:3");
  // A second session reads the package index from disk and the downloaded sources from storage.
  fetched.length = 0;
  assert.equal(at(await make().find({ name: "Card", packages: ["com.demo.cards"] })), "cards-2.0:com/demo/cards/Card.java:2");
  assert.deepEqual(fetched, []);
});

test("library sources resolve their own imports, and hovers show the declaration with its docs", () => {
  const source = "package com.demo.ui\n\nimport com.demo.cards.Card\nimport com.demo.base.*\n\nclass Button\n";
  assert.deepEqual(queryFromSource(source, "Card", false), { name: "Card", packages: ["com.demo.cards"] });
  assert.deepEqual(queryFromSource(source, "Thing", false).packages.slice(0, 3), ["com.demo.ui", "com.demo.base", "kotlin"]);
  const text = "class A {\n    /**\n     * Presses it.\n     * {@link Button} first.\n     */\n    @Deprecated\n    fun press(\n        times: Int,\n    ): Boolean {\n        return true\n    }\n}\n";
  const { signature, doc } = declarationSnippet(text, 6);
  assert.equal(signature, "fun press(\n    times: Int,\n): Boolean");
  assert.equal(doc, "Presses it.\n`Button` first.");
});

test("nested types, constants, crowded packages, and classes without sources", async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "cw-libs-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const cache = path.join(base, "gradle/caches/modules-2/files-2.1");
  const put = async (file: string, data: Buffer | string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  };
  const sdk = path.join(base, "sdk");
  await put(
    path.join(sdk, "sources/android-36/android/os/Build.java"),
    "package android.os;\n\npublic class Build {\n    public static class VERSION {\n        public static final int SDK_INT = 36;\n    }\n}\n",
  );
  await put(path.join(sdk, "sources/android-36/android/Manifest.java"), "package android;\n\npublic final class Manifest {\n    public static final class permission {\n        public static final String CAMERA = \"android.permission.CAMERA\";\n    }\n}\n");
  // Many artifacts share androidx.lifecycle; only one holds ViewModel.
  for (let i = 0; i < 9; i++)
    await put(path.join(cache, `androidx.lifecycle/lifecycle-a${i}/1.0/h/lifecycle-a${i}-1.0.jar`), zip({ [`androidx/lifecycle/Other${i}.class`]: "" }));
  await put(path.join(cache, "androidx.lifecycle/lifecycle-viewmodel-android/2.9.0/h/lifecycle-viewmodel-android-2.9.0.aar"), zip({ "classes.jar": zip({ "androidx/lifecycle/ViewModel.class": "" }) }));
  const fetched: string[] = [];
  const libs = new Libraries({
    storage: path.join(base, "storage"),
    gradleHome: path.join(base, "gradle"),
    sdk,
    download: () => true,
    fetch: async (url) => {
      fetched.push(url);
      return url.includes("lifecycle-viewmodel-android") && url.startsWith("https://dl.google.com/")
        ? zip({ "androidx/lifecycle/ViewModel.android.kt": "package androidx.lifecycle\n\npublic actual abstract class ViewModel {\n    public actual open fun onCleared() {}\n}\n" })
        : undefined;
    },
  });
  t.after(() => libs.close());
  const at = (a: any) => (a?.kind === "zip" ? `${a.label}:${a.entry}:${a.line}` : a?.kind === "file" ? `${path.basename(a.file)}:${a.line}` : a?.kind);
  assert.equal(at(await libs.find({ name: "SDK_INT", packages: [], owner: { name: "VERSION", packages: ["android.os.Build"] } })), "Build.java:4");
  assert.equal(at(await libs.find({ name: "CAMERA", packages: [], owner: { name: "permission", packages: ["android.Manifest"] } })), "Manifest.java:4");
  assert.equal(at(await libs.find({ name: "VERSION", packages: ["kotlin"], owner: { name: "Build", packages: ["android.os"] } })), "Build.java:3");
  assert.equal(at(await libs.find({ name: "ViewModel", packages: ["androidx.lifecycle"] })), "lifecycle-viewmodel-android-2.9.0:androidx/lifecycle/ViewModel.android.kt:2");
  // Only the artifact holding the class was asked for its sources.
  assert.ok(fetched.every((u) => u.includes("lifecycle-viewmodel-android")), fetched.join("\n"));
  // A library that publishes no sources: its class as javap shows it, nested classes included.
  const home = process.env.JAVA_HOME;
  const javac = home && path.join(home, "bin", "javac");
  if (!javac || !existsSync(javac)) return t.diagnostic("no JDK: decompiled classes not checked");
  const src = path.join(base, "src/com/ads/AdRequest.java");
  await put(src, "package com.ads;\npublic class AdRequest {\n  public static final int MAX = 3;\n  public void load(String unit) {}\n  public static class Builder {\n    public AdRequest build() { return new AdRequest(); }\n  }\n}\n");
  execFileSync(javac, ["-d", path.join(base, "classes"), src]);
  const entries: Record<string, Buffer> = {};
  for (const f of await fs.readdir(path.join(base, "classes/com/ads"))) entries[`com/ads/${f}`] = await fs.readFile(path.join(base, "classes/com/ads", f));
  await put(path.join(cache, "com.ads/ads-lite/24.0.0/h/ads-lite-24.0.0.aar"), zip({ "classes.jar": zip(entries) }));
  const closed = new Libraries({ storage: path.join(base, "storage2"), gradleHome: path.join(base, "gradle"), jdk: home, download: () => false });
  t.after(() => closed.close());
  const cls: any = await closed.find({ name: "AdRequest", packages: ["com.ads"] });
  assert.equal(cls?.kind, "file");
  const text = await fs.readFile(cls.file, "utf8");
  assert.match(text, /decompiled from com\.ads:ads-lite:24\.0\.0/);
  assert.match(text.split("\n")[cls.line], /class AdRequest/);
  const load: any = await closed.find({ name: "load", packages: [], owner: { name: "AdRequest", packages: ["com.ads"] } });
  assert.match(text.split("\n")[load.line], /void load\(java\.lang\.String\)/);
  const max: any = await closed.find({ name: "MAX", packages: [], owner: { name: "AdRequest", packages: ["com.ads"] } });
  assert.match(text.split("\n")[max.line], /int MAX/);
  const builder: any = await closed.find({ name: "Builder", packages: [], owner: { name: "AdRequest", packages: ["com.ads"] } });
  assert.match(text.split("\n")[builder.line], /class Builder/);
});
