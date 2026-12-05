import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseDeviceLines, readFrames } from "../src/host/adb";
import {
  LOG_FORMAT,
  commitFilesArgs,
  parseLog,
  parseNameStatus,
  route,
} from "../src/host/gitlog";
import { plan, script } from "../src/host/plan";
import { resolveRuns, type RunConfiguration } from "../src/host/runs";

test("log and commit files are read from real Git output", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cw-log-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.name", "Ana Souza");
  git("config", "user.email", "ana@example.test");
  await fs.writeFile(path.join(root, "a.kt"), "1\n");
  await fs.writeFile(path.join(root, "old name.kt"), "x\n".repeat(20));
  git("add", ".");
  git("commit", "-m", "first");
  git("tag", "v1");
  await fs.writeFile(path.join(root, "a.kt"), "2\n");
  git("mv", "old name.kt", "new name.kt");
  await fs.writeFile(path.join(root, "added.kt"), "new\n");
  git("add", ".");
  git("commit", "-m", "second: with | pipes\x1f and separators");
  const commits = parseLog(git("log", `--format=${LOG_FORMAT}`));
  assert.equal(commits.length, 2);
  assert.equal(commits[0].author, "Ana Souza");
  assert.deepEqual(commits[0].refs, ["main"]);
  assert.deepEqual(commits[1].refs, ["🏷 v1"]);
  assert.equal(commits[1].parents.length, 0);
  const files = parseNameStatus(git(...commitFilesArgs(commits[0])));
  assert.deepEqual(
    files.sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "a.kt", status: "M" },
      { path: "added.kt", status: "A" },
      { path: "new name.kt", oldPath: "old name.kt", status: "R" },
    ],
  );
  const first = parseNameStatus(git(...commitFilesArgs(commits[1])));
  assert.equal(first.length, 2);
});

test("files route to the submodule that owns them", () => {
  const subs = ["libs/core", "libs/core/deep", "app/sdk"];
  assert.deepEqual(route("/r", "src/A.kt", subs), { dir: "/r", file: "src/A.kt", gitlink: false });
  assert.deepEqual(route("/r", "libs/core", subs), { dir: "/r", file: "libs/core", gitlink: true });
  assert.deepEqual(route("/r", "libs/core/x/B.kt", subs), {
    dir: path.join("/r", "libs/core"),
    file: "x/B.kt",
    gitlink: false,
  });
  assert.deepEqual(route("/r", "libs/core/deep/C.kt", subs), {
    dir: path.join("/r", "libs/core/deep"),
    file: "C.kt",
    gitlink: false,
  });
});

test("before-launch steps of a .run file are parsed and run in order", () => {
  const xml = `<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="App" type="GradleRunConfiguration" factoryName="Gradle">
    <ExternalSystemSettings>
      <option name="externalProjectPath" value="$PROJECT_DIR$" />
      <option name="taskNames"><list><option value=":app:run" /></list></option>
    </ExternalSystemSettings>
    <method v="2">
      <option name="Gradle.BeforeRunTask" enabled="true" tasks="clean generateProto" externalProjectPath="$PROJECT_DIR$/proto" vmOptions="-Xmx1g" scriptParameters="--offline" />
      <option name="RunConfigurationTask" enabled="true" run_configuration_name="Setup" run_configuration_type="ShConfigurationType" />
      <option name="Make" enabled="true" />
      <option name="ToolBeforeRunTask" enabled="true" actionId="Tool_External Tools_lint" />
      <option name="Gradle.BeforeRunTask" enabled="false" tasks="ignored" externalProjectPath="$PROJECT_DIR$" />
    </method>
  </configuration>
</component>`;
  const exists = (f: string) => f.endsWith("gradlew");
  const [run] = resolveRuns(xml, "/p/.run/App.run.xml", "/p", { exists, env: {} });
  assert.equal(run.before?.length, 4);
  assert.equal(run.before![0].command, "./gradlew clean generateProto --offline");
  assert.equal(run.before![0].cwd, "/p/proto");
  assert.deepEqual(run.before![0].env, { GRADLE_OPTS: "-Xmx1g" });
  assert.equal(run.before![1].config, "Setup");
  assert.match(run.before![2].skipped!, /^Included/);
  assert.match(run.before![3].skipped!, /IntelliJ/);
  assert.deepEqual(run.debug, { kind: "flag", command: "./gradlew :app:run --debug-jvm", port: 5005 });

  const setup: RunConfiguration = {
    name: "Setup",
    type: "ShConfigurationType",
    file: "",
    command: "./setup.sh",
    cwd: "/p/tools",
    env: { MODE: "dev x" },
    before: [{ label: "npm install", command: "npm install", cwd: "/p/web" }],
  };
  const p = plan(run, [run, setup], { command: run.command!, cwd: run.cwd, env: {} });
  assert.deepEqual(
    p.steps.map((s) => s.command),
    ["./gradlew clean generateProto --offline", "npm install", "./setup.sh", "./gradlew :app:run"],
  );
  assert.equal(p.skipped.length, 1);
  const sh = script(p);
  assert.match(sh, /\(cd \/p\/tools && export MODE='dev x' && \.\/setup\.sh\)/);
  assert.match(sh, /Skipped/);
  // The script really runs in sh and stops at the first failure.
  const out = execFileSync(
    "/bin/sh",
    ["-c", script({ skipped: [], steps: [
      { label: "a", command: "echo one", cwd: os.tmpdir(), env: { V: "it's" } },
      { label: "b", command: "echo \"$V\" && false", cwd: os.tmpdir(), env: {} },
      { label: "c", command: "echo never", cwd: os.tmpdir(), env: {} },
    ] }) + " || true"],
    { encoding: "utf8" },
  );
  assert.match(out, /one/);
  assert.doesNotMatch(out, /never/);
});

