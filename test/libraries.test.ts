import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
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
    new Libraries({
      storage: path.join(base, "storage"),
      gradleHome: path.join(base, "gradle"),
      sdk,
      download: () => true,
      fetch: async (url) => {
        fetched.push(url);
        return url.startsWith("https://repo1.maven.org/") ? zip({ "com/demo/cards/Card.java": "package com.demo.cards;\n\npublic class Card {\n    public void flip() {}\n}\n" }) : undefined;
      },
    });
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
