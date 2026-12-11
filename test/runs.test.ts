import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildCommand,
  defaultVariant,
  loadRuns,
  mavenProfileList,
  parseMavenProfiles,
  findMavenProfiles,
  parseAllProfiles,
  mergeProfiles,
  mavenSync,
  withProfiles,
  parseBuildOnly,
  parseVariants,
  resolveRun,
  resolveRuns,
  withVariant,
  installWithVariant,
  gradleSync,
  type BuildModule,
  mavenDebug,
} from "../src/host/runs";
import { revertChange } from "../src/shared";

const root = path.resolve("/work/shop");
const none = () => false;
const wrapper = (name: string) => (file: string) =>
  file === path.join(root, name);

test("resolves a Gradle configuration to the project wrapper with tasks, parameters and env", () => {
  const run = resolveRun(
    `<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Test &amp; lint" type="GradleRunConfiguration" factoryName="Gradle">
    <ExternalSystemSettings>
      <option name="env"><map><entry key="CI" value="true" /></map></option>
      <option name="executionName" />
      <option name="externalProjectPath" value="$PROJECT_DIR$" />
      <option name="scriptParameters" value="--info" />
      <option name="taskNames"><list><option value=":app:test" /><option value="lint" /></list></option>
    </ExternalSystemSettings>
    <method v="2" />
  </configuration>
</component>`,
    "Test.run.xml",
    root,
    {
      exists: wrapper(process.platform === "win32" ? "gradlew.bat" : "gradlew"),
    },
  )!;
  assert.equal(run.name, "Test & lint");
  assert.equal(run.cwd, root);
  assert.equal(
    run.command,
    `${process.platform === "win32" ? ".\\gradlew.bat" : "./gradlew"} :app:test lint --info`,
  );
  assert.deepEqual(run.env, { CI: "true" });
});

test("falls back to the tool on PATH and reads Maven goals and profiles", () => {
  const run = resolveRun(
    `<component name="ProjectRunConfigurationManager">
  <configuration name="package" type="MavenRunConfiguration" factoryName="Maven">
    <MavenSettings><option name="myRunnerParameters"><MavenRunnerParameters>
      <option name="cmdOptions" value="-DskipTests" />
      <option name="goals"><list><option value="clean" /><option value="package" /></list></option>
      <option name="profilesMap"><map><entry key="prod" value="true" /><entry key="dev" value="false" /></map></option>
      <option name="workingDirPath" value="$PROJECT_DIR$/server" />
    </MavenRunnerParameters></option></MavenSettings>
  </configuration>
</component>`,
    "package.run.xml",
    root,
    { exists: none },
  )!;
  assert.equal(run.cwd, path.join(root, "server"));
  assert.equal(run.command, "mvn clean package -DskipTests");
  assert.deepEqual(run.maven, { profiles: { prod: true, dev: false } });
  // Its own profiles win over the project's choice; naming one keeps the default ones on.
  assert.equal(withProfiles(run, {}).command, "mvn clean package -DskipTests -P 'prod,!dev'");
  assert.equal(withProfiles(run, { dev: true, local: true, prod: false }).command, "mvn clean package -DskipTests -P '!dev,local,prod'");
  assert.deepEqual(mavenProfileList({}, { ci: true }, ["base"]), ["ci", "base"]);
  assert.deepEqual(mavenProfileList({}, {}, ["base"]), []);
  assert.deepEqual(mavenProfileList({}, { base: false }, ["base"]), ["!base"]);
  assert.deepEqual(run.env, {});
});

test("reads the profiles of the poms and settings.xml", () => {
  const pom = `<project><!-- <profile><id>old</id></profile> -->
  <profiles>
    <profile><id>dev</id><activation><activeByDefault>true</activeByDefault></activation>
      <repositories><repository><id>snapshots</id></repository></repositories></profile>
    <profile><build><plugins/></build><id>prod</id></profile>
  </profiles></project>`;
  assert.deepEqual(parseMavenProfiles(pom, "pom.xml"), [
    { id: "dev", byDefault: true, source: "pom.xml" },
    { id: "prod", byDefault: false, source: "pom.xml" },
  ]);
  const settings = "<settings><profiles><profile><id>nexus</id></profile></profiles><activeProfiles><activeProfile>nexus</activeProfile></activeProfiles></settings>";
  assert.deepEqual(parseMavenProfiles(settings, "settings.xml"), [{ id: "nexus", byDefault: true, source: "settings.xml" }]);
});