test("a configuration that runs itself before launch is not expanded forever", () => {
  const a: RunConfiguration = { name: "A", type: "x", file: "", command: "a", cwd: "/", env: {}, before: [{ label: "B", config: "B" }] };
  const b: RunConfiguration = { name: "B", type: "x", file: "", command: "b", cwd: "/", env: {}, before: [{ label: "A", config: "A" }] };
  const p = plan(a, [a, b], { command: "a", cwd: "/", env: {} });
  assert.deepEqual(p.steps.map((s) => s.command), ["b", "a"]);
  assert.match(p.skipped[0], /itself/);
});

test("Application configurations debug through a JDWP placeholder", () => {
  const xml = `<component><configuration name="Main" type="JetRunConfigurationType">
    <option name="MAIN_CLASS_NAME" value="shop.MainKt" />
    <module name="shop.app.main" />
    <option name="VM_PARAMETERS" value="-Xmx512m" />
  </configuration></component>`;
  const [run] = resolveRuns(xml, "/p/.run/Main.run.xml", "/p", {
    modules: [{ dir: "/p/app", kind: "gradle", buildRoot: "/p", gradlePath: ":app", ideName: "shop.app", android: false }],
    exists: () => false,
    env: {},
    initScript: "/tmp/init.gradle",
  });
  assert.equal(run.debug?.kind, "jvm");
  const command = (run.debug as { command: string }).command;
  assert.match(command, /'-PcwJvmArgs=-Xmx512m \{\{JDWP\}\}'/);
  assert.doesNotMatch(run.command!, /JDWP/);
});

test("adb track-devices frames and device lines", () => {
  const payload = "emulator-5554\tdevice product:sdk model:sdk_gphone64 device:emu64 transport_id:1\nR58M\tunauthorized usb:1 transport_id:2\n";
  const frame = payload.length.toString(16).padStart(4, "0") + payload;
  const { frames, rest } = readFrames(frame + "0000" + "00");
  assert.equal(frames.length, 2);
  assert.equal(rest, "00");
  const devices = parseDeviceLines(frames[0]);
  assert.deepEqual(devices.map((d) => [d.serial, d.state, d.model, d.emulator]), [
    ["emulator-5554", "device", "sdk gphone64", true],
    ["R58M", "unauthorized", "R58M", false],
  ]);
  assert.deepEqual(parseDeviceLines(frames[1]), []);
});

