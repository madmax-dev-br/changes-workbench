# Changes Workbench

An IntelliJ-style workbench for VS Code and Cursor, built only from native editor UI: a **Workbench** icon in the activity bar with **Changes**, **Commits**, **Apps** and **Devices**, VS Code's own diff editor, Git blame in the editor, and Run / Debug / Build for IntelliJ run configurations and Android apps.

It ships without a webview: nothing reloads when you switch views, Git is read only when a view is open and something changed, and what was read last is kept so views fill instantly on the next start.

## Changes

- Every changed file, compared with `HEAD`, unsaved edits included. Folders are compacted like IntelliJ (`app/src/main`), **unversioned files** are a group of their own, and every initialized submodule from `.gitmodules` (nested ones too) is a folder with its own changes; a submodule moved to another commit lists a **Submodule commit** entry.
- Click a file for the native diff; the right side is the real file, so you can edit it and use the diff editor's **Revert Block** arrows. `Alt+→` / `Alt+←` (or the arrows in the diff's title bar) go to the next and previous file, `F7` / `⇧F7` to the next and previous change.
- Changed and unversioned files are colored with Android Studio's colors (blue modified, green added, brown-red unversioned, red conflicts, gray deleted; Darcula shades on dark themes, IntelliJ Light shades on light ones; override `changesWorkbench.status.*` in `workbench.colorCustomizations`) in the Explorer and editor tabs, and so are the folders that contain them, submodules included (`changesWorkbench.explorerColors`). With VS Code's Git extension on, it keeps its letters and the workbench adds only the colors.
- **Show All Changes in One Diff** opens every change, or a folder's, in one scrolling multi-file diff. Toggle tree or list from the view's title bar.

## Update, Merge and conflicts