test("runs shell scripts, inline shell text, npm scripts and compounds", () => {
  const script = resolveRun(
    `<configuration name="deploy" type="ShConfigurationType">
      <option name="SCRIPT_TEXT" value="" />
      <option name="SCRIPT_PATH" value="$PROJECT_DIR$/scripts/deploy.sh" />
      <option name="SCRIPT_OPTIONS" value="--dry-run" />
      <option name="SCRIPT_WORKING_DIRECTORY" value="$PROJECT_DIR$/scripts" />
      <option name="INTERPRETER_PATH" value="/bin/zsh" />
      <option name="EXECUTE_SCRIPT_FILE" value="true" />
      <envs><env name="STAGE" value="beta" /></envs>
    </configuration>`,
    "deploy.run.xml",
    root,
  )!;
  assert.equal(
    script.command,
    `/bin/zsh ${path.join(root, "scripts/deploy.sh")} --dry-run`,
  );
  assert.equal(script.cwd, path.join(root, "scripts"));
  assert.deepEqual(script.env, { STAGE: "beta" });
  const inline = resolveRun(
    `<configuration name="hello" type="ShConfigurationType">
      <option name="SCRIPT_TEXT" value="echo &quot;hi&quot; &amp;&amp; ls" />
      <option name="EXECUTE_SCRIPT_FILE" value="false" />
    </configuration>`,
    "hello.run.xml",
    root,
  )!;
  assert.equal(inline.command, 'echo "hi" && ls');
  const npm = resolveRun(
    `<configuration name="web dev" type="js.build_tools.npm">
      <package-json value="$PROJECT_DIR$/web/package.json" />
      <command value="run" />
      <scripts><script value="dev" /></scripts>
      <node-interpreter value="project" />
    </configuration>`,
    "web.run.xml",
    root,
  )!;
  assert.equal(npm.command, "npm run dev");
  assert.equal(npm.cwd, path.join(root, "web"));
  const compound = resolveRun(
    `<configuration name="All" type="CompoundRunConfigurationType">
      <toRun name="web dev" type="js.build_tools.npm" />
      <toRun name="deploy" type="ShConfigurationType" />
    </configuration>`,
    "All.run.xml",
    root,
  )!;
  assert.deepEqual(compound.compound, ["web dev", "deploy"]);
  assert.equal(compound.reason, undefined);
});

const gradleModule = (dir: string, extra: Partial<BuildModule> = {}) =>
  ({
    dir: path.join(root, dir),
    kind: "gradle",
    buildRoot: root,
    gradlePath: dir ? `:${dir.split("/").join(":")}` : ":",
    ideName: ["shop", ...dir.split("/").filter(Boolean)].join("."),
    android: false,
    ...extra,
  }) satisfies BuildModule;

test("runs Java Application configurations on the module's Gradle runtime classpath", () => {
  const run = resolveRun(
    `<configuration name="Server" type="Application" factoryName="Application">
      <option name="MAIN_CLASS_NAME" value="dev.shop.Server" />
      <module name="shop.server.main" />
      <option name="PROGRAM_PARAMETERS" value="--port 8080 --name &quot;my shop&quot;" />
      <option name="VM_PARAMETERS" value="-Xmx256m" />
      <envs><env name="MODE" value="dev" /></envs>
    </configuration>`,
    "Server.run.xml",
    root,
    {
      exists: wrapper("gradlew"),
      modules: [gradleModule(""), gradleModule("server")],
      initScript: "/store/run.gradle",
    },
  )!;
  assert.equal(run.reason, undefined);
  assert.equal(run.cwd, root);
  assert.deepEqual(run.env, { MODE: "dev" });
  assert.equal(
    run.command,
    `./gradlew --init-script /store/run.gradle --no-configuration-cache :server:changesWorkbenchRun -PcwProject=:server -PcwMain=dev.shop.Server -PcwDir=${path.join(root, "server")} '-PcwArgs=--port 8080 --name "my shop"' -PcwJvmArgs=-Xmx256m`,
  );
  // Build compiles the module without running it.
  assert.equal(run.build, "./gradlew :server:classes");
});

