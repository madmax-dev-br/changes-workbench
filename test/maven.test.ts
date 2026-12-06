import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { findJavaHome, findMaven, mavenCommand, projectMavenSettings, type Probe } from "../src/host/maven";
import { parseXml, quote, resolveRun } from "../src/host/runs";

const posix = process.platform !== "win32";
/** A file system of the given files; `+x` marks the executable ones. */
function probe(files: string[], env: Record<string, string> = {}, shell?: { path?: string; mvn?: string }): Probe & { asked: number } {
  const all = new Map(files.map((f) => [f.replace(/ \+x$/, ""), f.endsWith(" +x")]));
  const p = {
    asked: 0,
    exists: (f: string) => all.has(f),
    executable: (f: string) => all.get(f) === true,
    list: (dir: string) => [
      ...new Set(
        [...all.keys()]
          .filter((f) => f.startsWith(dir + "/"))
          .map((f) => f.slice(dir.length + 1).split("/")[0]),
      ),
    ],
    env,
    home: "/Users/me",
    platform: "darwin" as NodeJS.Platform,
    async shell() {
      p.asked++;
      return shell;
    },
  };
  return p;
}

test("finds Maven where IntelliJ and the login shell would", { skip: !posix }, async () => {
  // On the editor's PATH: the shell isn't asked.
  const onPath = probe(["/opt/homebrew/bin/mvn +x"], { PATH: "/usr/bin:/opt/homebrew/bin" });
  assert.deepEqual(await findMaven(onPath), { file: "/opt/homebrew/bin/mvn", source: "PATH" });
  assert.equal(onPath.asked, 0);
  // Only in the login shell: a path, or an alias in ~/.zshrc.
  const shellPath = probe(["/Users/me/tools/maven/bin/mvn +x"], { PATH: "/usr/bin" }, { path: "/usr/bin:/Users/me/tools/maven/bin" });
  assert.equal((await findMaven(shellPath))?.file, "/Users/me/tools/maven/bin/mvn");
  const alias = probe(["/opt/mvn-3.9/bin/mvn +x"], { PATH: "/usr/bin" }, { mvn: "alias mvn='/opt/mvn-3.9/bin/mvn -T4'" });
  assert.equal((await findMaven(alias))?.file, "/opt/mvn-3.9/bin/mvn");
  // SDKMAN, without anything on PATH.
  const sdkman = probe(["/Users/me/.sdkman/candidates/maven/current/bin/mvn +x"], { PATH: "/usr/bin" });
  assert.equal((await findMaven(sdkman))?.file, "/Users/me/.sdkman/candidates/maven/current/bin/mvn");
  // Nothing installed: the Maven bundled with Android Studio, run with sh when not executable.
  const studio = "/Applications/Android Studio.app/Contents/plugins/maven/lib/maven3/bin/mvn";
  const bundled = probe([studio, "/Applications/IntelliJ IDEA CE.app/Contents/plugins/maven/lib/maven3/bin/mvn"], { PATH: "/usr/bin" });
  const found = (await findMaven(bundled))!;
  assert.deepEqual(found, { file: studio, source: "Android Studio's bundled Maven" });
  assert.equal(mavenCommand(bundled, found.file, quote), `sh '${studio}'`);
  // The setting, then the project's Maven home, win over PATH.
  const both = probe(["/opt/homebrew/bin/mvn +x", "/opt/maven-custom/bin/mvn +x", "/Users/me/maven/bin/mvn +x"], { PATH: "/opt/homebrew/bin" });
  assert.equal((await findMaven(both, "~/maven"))?.file, "/Users/me/maven/bin/mvn");
  assert.equal((await findMaven(both, undefined, { home: "/opt/maven-custom" }))?.file, "/opt/maven-custom/bin/mvn");
  // A project set to the bundled Maven skips PATH.
  const prefersBundled = probe(["/opt/homebrew/bin/mvn +x", studio], { PATH: "/opt/homebrew/bin" });
  assert.equal((await findMaven(prefersBundled, undefined, { home: "BUNDLED" }))?.file, studio);
});

test("gives Maven a JDK when the editor has none", { skip: !posix }, () => {
  const jbr = "/Applications/Android Studio.app/Contents/jbr/Contents/Home";
  assert.equal(findJavaHome(probe([`${jbr}/bin/java +x`], { PATH: "/usr/bin" })), jbr);
  assert.equal(findJavaHome(probe([`${jbr}/bin/java +x`, "/usr/bin/java +x"], { PATH: "/usr/bin" })), undefined);
  assert.equal(findJavaHome(probe([`${jbr}/bin/java +x`], { JAVA_HOME: "/jdk" })), undefined);
});