- **Update Project** (`⌘T` / `Ctrl+T`, or the ⬇ arrow in Changes' title bar) fetches, then merges the tracked branch into every repository, or rebases onto it (`changesWorkbench.git.updateMethod`). Local changes are stashed and put back, submodules moved by the update are checked out, and **View Changes** opens what came in as one multi-file diff. A notification says how many commits came in, or that everything is up to date.
- **Pull** (`↓`) and **Push** (`↑`) sit in the status bar right after the branch, with the incoming and outgoing commit counts of the active repository. Git's own sync button beside the branch is hidden (`git.enableStatusBarSync` turns it back on).
- **Push…** (`⇧⌘K` / `Ctrl+Shift+K`) lists the outgoing commits before pushing, and sets the upstream of a new branch. **Fetch** and **Merge…** (a local or remote branch into the current one) are in the title bar's `…` menu.
- When a merge, update, rebase or cherry-pick stops, **Merge Conflicts** comes first in Changes. Click a file for the **merge window**: VS Code's three-way merge editor with yours on the left, theirs on the right (named after the branches, or the upstream and your commit in a rebase) and the result below. **Accept Yours** and **Accept Theirs** take one side for the whole file; files deleted on one side ask which side to keep.
- **Resolve Simple Conflicts** (the wand ✨), as in Android Studio: changes to different words of the same lines are merged, imports added on both sides are joined, and sides that differ only in whitespace take yours. In the merge window's title bar it fills in the conflicts it can and leaves the rest to you; on the Merge Conflicts group it resolves and stages every file whose conflicts are all simple.
- **Mark as Resolved** (✓ in the merge window) saves and stages the file and moves to the next one. When none is left, **Conclude Merge** (or **Continue Rebase**) commits, and **Abort** goes back to before it started.

## Commits

- The log of the current branch, 150 commits at a time (**Load more commits…**), with branch and tag labels, author and date. Hover a commit for its full message; expand it for its files and click one for its diff (`Alt+→` / `Alt+←` move between them).
- **Filter** by message text and `@author`, or type a hash to open that commit. **Show Branch…** shows another branch, a tag or all branches; **Choose Repository…** shows a submodule's log.
- **Show File History** (editor tab, explorer, Changes or Commits context menu) lists the commits of one file, following renames. From a commit's file: open it at that revision, compare it with the local file, or open the current file.
- **Show Commit Changes** opens a whole commit in the multi-file diff.

## Git blame

- The author and date of the line under the cursor appear at the end of it and in the status bar (turn off with `changesWorkbench.blame.currentLine`); click the status bar to open that commit.
- **Annotate with Git Blame** (right-click the line numbers, or the editor) shows date and author beside every line, tinted by age; hover for the commit and **Show commit**. Unsaved and uncommitted lines show as such. Works in submodules and on files opened at a revision. **Close Annotations** (line numbers or editor menu, the ✕ in the editor title bar, or the hover) closes it; the hover's **Hide Line Blame** turns off the line's author.

## Apps: run configurations

- IntelliJ run configurations from `.run/*.run.xml`, `.idea/runConfigurations/*.xml` and `.idea/workspace.xml` (also of Gradle builds in subfolders), plus every Android app module, as Android Studio creates one.
- The ones you use most, and most recently, come first: the first 6 are listed (`changesWorkbench.apps.visible`) and the rest are under **More**. **Filter** narrows the list; the search button (or `Ctrl+⌥R` / `Alt+Shift+F10`) searches all of them and can run or debug directly.
- **Before launch** steps run in order, as in IntelliJ, and stop at the first failure: Gradle tasks, Maven goals, npm scripts and **Run another configuration** (with its own steps). Steps only IntelliJ can run are listed as skipped in the terminal. Expand a configuration to see every step and the exact command.
- ▶ Run, 🐞 Debug and 🔨 Build on each item, the selected one in the status bar (`Ctrl+R` / `Shift+F10` run, `Ctrl+D` / `Shift+F9` debug, `⌘F9` / `Ctrl+F9` build, `⌘F2` / `Ctrl+F2` stop). Each runs in its own terminal; running again stops the previous run first.
- Gradle (`gradlew` when present), Maven (`mvnw`), Shell Script, npm/yarn/pnpm, Python and Compound configurations run with their working directory and environment. **Application**, **Kotlin** and **Spring Boot** configurations run their main class on the module's runtime classpath through Gradle (or `mvn exec:java`).
- Android apps install and launch the chosen build variant on the chosen device. As in Android Studio's Build Variants, each app module has its variant (`debug`, `release`, `staging`, or flavor × build type), shown in the status bar beside ▶; click it, or **Select Build Variant…** on the app, to change what Run, Debug and Build compile. They run the project's own tasks, as Android Studio does: `./gradlew :app:install<Variant>`, then adb launches the variant's application ID. Variants without a signing config can be built but not installed.
- **Maven profiles**: listed from the project's `pom.xml` files and `~/.m2/settings.xml` under **Maven Profiles** in Run Configurations and in the status bar for Maven configurations. Run, Debug and Build pass the checked ones with `-P`, as IntelliJ does; a configuration's own profiles win. **Sync Maven Projects** (⟳) reloads modules and `.run` files and asks Maven for every profile, inherited ones included.
- **Sync Project with Gradle Files** ($(sync) in the status bar and in Run Configurations): configures every Gradle build and generates the sources of each Android app's variant (`:app:generate<Variant>Sources`), then reads the configurations and build variants again.

## Debug

- **Debug** starts the configuration ready for the debugger and attaches VS Code's Java debugger: Android apps are installed, started waiting for the debugger (so `onCreate` breakpoints hit) and attached on the selected device; Application/Kotlin configurations start their JVM listening on a free port; Gradle `run`/`test` tasks use `--debug-jvm`.
- Maven runs with the Maven Android Studio would use: the wrapper, else the project's Maven home (`.idea/workspace.xml`), `mvn` from your login shell, `MAVEN_HOME`, SDKMAN or Homebrew, and last the Maven bundled with Android Studio or IntelliJ IDEA (`changesWorkbench.maven.home` overrides it). The project's Maven settings are passed on: settings.xml, the local repository, offline mode, threads, skip tests, runner properties, VM options and environment.
- Maven configurations debug where their code runs, as in IntelliJ: `spring-boot:run` and `quarkus:dev` debug the app Maven forks, goals that run tests (`test`, `package`, `install`…) debug the test JVMs, and the rest (`exec:java`, plugins) debug Maven itself. When a run starts several JVMs one after the other, such as the tests of each module, the debugger attaches to each in turn. Stopping the debugger stops the run.
- **Attach Debugger to Process…** (`⌥⇧F5` / `Ctrl+Alt+F5`) attaches to debuggable apps on any device, local JVMs started with a JDWP agent, or any `host:port`.
- It uses Microsoft's **Debugger for Java** with Red Hat's **Language Support for Java**, and offers to install them. Breakpoints bind in Java files; that debugger does not bind breakpoints in Kotlin files.

## Devices

- Phones and emulators connected through adb, live (one `adb track-devices` process, no polling), with model and Android version, and the emulators you have created, ready to start. The selected device is in the status bar; click it to switch. Each device's **Logcat** button opens it in the bottom panel.

## Logcat

Android Studio's Logcat in the bottom panel: pick the device at the top, filter with the same query (`package:mine` for your apps, `package:com.app`, `tag:OkHttp`, `-tag:Choreographer`, `level:WARN`, `is:crash`, `is:stacktrace`, text or `/regex/`), and click a stack frame (`Checkout.kt:42`) to open the file at that line. Lines are tagged with the app that wrote them, colored by level, and only the visible rows are drawn, so long sessions stay fast. Pause, soft-wrap, clear (also on the device) and restart are on the toolbar; it resumes by itself when the device comes back.

## Network

The HTTP calls of your app, next to Logcat in the bottom panel (or the 🌐 button on a device): method, path and host, status, duration, size and app, with each call's headers and bodies (JSON pretty-printed), **Open in Editor**, and **Copy as cURL**. Filter by URL, method, status (`404`, `5xx`) or text in the bodies; **My apps** keeps only this project's apps.

It reads what OkHttp's `HttpLoggingInterceptor` writes to Logcat (Retrofit included), so the app needs nothing else and no proxy or certificate is involved; calls running at the same time are told apart by thread. Level `BODY` shows headers and bodies, `HEADERS` and `BASIC` less. When no call appears, the view shows the two lines to add to the debug `OkHttpClient`.
- Shown when the project has an Android app. Uses the adb of the project's SDK (`local.properties`), `ANDROID_HOME`, or the default SDK location.

## Navigation (Kotlin and Java, no setup)

- **⌘-click / `⌘B`** goes to the definition; hovering shows its signature and documentation; **Find Usages** (`⌥F7`) lists the uses in code (not in comments or strings), and ⌘-click on a declaration's own name shows its usages, as in Android Studio. Enum entries, nested types (`Build.VERSION.SDK_INT`) and names written with their package navigate too. No language server, Java runtime or project import is needed: the file is parsed with Tree-sitter on the first use, and imports, packages and scopes pick the right declaration from the declaration index, in milliseconds.
- **Member calls follow the receiver's type**, as in Android Studio: `repo.load()`, `binding.list.adapter`, `this.x`, `super.onCreate()` go to the member of that class or of its superclasses, and extension functions are found by their receiver. A **named argument** (`Text(text = …)`) goes to the parameter. When a name has no declaration you can reach, nothing false is offered.
- **Libraries and the Android SDK open in their sources**: Compose, AndroidX, Kotlin's standard library, coroutines, OkHttp… The jars Gradle already downloaded say which library holds a class; its sources jar comes from Gradle's cache or is downloaded once from Google Maven or Maven Central and kept (`changesWorkbench.navigation.downloadSources`). JDK classes open from the JDK's `src.zip`. Libraries without published sources (Play Services, closed SDKs) open decompiled, with `javap`. Android classes need the SDK's sources: the first ⌘-click on one offers to install them with the SDK Manager. Inside a library source, ⌘-click and hover keep working.
- **Search Everywhere** (`Shift` `Shift`): classes, functions and files with camel-hump matching (`PriCal` finds `PriceCalculator`); `Tab` or the buttons switch between **All**, **Classes**, **Files** and **Symbols**. **Go to Class** is `⌘O` / `Ctrl+N`, **Go to Symbol** `⌘⌥O` / `Ctrl+Alt+Shift+N`; VS Code's own `#` symbol search uses the same index.
- The declaration index is built on demand, the first time you search, with one ripgrep pass (about a quarter of a second for 100,000 declarations), saved to disk, and kept current file by file as files change. **Rebuild Declaration Index** starts it over.
- `changesWorkbench.navigation`: `on` (default), `auto` to leave a language to its language server when one is active, or `off`.

## Shortcuts

IntelliJ shortcuts are on by default (`changesWorkbench.intellijKeymap`): `⌘9` / `Alt+9` Changes, `⌘T` Update Project, `⇧⌘K` Push, `⌘B` go to definition, `⌘⌥L` format, `⇧F6` rename, `⌥Enter` quick fix, `⌘D` duplicate line, `⌘E` recent files, `Shift Shift` search, and the run and debug keys above.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `changesWorkbench.blame.currentLine` | `true` | Blame of the current line at its end and in the status bar. |
| `changesWorkbench.apps.visible` | `6` | Configurations listed before **More**. |
| `changesWorkbench.intellijKeymap` | `true` | IntelliJ shortcuts. |
| `changesWorkbench.explorerColors` | `true` | Changed files and their folders colored in the Explorer. |
| `changesWorkbench.navigation` | `on` | Kotlin/Java navigation: `on`, `auto`, `off`. |
| `changesWorkbench.navigation.downloadSources` | `true` | Download library sources on first use, as Android Studio does. |
| `changesWorkbench.git.updateMethod` | `merge` | Update Project merges the tracked branch, or rebases onto it. |

## Privacy and limits

Everything runs locally with your Git, Gradle, Maven and adb. The only network requests are library sources downloads (Google Maven, Maven Central), which can be turned off. The workbench never stages, commits or pushes. Run configurations run commands from your repository, as IntelliJ would.