test("Logcat lines, processes and Android Studio's query syntax", async () => {
  const { parseLogcatLine, parsePs, compileFilter, stackFrame } = await import("../src/host/logcat");
  const line = parseLogcatLine("12-05 14:20:05.250  1234  1250 E AndroidRuntime: FATAL EXCEPTION: main")!;
  assert.deepEqual(line, ["12-05 14:20:05.250", 1234, 1250, "E", "AndroidRuntime", "FATAL EXCEPTION: main", ""]);
  assert.equal(parseLogcatLine("--------- beginning of main"), undefined);
  assert.equal(parseLogcatLine("12-05 14:20:05.250  1  2 I okhttp.OkHttpClient:")![5], "");
  assert.equal(parseLogcatLine("12-05 14:20:05.250  1  2 I tag with spaces: hi")![4], "tag with spaces");
  const ps = parsePs("  PID NAME\n 1234 com.shop.app\n 1300 com.shop.app:sync\n    2 [kthreadd]\n");
  assert.deepEqual([...ps], [[1234, "com.shop.app"], [1300, "com.shop.app:sync"]]);
  const old = parsePs("USER     PID   PPID  VSIZE  RSS     WCHAN    PC         NAME\nu0_a12   999   1     100    10      ffff     0000 S com.old\n");
  assert.equal(old.get(999), "com.old");
  const l = (pkg: string, level: string, tag: string, msg: string) => ["", 1, 1, level, tag, msg, pkg] as any;
  const mine = compileFilter("package:mine", ["com.shop.app"]);
  assert.ok(mine(l("com.shop.app", "D", "x", "")) && mine(l("com.shop.app:sync", "D", "x", "")) && !mine(l("com.other", "D", "x", "")));
  const f = compileFilter('level:warn -tag:Choreographer "card added"', []);
  assert.ok(f(l("", "W", "Cart", "Card added to list")));
  assert.ok(!f(l("", "I", "Cart", "card added")) && !f(l("", "E", "Choreographer", "card added")));
  assert.ok(compileFilter("tag:OkHttp tag:Retrofit", [])(l("", "D", "Retrofit", "")));
  assert.ok(compileFilter("/time=\\d+ms/", [])(l("", "D", "x", "done time=42ms")));
  assert.ok(compileFilter("is:crash", [])(l("", "E", "AndroidRuntime", "FATAL EXCEPTION: main")));
  // The filter also runs inside the webview, from its source text.
  assert.ok(new Function(`const __name = (f) => f; return (${compileFilter.toString()})`)()("tag:Cart", [])(l("", "D", "Cart", "")));
  assert.deepEqual(stackFrame("\tat com.shop.cart.Cart.add(Cart.kt:42)"), { cls: "com.shop.cart.Cart", file: "Cart.kt", line: 42 });
});

test("HTTP calls are rebuilt from OkHttp's logging interceptor, by thread", async () => {
  const { HttpLogParser, toCurl } = await import("../src/host/http");
  const p = new HttpLogParser();
  const at = (tid: number, msg: string) => p.push(["12-05 10:00:00.000", 100, tid, "I", "okhttp.OkHttpClient", msg, "com.shop.app"]);
  at(1, "--> POST https://api.shop.dev/cart http/1.1");
  // A second call on another thread, interleaved.
  at(2, "--> GET https://api.shop.dev/items?page=2");
  at(1, "Content-Type: application/json; charset=utf-8");
  at(1, "Content-Length: 11");
  at(1, "");
  at(1, '{"id":"it\'s"}');
  at(1, "--> END POST (11-byte body)");
  at(2, "--> END GET");
  at(2, "<-- HTTP FAILED: java.net.UnknownHostException: Unable to resolve host");
  at(1, "<-- 201 Created https://api.shop.dev/cart (84ms)");
  at(1, "content-type: application/json");
  at(1, "");
  at(1, '{"items":[');
  at(1, "x".repeat(4000));
  at(1, "yy");
  at(1, "]}");
  const done = at(1, "<-- END HTTP (4011-byte body)")!;
  assert.equal(done.method, "POST");
  assert.equal(done.status, 201);
  assert.equal(done.message, "Created");
  assert.equal(done.ms, 84);
  assert.deepEqual(done.requestHeaders[0], ["Content-Type", "application/json; charset=utf-8"]);
  assert.equal(done.requestBody, '{"id":"it\'s"}');
  assert.equal(done.requestNote, "11-byte body");
  // A 4000-character piece continues on the next one; other pieces are separate lines.
  assert.equal(done.responseBody, '{"items":[\n' + "x".repeat(4000) + "yy\n]}");
  assert.equal(done.done, true);
  assert.equal(toCurl(done), "curl -X POST 'https://api.shop.dev/cart' -H 'Content-Type: application/json; charset=utf-8' --data-raw '{\"id\":\"it'\\''s\"}'");
  // BASIC level: one line each way.
  at(3, "--> GET https://api.shop.dev/ping");
  const basic = at(3, "<-- 204 https://api.shop.dev/ping (12ms, 0-byte body)")!;
  assert.deepEqual([basic.status, basic.message, basic.done], [204, undefined, true]);
  // Other tags are ignored.
  assert.equal(p.push(["", 100, 1, "I", "Choreographer", "--> GET x", ""]), undefined);
});