test("Maven configurations run with IntelliJ's Maven and its settings", { skip: !posix }, () => {
  const root = "/work/shop";
  const settings = projectMavenSettings(
    parseXml(`<project>
  <component name="MavenImportPreferences"><option name="generalSettings"><MavenGeneralSettings>
    <option name="customMavenHome" value="/opt/maven" />
    <option name="mavenHomeTypeForPersistence" value="CUSTOM" />
    <option name="localRepository" value="$PROJECT_DIR$/.m2" />
    <option name="userSettingsFile" value="$USER_HOME$/.m2/work.xml" />
    <option name="workOffline" value="true" />
  </MavenGeneralSettings></option></component>
  <component name="MavenRunner"><option name="vmOptions" value="-Xmx2g" /><option name="skipTests" value="true" /></component>
</project>`),
    (s) => s.replace("$PROJECT_DIR$", root).replace("$USER_HOME$", "/Users/me"),
  );
  assert.deepEqual(settings, {
    home: "/opt/maven",
    localRepository: "/work/shop/.m2",
    userSettingsFile: "/Users/me/.m2/work.xml",
    offline: true,
    vmOptions: "-Xmx2g",
    skipTests: true,
  });
  const run = resolveRun(
    `<component name="ProjectRunConfigurationManager">
  <configuration name="api" type="MavenRunConfiguration" factoryName="Maven">
    <MavenSettings>
      <option name="myGeneralSettings" />
      <option name="myRunnerSettings"><MavenRunnerSettings>
        <option name="skipTests" value="false" />
        <option name="mavenProperties"><map><entry key="env" value="dev" /></map></option>
      </MavenRunnerSettings></option>
      <option name="myRunnerParameters"><MavenRunnerParameters>
        <option name="goals"><list><option value="spring-boot:run" /></list></option>
        <option name="pomFileName" value="api/pom.xml" />
        <option name="workingDirPath" value="$PROJECT_DIR$" />
      </MavenRunnerParameters></option>
    </MavenSettings>
  </configuration>
</component>`,
    "api.run.xml",
    root,
    // A wrapper is there, but the project chose its own Maven home.
    { exists: (f) => f === path.join(root, "mvnw"), maven: "/opt/maven/bin/mvn", mavenSettings: settings, mavenEnv: { JAVA_HOME: "/jbr" } },
  )!;
  assert.equal(
    run.command,
    "/opt/maven/bin/mvn -f /work/shop/api/pom.xml -s /Users/me/.m2/work.xml -Dmaven.repo.local=/work/shop/.m2 -o -Denv=dev spring-boot:run",
  );
  assert.deepEqual(run.env, { JAVA_HOME: "/jbr", MAVEN_OPTS: "-Xmx2g" });
  assert.equal(run.debug?.kind, "jvm");
  // Without a project Maven home, the wrapper still wins over the Maven found elsewhere.
  const wrapped = resolveRun(
    `<configuration name="t" type="MavenRunConfiguration"><MavenSettings><option name="myRunnerParameters"><MavenRunnerParameters>
      <option name="goals"><list><option value="test" /></list></option><option name="workingDirPath" value="$PROJECT_DIR$" />
    </MavenRunnerParameters></option></MavenSettings></configuration>`,
    "t.run.xml",
    root,
    { exists: (f) => f === path.join(root, "mvnw"), maven: "sh '/Applications/Android Studio.app/x/mvn'" },
  )!;
  assert.equal(wrapped.command, "./mvnw test");
  const bare = resolveRun(
    `<configuration name="t" type="MavenRunConfiguration"><MavenSettings><option name="myRunnerParameters"><MavenRunnerParameters>
      <option name="goals"><list><option value="test" /></list></option><option name="workingDirPath" value="$PROJECT_DIR$" />
    </MavenRunnerParameters></option></MavenSettings></configuration>`,
    "t.run.xml",
    root,
    { exists: () => false, maven: "sh '/Applications/Android Studio.app/x/mvn'" },
  )!;
  assert.equal(bare.command, "sh '/Applications/Android Studio.app/x/mvn' test");
});
