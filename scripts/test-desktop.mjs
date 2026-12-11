// Integration test in a real VS Code: builds the extension, creates a repository with a
// submodule and a .run configuration, and runs test/desktop.ts inside the editor.
import { runTests, downloadAndUnzipVSCode } from "@vscode/test-electron";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = process.cwd();
const base = await fs.mkdtemp(path.join(os.tmpdir(), "cw-desktop-"));
const fixture = path.join(base, "project");
const sub = path.join(base, "core-origin");
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "protocol.file.allow=always", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Ana Souza",
      GIT_AUTHOR_EMAIL: "ana@example.test",
      GIT_COMMITTER_NAME: "Ana Souza",
      GIT_COMMITTER_EMAIL: "ana@example.test",
    },
  });
await fs.mkdir(sub, { recursive: true });
git(sub, "init", "-b", "main");
await fs.writeFile(path.join(sub, "Core.kt"), "object Core\n");
git(sub, "add", ".");
git(sub, "commit", "-m", "core");
await fs.mkdir(path.join(fixture, "src"), { recursive: true });
await fs.mkdir(path.join(fixture, ".run"), { recursive: true });
git(fixture, "init", "-b", "main");
await fs.writeFile(path.join(fixture, "README.md"), "# Demo\n");
await fs.writeFile(path.join(fixture, ".gitignore"), "out.txt\n");
git(fixture, "submodule", "add", sub, "libs/core");
git(fixture, "add", ".");
git(fixture, "commit", "-m", "init");
await fs.writeFile(path.join(fixture, "src/App.kt"), "fun main() = println(1)\n");
git(fixture, "add", ".");
git(fixture, "commit", "-m", "add app", "-m", "Body line");
await fs.writeFile(path.join(fixture, "src/App.kt"), "fun main() = println(2)\n");
await fs.mkdir(path.join(fixture, "src/shop"), { recursive: true });
await fs.writeFile(path.join(fixture, "src/shop/PriceCalculator.kt"), "package shop\n\n/** Adds tax. */\nclass PriceCalculator {\n    fun total(value: Double): Double = value * 1.1\n}\n");
await fs.writeFile(path.join(fixture, "src/Checkout.kt"), "import shop.PriceCalculator\n\nfun checkout() {\n    val calc = PriceCalculator()\n    println(calc.total(2.0))\n}\n// PriceCalculator in a comment is not a usage.\n");
await fs.writeFile(path.join(fixture, "libs/core/Core.kt"), "object Core { val x = 1 }\n");
// A fake adb with one phone: its device list, logcat and processes.
const device = "R58M123\tdevice product:x model:Galaxy_S10 device:x transport_id:1\n";
const fakeAdb = path.join(base, "adb");
await fs.writeFile(
  fakeAdb,
  `#!/bin/sh
case "$*" in
  "track-devices -l") printf '%04x' ${Buffer.byteLength(device)}; printf '${device.replace(/\t/g, "\\t").replace(/\n/g, "\\n")}'; sleep 600 ;;
  *"shell ps"*) printf '  PID NAME\\n 4321 com.shop.app\\n 1000 system_server\\n' ;;
  *" logcat -c"*) ;;
  *" logcat "*) printf '12-05 10:00:00.000  1000  1000 I ActivityManager: Start proc com.shop.app\\n12-05 10:00:01.000  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main\\n12-05 10:00:01.001  4321  4321 E AndroidRuntime: \\tat com.shop.Checkout.pay(Checkout.kt:5)\\n'
    printf '12-05 10:00:02.000  4321  4400 I okhttp.OkHttpClient: --> GET https://api.shop.dev/items\\n12-05 10:00:02.001  4321  4400 I okhttp.OkHttpClient: --> END GET\\n12-05 10:00:02.090  4321  4400 I okhttp.OkHttpClient: <-- 200 OK https://api.shop.dev/items (90ms)\\n12-05 10:00:02.091  4321  4400 I okhttp.OkHttpClient: content-type: application/json\\n12-05 10:00:02.092  4321  4400 I okhttp.OkHttpClient: \\n12-05 10:00:02.093  4321  4400 I okhttp.OkHttpClient: {\"items\":[1,2]}\\n12-05 10:00:02.094  4321  4400 I okhttp.OkHttpClient: <-- END HTTP (15-byte body)\\n'; sleep 600 ;;
esac
`,
  { mode: 0o755 },
);
// A library in a Gradle cache of its own, with its sources jar.
const gradle = path.join(base, "gradle");
const lib = path.join(base, "lib");
const version = path.join(gradle, "caches/modules-2/files-2.1/com.demo/widgets/1.0");
await fs.mkdir(path.join(lib, "classes/com/demo/ui"), { recursive: true });
await fs.mkdir(path.join(lib, "sources/com/demo/ui"), { recursive: true });
await fs.writeFile(path.join(lib, "classes/com/demo/ui/Button.class"), "");
await fs.writeFile(path.join(lib, "sources/com/demo/ui/Button.kt"), "package com.demo.ui\n\n/** Presses. */\nclass Button {\n    fun press() = true\n}\n");
await fs.mkdir(path.join(version, "h1"), { recursive: true });
await fs.mkdir(path.join(version, "h2"), { recursive: true });
execFileSync("zip", ["-qr", path.join(version, "h1/widgets-1.0.jar"), "."], { cwd: path.join(lib, "classes") });
execFileSync("zip", ["-qr", path.join(version, "h2/widgets-1.0-sources.jar"), "."], { cwd: path.join(lib, "sources") });
await fs.writeFile(path.join(fixture, "src/Screen.kt"), "import com.demo.ui.Button\n\nfun screen(b: Button) = b.press()\n");
await fs.writeFile(path.join(fixture, "notes.txt"), "untracked\n");
const sh = (name, script, before = "") => `<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="${name}" type="ShConfigurationType">
    <option name="SCRIPT_TEXT" value="${script}" />
    <option name="EXECUTE_SCRIPT_FILE" value="false" />
    <option name="SCRIPT_WORKING_DIRECTORY" value="$PROJECT_DIR$" />
    <method v="2">${before}</method>
  </configuration>
</component>`;
await fs.writeFile(path.join(fixture, ".run/Prepare.run.xml"), sh("Prepare", "echo prepare &gt; out.txt"));
await fs.writeFile(
  path.join(fixture, ".run/Hello.run.xml"),
  sh("Hello", "echo main &gt;&gt; out.txt", '<option name="RunConfigurationTask" enabled="true" run_configuration_name="Prepare" run_configuration_type="ShConfigurationType" />'),
);