test("finds a Kotlin main class's module from its source file, or uses Maven exec", () => {
  const kotlin = resolveRun(
    `<configuration name="Cli" type="JetRunConfigurationType">
      <option name="MAIN_CLASS_NAME" value="dev.shop.cli.MainKt" />
      <option name="WORKING_DIRECTORY" value="$PROJECT_DIR$" />
    </configuration>`,
    "Cli.run.xml",
    root,
    {
      exists: (f) =>
        f === path.join(root, "tools/cli/src/main/kotlin/dev/shop/cli/Main.kt"),
      modules: [
        gradleModule(""),
        gradleModule("server"),
        gradleModule("tools/cli"),
      ],
    },
  )!;
  assert.match(
    kotlin.command!,
    /^gradle .* :tools:cli:changesWorkbenchRun .*-PcwMain=dev\.shop\.cli\.MainKt/,
  );
  assert.match(kotlin.command!, new RegExp(`-PcwDir=${root}( |$)`));
  const maven = resolveRun(
    `<configuration name="Api" type="Application">
      <option name="MAIN_CLASS_NAME" value="dev.api.App" />
      <module name="api" />
      <option name="PROGRAM_PARAMETERS" value="serve" />
      <option name="VM_PARAMETERS" value="-Xmx1g" />
    </configuration>`,
    "Api.run.xml",
    root,
    {
      exists: none,
      modules: [{ ...gradleModule("api"), kind: "maven", ideName: "api", buildRoot: path.join(root, "api") }],
    },
  )!;
  assert.equal(maven.cwd, path.join(root, "api"));
  assert.equal(
    maven.command,
    "mvn compile exec:java -Dexec.mainClass=dev.api.App -Dexec.args=serve",
  );
  assert.deepEqual(maven.env, { MAVEN_OPTS: "-Xmx1g" });
  assert.equal(maven.build, "mvn compile");
  const missing = resolveRun(
    `<configuration name="Lost" type="Application"><option name="MAIN_CLASS_NAME" value="a.B" /></configuration>`,
    "Lost.run.xml",
    root,
    { exists: none, modules: [gradleModule(""), gradleModule("x")] },
  )!;
  assert.match(missing.reason!, /a\.B/);
});

test("keeps IDE-only configurations visible with a reason instead of a command", () => {
  const run = resolveRun(
    `<configuration name="Tests" type="JUnit">
      <module name="shop.main" />
    </configuration>`,
    "Tests.run.xml",
    root,
  )!;
  assert.equal(run.command, undefined);
  assert.match(run.reason!, /IntelliJ/);
});

test("reads workspace.xml run configurations, skipping templates", () => {
  const runs = resolveRuns(
    `<project version="4">
      <component name="RunManager" selected="Android App.app">
        <configuration name="app" type="AndroidRunConfigurationType" factoryName="Android App">
          <module name="shop.app.main" />
          <option name="MODE" value="specific_activity" />
          <option name="ACTIVITY_CLASS" value="dev.shop.MainActivity" />
        </configuration>
        <configuration default="true" type="Application" factoryName="Application" />
        <list><item itemvalue="Android App.app" /></list>
      </component>
    </project>`,
    "workspace.xml",
    root,
    {
      exists: none,
      modules: [gradleModule("app", { android: true })],
    },
  );
  assert.deepEqual(
    runs.map((r) => [r.name, r.command]),
    [
      [
        "app",
        "gradle :app:installDebug",
      ],
    ],
  );
});

