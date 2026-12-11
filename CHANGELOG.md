# Changelog

## 2.3.4

- **Maven projects show every run configuration again.** Since 2.3.1 a multi-module Maven project is one project, and a second configuration with a name already seen was dropped: Kotlin and Java configurations IntelliJ names after the class (`ApplicationKt`, `MainKt`), one per service, disappeared while shell scripts, with names of their own, stayed. Each now stays, the later ones named after their module's folder (`ApplicationKt · services/billing`).
- A Maven module named in a configuration by its folder instead of its artifactId is found too.
- A run configuration file that cannot be resolved shows up with the reason instead of hiding the others.

## 2.3.3

- **No more "ambiguous" task errors on Android apps whose flavors are declared outside the module's build file** (a convention plugin in `build-logic`, `apply from: "flavors.gradle"`). The extension did not see those flavors and asked Gradle for `installDebug` or `generateDebugSources`, which Gradle refuses as an ambiguous abbreviation of `installDevDebug`, `installProdDebug`… Run, Debug and Build now read every Android app's variants from its own tasks before the first run (once, then remembered), and Sync picks the first flavor's variant, as Android Studio does, when the exact task does not exist.

## 2.3.2

- **Gradle sync runs the project's real tasks.** It used to guess each module's Gradle path from its folder, so it failed on projects whose `settings.gradle` maps a module to another folder (`project(":app").projectDir = …`), has build files in folders it does not include, or keeps convention plugins in `build-logic` (they mention `android.application` and looked like apps). Sync now runs one `changesWorkbenchSync` task through an init script: Gradle finds each app module by its folder and generates the chosen variant's sources only where that task exists. Builds that another build includes (`includeBuild("build-logic")`) are synced through it instead of on their own.

## 2.3.1

- **Sync Maven Projects**, as IntelliJ's "Reload All Maven Projects": the ⟳ button in Run Configurations, beside Maven Profiles and in the status bar (which syncs Gradle and Maven) reads the modules and `.run` files again and has Maven list every profile (`mvn help:all-profiles`), including those it inherits from parent poms outside the project.
- **Multi-module Maven projects are one project, as in IntelliJ.** Every Maven module used to be treated as a project of its own: a `.run` file inside a module (`services/user-api/.run`) resolved `$PROJECT_DIR$` to the module, so its working directory and module were wrong. Modules now belong to their reactor, are named by their `artifactId` (what IntelliJ writes in `<module name>`), and are found through each pom's `<modules>` even when they are nested deep in the tree.
- Maven Profiles also lists the profiles of parent poms from the local repository (a company parent, `spring-boot-starter-parent`), and profiles declared with attributes. The node is always shown for Maven projects, with a hint to sync when no profile was found.
- A Java or Kotlin app in a reactor module that uses other modules of the project first installs them (`mvn -pl <module> -am install -DskipTests`, with the chosen profiles), so `exec:java` finds them as IntelliJ's reactor does. Build compiles the module and the modules it needs from the reactor root.

## 2.3.0

- **Maven profiles**, as in IntelliJ's Maven tool window: the profiles of every `pom.xml` and of `~/.m2/settings.xml` are listed under **Maven Profiles** at the top of Run Configurations, and in the status bar beside ▶ when a Maven configuration is selected (Android apps show their build variant there instead). Check the ones you want; Run, Debug, Build and the Maven "Before launch" steps pass them with `-P`. A configuration's own profiles (its Profiles field in IntelliJ) win over the choice, and profiles you uncheck are passed as `!name`. Profiles active by default stay on when others are named.
- **⌘-click goes to the declaration as reliably as Go to Definition.** Holding ⌘ while moving the mouse asked for the declaration under every word; each cancelled request kept the parser busy, and the click waited behind them, sometimes long enough to look like nothing happened. Requests for the same place now share one search, a cancelled one leaves its work to the click, and a file is parsed once per version.
- With a Java or Kotlin language server active, ⌘-click no longer adds same-name guesses next to its answer.

## 2.2.6

- **Find Usages, ⌘-click and Go to Declaration search the whole project again.** One folder ripgrep could not read (a root-owned build folder, a protected or network folder, a file deleted mid-search) made every search come back empty at once. The matches found everywhere else are now kept.
- Without ripgrep, Find Usages, Go to Declaration and Search Everywhere search with `git grep` and `git ls-files` instead of finding nothing.
- A failed or timed-out project index is built again on the next lookup instead of staying empty until a reload. The searches also have more time on large projects.
- When a search fails, a warning says why. **Changes Workbench Navigation** in the Output panel logs which ripgrep is used, the index size and every error.
- Run configurations are read from `.run` folders in every module (`app/.run`, `feature/pay/.run`), not only at the root of the project and of each Gradle build.
- Android run configurations find their module even when IntelliJ named the project differently from `rootProject.name` (the folder name, a rename): the Gradle path (`app`, `feature.pay`) decides.
- Runs, Gradle and Maven use **zsh** by default instead of `sh`, as a login shell, so they get the PATH, `JAVA_HOME` and `ANDROID_HOME` of your profile. Choose another with `changesWorkbench.run.shell`, and turn off the login shell with `changesWorkbench.run.loginShell`. Shell-script configurations without an interpreter of their own use it too, instead of bash.

