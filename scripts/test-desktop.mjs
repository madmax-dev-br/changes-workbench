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
await fs.writeFile(path.join(fixture, "src/Checkout.kt"), "import shop.PriceCalculator\n\nfun checkout() {\n    val calc = PriceCalculator()\n    println(calc.total(2.0))\n}\n");
await fs.writeFile(path.join(fixture, "libs/core/Core.kt"), "object Core { val x = 1 }\n");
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