test("detects Android app modules in separate Gradle builds below the repository", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "changes-android-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), text);
  };
  await write("package.json", "{}");
  await write(
    "mobile/settings.gradle.kts",
    'rootProject.name = "Mobile"\ninclude(":app", ":core", ":shop")\n',
  );
  await write("mobile/gradlew", "#!/bin/sh\n");
  await write(
    "mobile/build.gradle.kts",
    "plugins {\n  alias(libs.plugins.android.application) apply false\n}\n",
  );
  await write("mobile/local.properties", "sdk.dir=/nowhere/sdk\n");
  await write(
    "mobile/app/build.gradle.kts",
    'plugins { alias(libs.plugins.android.application) }\nandroid {\n  namespace = "dev.mobile"\n  defaultConfig { applicationId = "dev.mobile.app" }\n  buildTypes { debug { applicationIdSuffix = ".debug" } }\n}\n',
  );
  await write(
    "mobile/core/build.gradle.kts",
    'plugins { id("com.android.library") }\n',
  );
  await write(
    "mobile/shop/build.gradle.kts",
    'plugins { id("com.android.application") }\nandroid {\n  defaultConfig { applicationId = "dev.shop" }\n  flavorDimensions += "env"\n  productFlavors { create("hmg") { dimension = "env" } }\n}\n',
  );
  await write("mobile/app/build/generated/build.gradle", "ignored");
  await write(
    "tools/legacy/build.gradle",
    "apply plugin: 'com.android.application'\n",
  );
  await write(
    "mobile/core/src/main/java/dev/mobile/Tool.java",
    "package dev.mobile; class Tool {}",
  );
  await write(
    "mobile/.idea/workspace.xml",
    `<project><component name="RunManager"><configuration name="Tool" type="Application"><option name="MAIN_CLASS_NAME" value="dev.mobile.Tool" /><module name="Mobile.core.main" /></configuration></component></project>`,
  );
  const runs = await loadRuns(dir, "/store/run.gradle");
  const byName = Object.fromEntries(runs.map((r) => [r.name, r]));
  assert.deepEqual(Object.keys(byName).sort(), [
    "Tool",
    "app",
    "legacy",
    "shop",
  ]);
  assert.equal(byName.app.cwd, path.join(dir, "mobile"));
  // Without flavors: the plain debug install, then a launch of the debug application ID.
  assert.match(
    byName.app.command!,
    /^\.\/gradlew :app:installDebug && \S*adb shell monkey --pct-syskeys 0 -p dev\.mobile\.app\.debug -c android\.intent\.category\.LAUNCHER 1$/,
  );
  // Build variants come from the module's own tasks: no init script, no task of ours.
  assert.equal(byName.app.android!.variants, "./gradlew -q :app:tasks --all");
  assert.equal(withVariant(byName.app, "debug"), byName.app.command);
  assert.equal(withVariant(byName.app, undefined), byName.app.command);
  // Another variant installs with its own task; adb launches it once its application ID is known.
  assert.equal(withVariant(byName.app, "release"), "./gradlew :app:installRelease");
  assert.match(
    withVariant(byName.app, "release", { release: "dev.mobile.app" })!,
    /^\.\/gradlew :app:installRelease && \S*adb shell monkey --pct-syskeys 0 -p dev\.mobile\.app -c android\.intent\.category\.LAUNCHER 1$/,
  );
  assert.equal(installWithVariant(byName.app, "release"), "./gradlew :app:installRelease");
  assert.equal(installWithVariant(byName.app), "./gradlew :app:installDebug");
  assert.equal(buildCommand(byName.app, "release"), "./gradlew :app:assembleRelease");
  assert.equal(byName.app.android!.applicationId, "dev.mobile.app.debug");
  assert.equal(buildCommand(byName.app), "./gradlew :app:assembleDebug");
  // With flavors the variant must be chosen before it runs.
  assert.equal(byName.shop.android!.variants, "./gradlew -q :shop:tasks --all");
  assert.equal(withVariant(byName.shop, undefined), undefined);
  assert.equal(installWithVariant(byName.shop), undefined);
  assert.equal(withVariant(byName.shop, "hmgDebug"), "./gradlew :shop:installHmgDebug");
  assert.match(
    withVariant(byName.shop, "hmgDebug", { hmgDebug: "dev.shop.hmg" })!,
    /^\.\/gradlew :shop:installHmgDebug && \S*adb shell monkey .* -p dev\.shop\.hmg /,
  );
  assert.equal(installWithVariant(byName.shop, "hmgDebug"), "./gradlew :shop:installHmgDebug");
  // An activity is started by name; no launch installs only.
  const withActivity = { ...byName.shop, android: { ...byName.shop.android!, activity: ".Main" } };
  assert.match(withVariant(withActivity, "hmgDebug", { hmgDebug: "dev.shop.hmg" })!, / shell am start -n dev\.shop\.hmg\/\.Main$/);
  const installOnly = { ...byName.shop, android: { ...byName.shop.android!, launch: false } };
  assert.equal(withVariant(installOnly, "hmgDebug", { hmgDebug: "dev.shop.hmg" }), "./gradlew :shop:installHmgDebug");
  assert.equal(
    buildCommand(byName.shop, "hmgDebug"),
    "./gradlew :shop:assembleHmgDebug",
  );
  for (const run of runs) assert.doesNotMatch(`${run.command} ${run.android?.variants ?? ""}`, /changesWorkbenchAndroid|changesWorkbenchVariants|cwVariant/);
  // A standalone module without a settings file is its own build.
  assert.equal(byName.legacy.cwd, path.join(dir, "tools/legacy"));
  assert.equal(byName.legacy.command, "gradle :installDebug");
  assert.match(
    byName.Tool.command!,
    /:core:changesWorkbenchRun .*-PcwMain=dev\.mobile\.Tool/,
  );
});