## 2.2.5

- Android apps no longer use any task of the workbench: Run, Debug and Build run the configurations from `.run` (and Android Studio's) with the chosen build variant through the project's own tasks, `./gradlew :app:install<Variant>` and `assemble<Variant>`. This fixes "Task 'changesWorkbenchAndroidRun' not found" and "Task 'changesWorkbenchVariants' not found".
- Build variants are read from the module's own tasks (`./gradlew :app:tasks --all`): every installable variant, plus the build-only ones (a release without a signing config).
- The application ID that adb launches comes from the APK the install just built (`output-metadata.json`), so flavors and suffixes are always right.
- An app with product flavors and no variant chosen asks for one before it runs.

## 2.2.4

- ⌘-click on a declaration's name (a class, function, property or enum entry) shows its usages, as Android Studio does. With a single usage it goes straight there.
- **Find Usages** lists usages in code only. Mentions in comments and strings are left out, and so is the declaration the search started from.
- ⌘-click now goes where it did nothing before:
  - **Enum entries**: `Tab.HOME`, `when (status) { Status.ERROR -> … }`.
  - **Names written with their package**: `com.shop.core.Mode.SAFE`, `kotlinx.coroutines.CancellationException`, `android.os.VibrationAttributes.Builder()`.
  - **Library types nested in other types**, and their constants: `Build.VERSION.SDK_INT`, `Manifest.permission.CAMERA`, `WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON`, `AdRequest.Builder()`, `ActivityResultContracts.RequestPermission`, `Icons.Outlined`.
  - **Java fields and constants** of libraries.
  - **Classes in packages that many artifacts share**, such as `androidx.lifecycle.ViewModel`: the artifact that holds the class is found first, and only its sources are downloaded.
  - **Java 17 classes** such as `WeakReference` (`non-sealed`).
- **Libraries that publish no sources** (Google Play Services, closed SDKs) open as a decompiled class with its methods, fields and nested classes, as Android Studio shows them. This needs `javap` from a JDK or from Android Studio.

## 2.2.3

- Android apps run the project's own Gradle tasks, as Android Studio does: `./gradlew :app:installFreeDebug`, then adb launches the variant's application ID (or the configuration's activity). The workbench's helper task is only used to read the build variants.
- **Sync Project with Gradle Files** in the status bar and in Run Configurations: configures every Gradle build, generates the sources of each Android app's variant (`generate<Variant>Sources`), then reads the configurations and variants again.
- **Pull** and **Push** sit right after the branch in the status bar. Git's own sync button (the spinning arrows beside the branch) is hidden by default (`git.enableStatusBarSync`).

## 2.2.2

- Maven configurations find Maven the way Android Studio and IntelliJ do, instead of only `mvn` on the editor's PATH (which often lacks what your shell adds, so the run failed with "mvn: command not found"). They use the Maven wrapper when there is one, and otherwise, in order:
  1. The new `changesWorkbench.maven.home` setting.
  2. The Maven home set in the project (`.idea/workspace.xml`).
  3. `mvn` on your login shell's PATH, aliases included.
  4. `MAVEN_HOME`, SDKMAN or Homebrew.
  5. The Maven bundled with Android Studio or IntelliJ IDEA.
- The login shell's PATH is passed on to the run, so Maven finds `java`. When there is no JDK at all, Android Studio's runtime is used.
- The project's Maven settings, and a configuration's own settings, are added to the command line as IntelliJ does: settings.xml (`-s`), the local repository, offline (`-o`), update snapshots (`-U`), threads (`-T`), skip tests, runner properties, VM options (`MAVEN_OPTS`), environment variables and the POM file (`-f`).

## 2.2.1

- Debug of Maven configurations: the debugger now attaches to every JVM a run starts on its port, one after the other. Before, it attached only to the first, and the next one (the tests of the next module, or the app after a Before launch step) waited for a debugger forever.
- Maven run configurations (goals) can be debugged: `spring-boot:run` and `quarkus:dev` debug the forked app, test goals debug the test JVMs, and other goals debug Maven itself.
- Stopping the debugger stops the run. If the debugger cannot attach, a notification offers **Retry** or **Stop** instead of leaving the JVM waiting.

## 2.2.0

- **Pull** and **Push** in the status bar, with the incoming (`↓ 2`) and outgoing (`↑ 1`) commits of the active repository. Pull runs Update Project, Push lists the outgoing commits first.
- Update Project says how many commits came in and how many files they changed, or that the project is already up to date.
- **Close Annotations** closes Git blame's gutter: right-click the line numbers or the editor, the ✕ in the editor title bar, or the link in the blame hover. **Hide Line Blame** in the hover (or **Toggle Line Blame**) turns off the author at the end of the line.

## 2.1.0

- **Update Project** (`⌘T`): fetch, then merge or rebase onto the tracked branch in every repository, with local changes stashed and put back; **View Changes** shows what came in. **Push…** (`⇧⌘K`) lists the outgoing commits first. **Fetch** and **Merge…** (any local or remote branch) in the Changes title bar.
- **Merge Conflicts** in Changes while a merge, rebase or cherry-pick waits: click a file for the merge window (VS Code's three-way merge editor, sides named after the branches), **Accept Yours** / **Accept Theirs**, **Mark as Resolved**, then **Conclude Merge** / **Continue Rebase**, or **Abort**.
- **Resolve Simple Conflicts**, Android Studio's magic wand: merges changes to different words of the same lines, joins imports added on both sides, and settles whitespace-only differences. In the merge window it fills in what it can; on the group it resolves and stages every file whose conflicts are all simple.
- Build variants for every Android app module, as in Android Studio: the variant shows in the status bar beside ▶ and in the app's row, and **Select Build Variant…** lists them all (with application IDs) for modules without product flavors too, such as `debug`, `release` and `staging`. Run, Debug and Build use it; `debug` without flavors keeps the fast `installDebug`. The choice is kept per module, so all configurations of a module share it.
- Variants with no signing config are marked build only; running one offers to build it or change variant instead of failing in Gradle.

## 2.0.0

Rewritten on native VS Code UI, with no webview and no bundled editor: the package is about 550 KB (Kotlin and Java parsers included) instead of 4 MB, and nothing reloads when a view comes back.

- **Workbench** in the activity bar with **Changes**, **Commits**, **Apps** and **Devices** views. Views show the last known state at once and read Git again only when something changed and the view is open.
- Changes: compacted folders, unversioned files apart, submodules as folders, tree or list, VS Code's diff editor (editable, with Revert Block), all changes in one multi-file diff, `Alt+←/→` between files.
- Explorer colors changed and unversioned files and the folders that contain them, submodules included.
- Commits (new): paged log with branch and tag labels, full message on hover, files per commit, filter by text and author, other branches, submodule logs, and file history that follows renames.
- Git blame: current line at its end and in the status bar, and IntelliJ's annotation gutter tinted by age.
- Apps: most used configurations first with the rest under More, filter and search, and IntelliJ's **Before launch** steps executed in order (Gradle tasks, Maven goals, npm scripts, other configurations).
- Debug (new): start Android apps, Application/Kotlin configurations and Gradle `run`/`test` tasks in debug mode and attach automatically.
- Devices (new): live list of phones and emulators, start emulators, choose where to run.
- Logcat (new) in the bottom panel, per device: Android Studio's query syntax (`package:mine`, `tag:`, `level:`, `is:crash`…), lines tagged with their app, stack frames open the file.
- Network (new) in the bottom panel: the app's HTTP calls from OkHttp's logging interceptor, with status, duration, size, headers, bodies, Open in Editor and Copy as cURL.
- Navigation without setup: ⌘-click / ⌘B to definition, hover, Find Usages for Kotlin and Java, parsed on first use; Search Everywhere, Go to Class and Go to Symbol over a declaration index built on demand, saved to disk and updated per file.
- ⌘-click as in Android Studio: answered from the declaration index in milliseconds; member calls resolved by the receiver's type and its superclasses; named arguments go to the parameter; properties, constructor properties and Java fields indexed; library names no longer list unrelated project declarations.
- Library and SDK sources: Compose, AndroidX, Kotlin, coroutines and other Gradle dependencies open in their sources (downloaded once when Gradle has none), JDK classes from `src.zip`, Android classes from the SDK sources (installed on request).
- Removed for now: the Find in Files panel (VS Code's search is used), review marks and the deep language-server analysis.

## 0.7.0

- Local changes include Git submodules, as in IntelliJ: every initialized submodule in `.gitmodules`, nested ones included, is a folder in the change tree with its own modified, added and untracked files, their diffs and blame. A submodule moved to another commit also shows a **Submodule commit** entry with the old and new commit.

## 0.6.1

- Android apps without product flavors run as before build variants: `installDebug`, then a launch of the debug application ID, with no Gradle read of variants and no variant combo box. Apps with `productFlavors` keep the build variant combo box.

## 0.6.0

- Attach Debugger to Process, as in Android Studio and IntelliJ: a button beside the run widget (and `⌥⇧F5` / `Ctrl+Alt+F5`) lists debuggable apps on connected devices and emulators, with this project's apps first, local JVMs started with a JDWP agent, and a Remote JVM entry for any `host:port`. The chosen process is attached to without restarting it, with breakpoints, stepping, variables and the call stack, and sources found in every module and flavor. It uses the Debugger for Java extension and offers to install it. Breakpoints in Kotlin files are not supported by that debugger.

## 0.5.0

- Search Everywhere, as in IntelliJ: press `Shift` twice in the workbench to search classes, files, symbols (functions and methods), actions and text, with camel-hump matching and **All / Classes / Files / Symbols / Actions / Text** tabs.
- Find in Files (`⌘⇧F` / `Ctrl+Shift+F`): text search across the repository with a live preview of each match, match case, whole words, regular expressions and a file mask.
- Go to definition reaches Kotlin extension functions and properties (`total.toMoney()`, `name.initials`) when they are imported or in the same package, including in large projects where the extension is used in many files, in new files not yet committed, and in files with a comment right after the `package` line.
- Faster Changes view: the panel stays loaded when you switch tabs, reopening shows the last change list at once while Git refreshes, and run configurations no longer hold up the change list.
- Build, as in IntelliJ: the hammer beside the run configurations (or `⌘F9` / `Ctrl+F9`) compiles what the selected configuration runs without running it — `classes` for Gradle Application and Kotlin configurations, `mvn compile` for Maven, and `assemble<Variant>` with the chosen build variant for Android apps.
- No run configuration is selected until you pick one, so opening the workbench never starts a Gradle read for an Android app. ▶ in the status bar asks which configuration to run.

## 0.4.0

- Build variants for Android apps, as in Android Studio: selecting an Android app shows a combo box with the module's variants (product flavors × build types), read from Gradle and remembered per configuration. ▶ installs that variant and launches it with its own application ID, so projects with flavors no longer fail with "task 'installDebug' is ambiguous". Also **Changes: Select Build Variant…** in the Command Palette.
- Root build files that only declare the Android plugin with `apply false` are no longer listed as apps.
- Submodules and nested Git repositories open as a `Subproject commit` diff instead of failing with "EISDIR: illegal operation on a directory".

## 0.3.0

- Application, Kotlin and Spring Boot run configurations now run: their main class is compiled and started on the module's runtime classpath through Gradle (or Maven), with program arguments, VM options, working directory and environment.
- Android app modules are detected anywhere in the repository, including Android builds in subfolders, and listed as run configurations. ▶ installs the debug build and launches it on the device or emulator.
- Run configurations are also read from `.idea/workspace.xml` and from Gradle builds in subfolders.
- IntelliJ-style find bar in the diff (`⌘F` / `Ctrl+F`) with match counter, next/previous, match case, whole words and regex.

## 0.2.0

- Rollback from the gutter, as in IntelliJ: click a blue, green or grey-arrow change marker for the original lines, previous/next change, copy and **Rollback**. Also `⌘⌥Z` / `Ctrl+Alt+Z` and **Rollback Lines** in the right-click menu.
- Run IntelliJ run configurations from `.run/` and `.idea/runConfigurations/`: a run widget with ▶ Run / Rerun and ■ Stop in the workbench, a status bar button, and `Ctrl+R` / `Shift+F10` (`Ctrl+⌥R` / `Alt+Shift+F10` to choose). Supports Gradle, Maven, Shell Script, npm, Python and Compound configurations.
- Hold `⌘` / `Ctrl` over a function or class in the diff to underline it as a link when it has a definition.

## 0.1.0

First public release.

- Change tree with All / Staged / Unstaged scopes, filters and review marks.
- Side-by-side and unified diff with IntelliJ shortcuts (`F7`, `Alt+Left/Right`, `F4`, `⌘B`).
- Git blame from the gutter: right-click **Annotate with Git Blame**, click an annotation to open its commit.
- Hover documentation and definition preview in the diff.
- Lightweight Kotlin/Java navigation with Tree-sitter, no setup required.
- Optional deep analysis with Kotlin LSP and Eclipse JDT LS: background indexing with progress, files you open are prioritized while indexing, live updates as files change, Kotlin standard library resolution, and graceful fallback when a server is not installed.
- IntelliJ-style Dark, Darcula and Light color themes.
