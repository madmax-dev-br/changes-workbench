import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Navigator, declaredType, supertypes } from "../src/host/navigation";
import { parseDeclaration } from "../src/host/search";
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "changes-nav-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  const nav = new Navigator(root, path.resolve("dist"), path.resolve("assets"));
  return { root, nav };
}
test("parses Kotlin scopes and resolves parameters without enumerating workspace", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const source =
    "package demo\nclass Greeter {\n fun greet(name: String): String {\n  val message = name\n  return message\n }\n}\n";
  const parsed = await nav.parse("Greeter.kt", source);
  assert.ok(parsed.symbols.some((s) => s.name === "greet"));
  const result = await nav.resolve("Greeter.kt", source, 4, 10);
  assert.equal(result.candidates[0].name, "message");
  assert.equal(result.confidence, "local");
  assert.equal(nav.stats.filesListed, 0);
  await nav.parse("Greeter.kt", source);
  assert.ok(nav.stats.hits >= 1);
});
test("Java imports and aliased Kotlin imports navigate across files", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(root, "models"));
  await fs.writeFile(
    path.join(root, "models/User.java"),
    "package demo.models;\n/** The account owner. */\npublic class User { public String name; }",
  );
  const source =
    "package demo\nimport demo.models.User as Person\nfun show(user: Person) = user\n";
  const result = await nav.resolve("Main.kt", source, 2, 17);
  assert.equal(result.confidence, "import");
  assert.equal(result.candidates[0].name, "User");
  assert.equal(result.candidates[0].path, "models/User.java");
});
test("overloads and member accesses stay candidates instead of false certainty", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const source =
    "fun greet(x: Int) = x\nfun greet(x: String) = x\nfun main() { greet(1) }\n";
  const result = await nav.resolve("Main.kt", source, 2, 15);
  assert.equal(result.confidence, "candidate");
  assert.equal(result.candidates.length, 2);
  const member = await nav.resolve(
    "Main.kt",
    source + "fun test(other: Any) = other.greet(1)\n",
    3,
    30,
  );
  assert.notEqual(member.confidence, "local");
});
test("edited buffers invalidate parser cache and cancellation is respected", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const a = await nav.parse("Main.kt", "class First");
  const b = await nav.parse("Main.kt", "class Second");
  assert.equal(a.symbols[0].name, "First");
  assert.equal(b.symbols[0].name, "Second");
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    () => nav.resolve("Main.kt", "class Third", 0, 8, abort.signal),
    /Cancelled/,
  );
});
test("imported files are found by name and package path", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const put = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  await put(
    "src/main/kotlin/shop/model/Order.kt",
    "package shop.model\nclass Order\n",
  );
  await put("src/main/kotlin/other/Order.kt", "package other\nclass Order\n");
  await put(
    "src/main/java/shop/pay/Gateway.java",
    "package shop.pay;\npublic interface Gateway {}\n",
  );
  await put("src/main/kotlin/shop/Unused.kt", "package shop\nclass Unused\n");
  const source =
    "package shop.service\n\nimport shop.model.Order\nimport shop.pay.Gateway\nimport shop.util.*\nimport kotlin.math.max\n\nclass Service(val g: Gateway) { fun run(o: Order) = o }\n";
  assert.deepEqual(
    (
      await nav.importedFiles("src/main/kotlin/shop/service/Service.kt", source)
    ).sort(),
    [
      "src/main/java/shop/pay/Gateway.java",
      "src/main/kotlin/shop/model/Order.kt",
    ],
  );
});
test("related files cover targets, imports and packages in priority order", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const put = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  const k = "src/main/kotlin/shop/";
  await put(k + "model/Order.kt", "package shop.model\nclass Order\n");
  await put(
    k + "pricing/Calculator.kt",
    "package shop.pricing\nimport shop.tax.Tax\nclass Calculator(val tax: Tax, val p: Policy)\n",
  );
  await put(
    k + "pricing/Policy.kt",
    "package shop.pricing\ninterface Policy\n",
  );
  await put(k + "tax/Tax.kt", "package shop.tax\nclass Tax\n");
  await put(k + "service/Helper.kt", "package shop.service\nclass Helper\n");
  const source =
    "package shop.service\nimport shop.model.Order\nclass Service { fun run(o: Order) = o }\n";
  await put(k + "service/Service.kt", source);
  const related = await nav.relatedFiles(k + "service/Service.kt", source, [
    k + "pricing/Calculator.kt",
    "file:///elsewhere/Lib.kt",
  ]);
  assert.deepEqual(related, [
    k + "pricing/Calculator.kt",
    k + "model/Order.kt",
    k + "service/Helper.kt",
    k + "tax/Tax.kt",
    k + "pricing/Policy.kt",
  ]);
});
test("member calls resolve to imported or same-package extension functions and properties", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const rg = path.resolve(
    ".dev/cursor/Cursor.app/Contents/Resources/app/node_modules/@vscode/ripgrep/bin/rg",
  );
  if (existsSync(rg)) nav.ripgrep = rg;
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  await write(
    "core/src/demo/util/Money.kt",
    // The KDoc right after the package line once leaked into the package name.
    'package demo.util\n\n/** Formats an amount as money. */\nfun Double.toMoney(): String = "$" + this\n\nval String.initials: String get() = take(1)\n',
  );
  await write(
    "app/src/demo/app/Local.kt",
    "package demo.app\n\nfun Int.padded() = toString().padStart(3, '0')\n",
  );
  // A widely used extension: callers in the same folder must not crowd out its declaration.
  for (let i = 0; i < 40; i++)
    await write(
      `app/src/demo/app/Screen${i}.kt`,
      `package demo.app\n\nimport demo.util.toMoney\n\nfun screen${i}(v: Double) = v.toMoney()\n`,
    );
  const source =
    "package demo.app\n\nimport demo.util.toMoney\nimport demo.util.initials\n\nfun show(total: Double, name: String) {\n    println(total.toMoney() + name.initials + 7.padded())\n}\n";
  const line = source.split("\n")[6];
  for (const [word, target] of [
    ["toMoney", "core/src/demo/util/Money.kt:3"],
    ["initials", "core/src/demo/util/Money.kt:5"],
    ["padded", "app/src/demo/app/Local.kt:2"],
  ]) {
    const result = await nav.resolve(
      "app/src/demo/app/Show.kt",
      source,
      6,
      line.indexOf(word) + 1,
    );
    assert.equal(result.confidence, "import", word);
    assert.deepEqual(
      result.candidates.map((c) => `${c.path}:${c.line}`),
      [target],
      word,
    );
  }
});
test("reads types from signatures and supertypes from class headers", () => {
  assert.equal(declaredType("val calc = PriceCalculator()", "calc"), "PriceCalculator");
  assert.equal(declaredType("private val repo: shop.Repo?", "repo"), "Repo");
  assert.equal(declaredType("val vm by viewModels<MainViewModel>()", "vm"), "MainViewModel");
  assert.equal(declaredType("private final Map<String, Integer> counts = new HashMap<>();", "counts"), "Map");
  assert.equal(declaredType("val n = 3", "n"), undefined);
  assert.deepEqual(supertypes("class A(val x: Int) : Base<String>(x), View.OnClickListener {"), ["Base", "OnClickListener"]);
  assert.deepEqual(supertypes("public class A extends B implements C, D {"), ["B", "C", "D"]);
  assert.deepEqual(supertypes("class A(val x: Int) {"), []);
});
test("the index keeps properties and fields, not locals", () => {
  const at = (text: string) => parseDeclaration(`a.kt\u00001:1:${text}`);
  assert.equal(at("    private val repo: Repo")?.name, "repo");
  assert.equal(at("val String.initials: String get() = take(1)")?.name, "initials");
  assert.equal(at("    private static final int COUNT = 3;")?.name, "COUNT");
  assert.equal(at("        val local = 2"), undefined);
  assert.equal(at("    return value;"), undefined);
});
test("member calls resolve through the receiver's type, its supertypes, and stop at libraries", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const files: Record<string, string> = {
    "shop/Base.kt": "package shop\n\nopen class Base {\n    fun audit() = 1\n}\n",
    "shop/Repo.kt": "package shop\n\nclass Repo(val name: String) : Base() {\n    fun load() = name\n    val cache = Cache()\n}\n",
    "shop/Cache.kt": "package shop\n\nclass Cache {\n    fun clear() = Unit\n}\n",
    // Same names elsewhere must not be offered.
    "other/Other.kt": "package other\n\nclass Other {\n    fun load() = 2\n    fun clear() = 3\n    fun audit() = 4\n    fun put() = 5\n}\n",
  };
  for (const [f, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await fs.writeFile(path.join(root, f), text);
  }
  // The declaration index stands in for searching the files.
  const index: Record<string, { path: string; type: boolean }[]> = {
    Base: [{ path: "shop/Base.kt", type: true }],
    Repo: [{ path: "shop/Repo.kt", type: true }],
    Cache: [{ path: "shop/Cache.kt", type: true }],
    Other: [{ path: "other/Other.kt", type: true }],
    load: [{ path: "shop/Repo.kt", type: false }, { path: "other/Other.kt", type: false }],
    clear: [{ path: "shop/Cache.kt", type: false }, { path: "other/Other.kt", type: false }],
    audit: [{ path: "shop/Base.kt", type: false }, { path: "other/Other.kt", type: false }],
    put: [{ path: "other/Other.kt", type: false }],
  };
  nav.declarations = async (name) => index[name] ?? [];
  const source =
    "package shop\n\nimport org.json.JSONObject\n\nclass Screen(private val repo: Repo) {\n    fun show() {\n        val json = JSONObject()\n        repo.load(); repo.audit(); repo.cache.clear(); repo.name; json.put()\n    }\n}\n";
  const line = source.split("\n")[7];
  const at = (word: string, nth = 0) => {
    let i = -1;
    for (let k = 0; k <= nth; k++) i = line.indexOf(word, i + 1);
    return nav.resolve("shop/Screen.kt", source, 7, i + 1);
  };
  for (const [word, target] of [
    ["load", "shop/Repo.kt:3"],
    ["audit", "shop/Base.kt:3"],
    ["clear", "shop/Cache.kt:3"],
    ["name", "shop/Repo.kt:2"],
  ]) {
    const result = await at(word);
    assert.deepEqual(result.candidates.map((c) => `${c.path}:${c.line}`), [target], word);
    assert.equal(result.confidence, "import", word);
  }
  // A library type's member: nothing, rather than the project's unrelated `put`.
  const put = await at("put");
  assert.equal(put.candidates.length, 0);
  // Imported from a library: not the project's own declaration of the same name.
  const json = await nav.resolve("shop/Screen.kt", source, 6, source.split("\n")[6].indexOf("JSONObject") + 1);
  assert.equal(json.candidates.length, 0);
  // On a declaration's own name: itself, so the editor shows its usages.
  const self = await nav.resolve("shop/Screen.kt", source, 4, source.split("\n")[4].indexOf("repo") + 1);
  assert.equal(self.candidates[0].line, 4);
});
test("a named argument goes to the parameter, of project and library functions", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(root, "ui"), { recursive: true });
  await fs.writeFile(path.join(root, "ui/Card.kt"), "package ui\n\nfun Card(title: String, onClick: () -> Unit = {}) {}\n\nclass Badge(val label: String)\n");
  nav.declarations = async (name) => (({ Card: [{ path: "ui/Card.kt", type: false }], Badge: [{ path: "ui/Card.kt", type: true }] }) as Record<string, any[]>)[name] ?? [];
  const source =
    "package ui\n\nimport androidx.compose.material3.Text\n\nfun Screen(title: String) {\n    Card(\n        title = title,\n        onClick = { val x = 1 },\n    )\n    Badge(label = \"new\")\n    Text(text = title)\n}\n";
  const lines = source.split("\n");
  const at = (line: number, word: string) => nav.resolve("ui/Screen.kt", source, line, lines[line].indexOf(word) + 1);
  assert.deepEqual((await at(6, "title")).candidates.map((c) => `${c.path}:${c.line}:${c.column}`), ["ui/Card.kt:2:9"]);
  assert.deepEqual((await at(7, "onClick")).candidates.map((c) => `${c.path}:${c.line}`), ["ui/Card.kt:2"]);
  // Inside a lambda, `x =` is a declaration, not an argument.
  assert.equal((await at(7, "x")).candidates[0].path, "ui/Screen.kt");
  assert.deepEqual((await at(9, "label")).candidates.map((c) => `${c.path}:${c.line}`), ["ui/Card.kt:4"]);
  // The right-hand side is the local parameter.
  const rhs = await nav.resolve("ui/Screen.kt", source, 6, lines[6].lastIndexOf("title") + 1);
  assert.equal(rhs.candidates[0].line, 4);
  const lib = await at(10, "text");
  assert.deepEqual(lib.library, { name: "Text", packages: ["androidx.compose.material3"], parameter: "text" });
});
test("enum entries, nested types and names qualified with their package navigate", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const files: Record<string, string> = {
    "app/Tab.kt": "package shop.app\n\nenum class Tab { HOME, CART }\n",
    "app/Phase.kt": "package shop.app\n\nsealed interface Phase {\n    data object Idle : Phase\n    data class Paying(val total: Int) : Phase\n}\n",
    "core/Mode.kt": "package shop.core\n\nenum class Mode {\n    FAST,\n    SAFE,\n}\n",
  };
  for (const [f, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await fs.writeFile(path.join(root, f), text);
  }
  const index: Record<string, { path: string; type: boolean }[]> = {
    Tab: [{ path: "app/Tab.kt", type: true }],
    Phase: [{ path: "app/Phase.kt", type: true }],
    Mode: [{ path: "core/Mode.kt", type: true }],
  };
  nav.declarations = async (name) => index[name] ?? [];
  const source = [
    "package shop.app",
    "",
    "import android.os.Build",
    "import com.ads.AdRequest",
    "",
    "fun screen(tab: Tab) {",
    "    if (tab == Tab.CART) println(Phase.Idle)",
    "    val m = shop.core.Mode.SAFE",
    "    val sdk = Build.VERSION.SDK_INT",
    "    val req = AdRequest.Builder()",
    "    try {} catch (e: kotlinx.coroutines.CancellationException) {}",
    "    val p = android.Manifest.permission.CAMERA",
    "}",
  ].join("\n");
  const lines = source.split("\n");
  const at = (line: number, word: string) => nav.resolve("app/Screen.kt", source, line, lines[line].indexOf(word) + 1);
  const where = async (line: number, word: string) => (await at(line, word)).candidates.map((c) => `${c.path}:${c.line}`);
  assert.deepEqual(await where(6, "CART"), ["app/Tab.kt:2"]);
  assert.deepEqual(await where(6, "Idle"), ["app/Phase.kt:3"]);
  assert.deepEqual(await where(7, "Mode"), ["core/Mode.kt:2"]);
  assert.deepEqual(await where(7, "SAFE"), ["core/Mode.kt:4"]);
  // Library types reached through the types they are nested in.
  assert.deepEqual((await at(8, "SDK_INT")).library?.owner, { name: "VERSION", packages: ["android.os.Build"] });
  assert.deepEqual((await at(9, "Builder")).library?.owner, { name: "AdRequest", packages: ["com.ads"] });
  assert.deepEqual((await at(10, "CancellationException")).library, { name: "CancellationException", packages: ["kotlinx.coroutines"] });
  assert.deepEqual((await at(11, "CAMERA")).library?.owner, { name: "permission", packages: ["android.Manifest"] });
  // An enum entry's own name is its declaration.
  const tab = files["app/Tab.kt"];
  const self = await nav.resolve("app/Tab.kt", tab, 2, tab.split("\n")[2].indexOf("CART") + 1);
  assert.equal(self.confidence, "local");
});
test("a cancelled ⌘-hover leaves its work to the click at the same place", async (t) => {
  const { root, nav } = await setup();
  t.after(async () => {
    nav.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(root, "models"));
  await fs.writeFile(path.join(root, "models/User.kt"), "package demo.models\nclass User(val name: String)\n");
  const source = "package demo\nimport demo.models.User\nfun show(user: User) = user\n";
  // The underline asks, the mouse moves on (cancelled), then the click and the hover ask together.
  const hover = new AbortController();
  const first = nav.resolve("Main.kt", source, 2, 16, hover.signal);
  const click = nav.resolve("Main.kt", source, 2, 16);
  const tooltip = nav.resolve("Main.kt", source, 2, 16, new AbortController().signal);
  hover.abort();
  await assert.rejects(first, /Cancelled/);
  const [a, b] = await Promise.all([click, tooltip]);
  assert.equal(a.candidates[0].path, "models/User.kt");
  assert.equal(b, a);
  // Each file was parsed once.
  assert.equal(nav.stats.parses, 2);
});