test("loads .run and .idea/runConfigurations, preferring .run on duplicate names", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "changes-runs-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, ".run"));
  await fs.mkdir(path.join(dir, ".idea/runConfigurations"), {
    recursive: true,
  });
  const sh = (name: string, text: string) =>
    `<component name="ProjectRunConfigurationManager"><configuration name="${name}" type="ShConfigurationType"><option name="SCRIPT_TEXT" value="${text}" /><option name="EXECUTE_SCRIPT_FILE" value="false" /></configuration></component>`;
  await fs.writeFile(path.join(dir, ".run/b.run.xml"), sh("Build", "make"));
  await fs.writeFile(path.join(dir, ".run/notes.txt"), "ignored");
  await fs.writeFile(
    path.join(dir, ".idea/runConfigurations/Build.xml"),
    sh("Build", "old"),
  );
  await fs.writeFile(
    path.join(dir, ".idea/runConfigurations/Api.xml"),
    sh("Api", "serve"),
  );
  const runs = await loadRuns(dir);
  assert.deepEqual(
    runs.map((r) => [r.name, r.command]),
    [
      ["Api", "serve"],
      ["Build", "make"],
    ],
  );
  assert.deepEqual(await loadRuns(path.join(dir, "missing")), []);
});

test("rolls back modified, added and deleted hunks like IntelliJ's gutter", () => {
  const original = "a\nb\nc\nd\n";
  // Modified: line 2 changed.
  assert.equal(
    revertChange("a\nB\nc\nd\n", original, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 2,
      modifiedEndLineNumber: 2,
    }),
    original,
  );
  // Added: lines 2-3 inserted after original line 1.
  assert.equal(
    revertChange("a\nx\ny\nb\nc\nd\n", original, {
      originalStartLineNumber: 1,
      originalEndLineNumber: 0,
      modifiedStartLineNumber: 2,
      modifiedEndLineNumber: 3,
    }),
    original,
  );
  // Deleted: original lines 1-2 removed from the top.
  assert.equal(
    revertChange("c\nd\n", original, {
      originalStartLineNumber: 1,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 0,
      modifiedEndLineNumber: 0,
    }),
    original,
  );
  // Only the clicked hunk is rolled back; CRLF files keep their line endings.
  assert.equal(
    revertChange("A\r\nb\r\nc\r\nD\r\n", "a\r\nb\r\nc\r\nd\r\n", {
      originalStartLineNumber: 4,
      originalEndLineNumber: 4,
      modifiedStartLineNumber: 4,
      modifiedEndLineNumber: 4,
    }),
    "A\r\nb\r\nc\r\nd\r\n",
  );
  assert.throws(
    () =>
      revertChange("a\n", original, {
        originalStartLineNumber: 1,
        originalEndLineNumber: 1,
        modifiedStartLineNumber: 5,
        modifiedEndLineNumber: 9,
      }),
    /refresh/,
  );
});