// A Maven configuration whose tests fork two JVMs, one after the other, as Surefire does in a
// project with two modules: each waits for the debugger on the same port.
const forks = path.join(fixture, "forks");
await fs.mkdir(forks, { recursive: true });
await fs.writeFile(path.join(forks, "Fork.java"), 'public class Fork { public static void main(String[] a) throws Exception { java.nio.file.Files.writeString(java.nio.file.Path.of("ran.txt"), a[0] + "\\n", java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND); } }\n');
await fs.writeFile(
  path.join(forks, "mvnw"),
  `#!/bin/sh
case "$*" in *help:all-profiles*) echo "  Profile Id: fast (Active: true , Source: pom)"; echo "  Profile Id: corp-release (Active: false , Source: pom)"; exit 0 ;; esac
echo "$@" > args.txt
for arg in "$@"; do case "$arg" in -Dmaven.surefire.debug=*) agent="\${arg#-Dmaven.surefire.debug=}" ;; esac; done
java $agent Fork.java core && java $agent Fork.java app
`,
  { mode: 0o755 },
);
await fs.writeFile(
  path.join(forks, "pom.xml"),
  "<project><profiles><profile><id>fast</id><activation><activeByDefault>true</activeByDefault></activation></profile><profile><id>ci</id></profile></profiles></project>\n",
);
await fs.writeFile(
  path.join(fixture, ".run/Maven tests.run.xml"),
  `<component name="ProjectRunConfigurationManager">
  <configuration name="Maven tests" type="MavenRunConfiguration" factoryName="Maven">
    <MavenSettings><option name="myRunnerParameters"><MavenRunnerParameters>
      <option name="goals"><list><option value="test" /></list></option>
      <option name="workingDirPath" value="$PROJECT_DIR$/forks" />
    </MavenRunnerParameters></option></MavenSettings>
  </configuration>
</component>`,
);

execFileSync("node", ["scripts/build.mjs"], { stdio: "inherit" });
await build({
  entryPoints: ["test/desktop.ts"],
  outfile: ".dev/desktop-test.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["vscode"],
});
const executable = process.env.VSCODE_EXECUTABLE_PATH ?? (await downloadAndUnzipVSCode({ cachePath: path.resolve(".dev/vscode") }));
await runTests({
  vscodeExecutablePath: executable,
  extensionDevelopmentPath: root,
  extensionTestsPath: path.resolve(".dev/desktop-test.cjs"),
  extensionTestsEnv: { GRADLE_USER_HOME: gradle, CW_FAKE_ADB: fakeAdb },
  launchArgs: [
    fixture,
    "--disable-extensions",
    "--disable-gpu",
    "--skip-welcome",
    "--skip-release-notes",
    "--disable-workspace-trust",
    "--user-data-dir",
    path.join(base, "profile"),
  ],
});
console.log(await fs.readFile(path.join(base, "desktop-results.txt"), "utf8"));
await fs.rm(base, { recursive: true, force: true });