test("reads build variants from the module's own tasks and picks IntelliJ's default", () => {
  const tasks = [
    "> Configure project :app",
    "Install tasks",
    "-------------",
    "installInterHmgDebug - Installs the DebugInterHmg build.",
    "installInterHmgDebugAndroidTest - Installs the android (on device) tests for the InterHmgDebug build.",
    "installInterMockServerDebug - Installs the DebugInterMockServer build.",
    "installPjMockServerDebug - Installs the DebugPjMockServer build.",
    "uninstallInterHmgDebug - Uninstalls the DebugInterHmg build.",
    "Build tasks",
    "assembleInterHmg - Assembles main outputs for InterHmg.",
    "assembleInterHmgDebug - Assembles main output for variant interHmgDebug",
    "assembleInterHmgRelease - Assembles main output for variant interHmgRelease",
    "assembleInterHmgDebugUnitTest - Assembles main output for variant interHmgDebugUnitTest",
    "assembleRelease - Assembles main outputs for all Release variants.",
  ].join("\n");
  const variants = parseVariants(tasks);
  assert.deepEqual(variants, ["interHmgDebug", "interMockServerDebug", "pjMockServerDebug", "interHmgRelease", "release"]);
  assert.deepEqual(parseBuildOnly(tasks), ["interHmgRelease", "release"]);
  assert.equal(defaultVariant(variants), "interHmgDebug");
  assert.equal(defaultVariant(["release", "debug"]), "debug");
  assert.equal(defaultVariant([]), undefined);
  const plain = "installDebug - Installs the Debug build.\ninstallStaging - Installs the Staging build.\nassembleDebug - x\nassembleRelease - x\nassembleStaging - x\n";
  assert.deepEqual(parseVariants(plain), ["debug", "staging", "release"]);
  assert.deepEqual(parseBuildOnly(plain), ["release"]);
});

test("Maven configurations debug where their code runs", () => {
  const mvn = "mvn";
  assert.deepEqual(mavenDebug(mvn, ["spring-boot:run"]), {
    kind: "jvm",
    command: "mvn -Dspring-boot.run.jvmArguments={{JDWP}}",
  });
  assert.equal(mavenDebug(mvn, ["org.springframework.boot:spring-boot-maven-plugin:3.2.0:run"]).kind, "jvm");
  assert.deepEqual(mavenDebug(mvn, ["quarkus:dev"]), {
    kind: "jvm",
    command: "mvn -Ddebug={{PORT}} -Dsuspend=y -Ddebug-host=127.0.0.1",
  });
  // Tests run in forked JVMs, one per module.
  const tests = mavenDebug(mvn, ["clean", "install"]);
  assert.equal(tests.kind, "jvm");
  assert.match((tests as { command: string }).command, /-Dmaven\.surefire\.debug=\{\{JDWP\}\} -Dmaven\.failsafe\.debug=\{\{JDWP\}\}$/);
  assert.equal(mavenDebug(mvn, ["test"], "-Dtest=FooTest").kind, "jvm");
  // Skipped tests, exec:java and other plugins run inside Maven.
  assert.deepEqual(mavenDebug(mvn, ["clean", "package"], "-DskipTests"), { kind: "env", key: "MAVEN_OPTS" });
  assert.deepEqual(mavenDebug(mvn, ["compile", "exec:java"]), { kind: "env", key: "MAVEN_OPTS" });
});

test("Gradle sync generates the sources of each Android app's variant, like Android Studio", () => {
  const modules = [
    gradleModule("app", { android: true }),
    gradleModule("shop", { android: true, flavors: true }),
    gradleModule("lib"),
    gradleModule("tv", { android: true, flavors: true }),
  ];
  const steps = gradleSync(modules, (m) => (m.dir.endsWith("shop") ? "hmgDebug" : undefined), (f) => f === path.join(root, "gradlew"), "/store/sync.gradle", () => "");
  const sep = path.delimiter;
  assert.deepEqual(steps, [
    {
      label: "Gradle sync: shop",
      cwd: root,
      command: `./gradlew --init-script /store/sync.gradle --no-configuration-cache changesWorkbenchSync -PcwSync=${path.join(root, "app")}=debug${sep}${path.join(root, "shop")}=hmgDebug`,
    },
  ]);
  assert.equal(gradleSync([gradleModule("lib")], () => undefined, none, "/s.gradle", () => "")[0].command, "gradle --init-script /s.gradle --no-configuration-cache changesWorkbenchSync");
  // A build another one includes is synced through it.
  const logic = { ...gradleModule("build-logic/convention"), buildRoot: path.join(root, "build-logic") };
  assert.deepEqual(
    gradleSync([gradleModule("lib"), logic], () => undefined, none, "/s.gradle", (b) => (b === root ? 'pluginManagement { includeBuild("build-logic") }' : "")).map((s) => s.cwd),
    [root],
  );
});

test("finds .run files in every module and matches Android modules by their Gradle path", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "changes-module-runs-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), text);
  };
  const android = (name: string, module: string) =>
    `<component name="ProjectRunConfigurationManager"><configuration name="${name}" type="AndroidRunConfigurationType"><module name="${module}" /><option name="MODE" value="default_activity" /></configuration></component>`;
  await write("mobile/settings.gradle.kts", 'rootProject.name = "Mobile"\ninclude(":app", ":feature:pay")\n');
  await write("mobile/gradlew", "#!/bin/sh\n");
  await write("mobile/app/build.gradle.kts", 'plugins { id("com.android.application") }\nandroid { defaultConfig { applicationId = "dev.app" } }\n');
  await write("mobile/feature/pay/build.gradle.kts", 'plugins { id("com.android.application") }\nandroid { defaultConfig { applicationId = "dev.pay" } }\n');
  // IntelliJ named the project after its folder, not rootProject.name.
  await write("mobile/app/.run/App Hmg.run.xml", android("App Hmg", "mobile-android.app.main"));
  await write("mobile/feature/pay/.run/Pay.run.xml", android("Pay", "mobile-android.feature.pay.main"));
  await write("mobile/app/build/.run/Ignored.run.xml", android("Ignored", "x"));
  const runs = await loadRuns(dir, "/store/run.gradle");
  const byName = Object.fromEntries(runs.map((r) => [r.name, r]));
  assert.deepEqual(Object.keys(byName).sort(), ["App Hmg", "Pay"]);
  assert.equal(byName["App Hmg"].command, "./gradlew :app:installDebug && adb shell monkey --pct-syskeys 0 -p dev.app -c android.intent.category.LAUNCHER 1".replace("adb", byName["App Hmg"].android!.adb!));
  assert.equal(byName["App Hmg"].cwd, path.join(dir, "mobile"));
  assert.match(byName.Pay.command!, /^\.\/gradlew :feature:pay:installDebug /);
});

test("multi-module Maven: one reactor, modules by artifactId, inherited profiles, siblings installed", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "changes-maven-reactor-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), text);
  };
  const parent = (id: string) => `<parent><groupId>com.acme</groupId><artifactId>${id}</artifactId><version>1.0</version></parent>`;
  await write("mvnw", "#!/bin/sh\n");
  await write(
    "pom.xml",
    `<project><parent><groupId>com.corp</groupId><artifactId>corp-parent</artifactId><version>7</version></parent><groupId>com.acme</groupId><artifactId>acme</artifactId><version>1.0</version>
    <modules><module>common</module><module>services</module></modules>
    <profiles><profile><id>dev</id><activation><activeByDefault>true</activeByDefault></activation></profile></profiles></project>`,
  );
  await write("common/pom.xml", `<project>${parent("acme")}<artifactId>acme-common</artifactId></project>`);
  await write("services/pom.xml", `<project>${parent("acme")}<artifactId>services</artifactId><modules><module>deep/a/b/c/d/e/user-api</module></modules></project>`);
  // Deeper than the folder scan goes: found through <modules>.
  await write(
    "services/deep/a/b/c/d/e/user-api/pom.xml",
    `<project>${parent("services")}<artifactId>user-service</artifactId><dependencies><dependency><groupId>com.acme</groupId><artifactId>acme-common</artifactId></dependency></dependencies>
    <profiles><profile xmlns="x"><id>local-db</id></profile></profiles></project>`,
  );
  await write("services/deep/a/b/c/d/e/user-api/src/main/java/com/acme/UserApp.java", "class UserApp {}");
  await write(
    "repo/com/corp/corp-parent/7/corp-parent-7.pom",
    "<project><profiles><profile><id>sonar</id></profile><profile><id>release</id></profile></profiles></project>",
  );
  // A module's own .run still means the project: $PROJECT_DIR$ is the repository.
  await write(
    "services/deep/a/b/c/d/e/user-api/.run/Tests.run.xml",
    `<component name="ProjectRunConfigurationManager"><configuration name="user tests" type="MavenRunConfiguration"><MavenSettings><option name="myRunnerParameters"><MavenRunnerParameters><option name="goals"><list><option value="test" /></list></option><option name="workingDirPath" value="$PROJECT_DIR$/common" /></MavenRunnerParameters></option></MavenSettings></configuration></component>`,
  );
  await write(
    ".run/UserApp.run.xml",
    `<component name="ProjectRunConfigurationManager"><configuration name="UserApp" type="SpringBootApplicationConfigurationType"><module name="user-service" /><option name="SPRING_BOOT_MAIN_CLASS" value="com.acme.UserApp" /><method v="2"><option name="Make" enabled="true" /></method></configuration></component>`,
  );
  // Two modules with the same generated name: both stay, the second named after its folder.
  const jet = (main: string, module: string) =>
    `<component name="ProjectRunConfigurationManager"><configuration name="ApplicationKt" type="JetRunConfigurationType" nameIsGenerated="true"><option name="MAIN_CLASS_NAME" value="${main}" /><module name="${module}" /></configuration></component>`;
  await write("common/src/main/kotlin/com/acme/common/Application.kt", "package com.acme.common");
  await write("common/.run/ApplicationKt.run.xml", jet("com.acme.common.ApplicationKt", "acme-common"));
  await write("services/deep/a/b/c/d/e/user-api/.run/ApplicationKt.run.xml", jet("com.acme.UserAppKt", "user-api"));
  const runs = await loadRuns(dir, "/store/run.gradle");
  const byName = Object.fromEntries(runs.map((r) => [r.name, r]));
  const userApiDir = path.join("services", "deep", "a", "b", "c", "d", "e", "user-api");
  assert.deepEqual(Object.keys(byName).sort(), ["ApplicationKt", `ApplicationKt · ${userApiDir}`, "UserApp", "user tests"]);
  assert.equal(byName.ApplicationKt.cwd, path.join(dir, "common"));
  assert.equal(byName[`ApplicationKt · ${userApiDir}`].cwd, path.join(dir, userApiDir));
  assert.equal(byName["user tests"].cwd, path.join(dir, "common"));
  const app = byName.UserApp;
  const userApi = path.join("services", "deep", "a", "b", "c", "d", "e", "user-api");
  assert.equal(app.cwd, path.join(dir, userApi));
  assert.equal(app.before?.[0].command, `./mvnw -pl ${userApi} -am install -DskipTests`);
  assert.equal(app.before?.[0].cwd, dir);
  assert.ok(app.before?.[0].maven);
  assert.equal(withProfiles(app, { prod: true }).before?.[0].command, `./mvnw -pl ${userApi} -am install -DskipTests -P prod`);
  assert.match(app.build!, / -pl .*user-api -am compile$/);

  const profiles = await findMavenProfiles(dir, path.join(dir, "no-settings.xml"), path.join(dir, "repo"));
  assert.deepEqual(
    profiles.map((p) => `${p.id}${p.byDefault ? "*" : ""}@${p.source}`),
    ["dev*@pom.xml", `local-db@${path.join(userApi, "pom.xml")}`, "release@corp-parent:7", "sonar@corp-parent:7"],
  );
  const sync = await mavenSync(dir);
  assert.deepEqual(sync.map((s) => [s.cwd, s.command]), [[dir, "./mvnw -B help:all-profiles"]]);
});

test("reads Maven's own profile list from help:all-profiles", () => {
  const out = `[INFO] Listing Profiles for Project: com.acme:acme:pom:1.0
  Profile Id: dev (Active: true , Source: pom)
  Profile Id: nexus (Active: true, Source: settings.xml)
  Profile Id: jdk17 (Active: false , Source: pom)
[INFO] Listing Profiles for Project: com.acme:common:jar:1.0
  Profile Id: dev (Active: false , Source: pom)`;
  const synced = parseAllProfiles(out);
  assert.deepEqual(synced, [
    { id: "dev", byDefault: true, source: "Maven" },
    { id: "jdk17", byDefault: false, source: "Maven" },
    { id: "nexus", byDefault: true, source: "settings.xml" },
  ]);
  assert.deepEqual(
    mergeProfiles([{ id: "dev", byDefault: true, source: "pom.xml" }], synced).map((p) => p.source),
    ["pom.xml", "Maven", "settings.xml"],
  );
});
