// Runs inside a real VS Code (see scripts/test-desktop.mjs) against the fixture it creates.
import * as vscode from "vscode";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gitUri } from "../src/native/content";

const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
const until = async <T>(fn: () => Promise<T | undefined> | T | undefined, ms = 20000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((r) => setTimeout(r, 200));
  }
};

export async function run() {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === "changes-workbench")!;
  const api = await ext.activate();
  const results: string[] = [];
  const check = async (name: string, fn: () => Promise<void>) => {
    const t = Date.now();
    console.log(`… ${name}`);
    await fn();
    results.push(`✔ ${name} (${Date.now() - t} ms)`);
  };

  await check("changes list submodule files under their folder", async () => {
    const [repo] = await api.repos.all();
    const snap = await repo.read(true);
    const paths = snap.changes.map((c: { path: string }) => c.path).sort();
    assert.deepEqual(snap.submodules, ["libs/core"]);
    assert.ok(paths.includes("src/App.kt"), paths.join());
    assert.ok(paths.includes("libs/core/Core.kt"), paths.join());
    assert.ok(paths.includes("notes.txt"), paths.join());
    const top = await api.changes.getChildren();
    const changes = await api.changes.getChildren(top[0]);
    const labels = changes.map((n: any) => api.changes.getTreeItem(n).label);
    assert.ok(labels.includes("libs/core"), JSON.stringify(labels));
  });

  await check("changed files and their folders are colored in the Explorer", async () => {
    const file = api.explorer.provideFileDecoration(vscode.Uri.file(path.join(root, "src/App.kt")));
    assert.equal((file.color as vscode.ThemeColor).id, "changesWorkbench.status.modified");
    assert.equal(file.propagate, true);
    const sub = api.explorer.provideFileDecoration(vscode.Uri.file(path.join(root, "libs/core/Core.kt")));
    assert.ok(sub, "submodule file decorated");
    const untracked = api.explorer.provideFileDecoration(vscode.Uri.file(path.join(root, "notes.txt")));
    assert.equal((untracked.color as vscode.ThemeColor).id, "changesWorkbench.status.unversioned");
    assert.equal(api.explorer.provideFileDecoration(vscode.Uri.file(path.join(root, "README.md"))), undefined);
  });

  await check("unsaved edits appear as changes", async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(root, "README.md"));
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((e) => e.insert(new vscode.Position(0, 0), "unsaved "));
    const [repo] = await api.repos.all();
    await until(async () => (await repo.read()).changes.find((c: any) => c.path === "README.md" && c.dirty));
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
  });

  await check("HEAD and commit contents are served, inside submodules too", async () => {
    const head = await vscode.workspace.openTextDocument(gitUri({ root, path: "src/App.kt", ref: "HEAD" }));
    assert.equal(head.getText(), "fun main() = println(1)\n");
    const sub = await vscode.workspace.openTextDocument(gitUri({ root, path: "libs/core/Core.kt", ref: "HEAD" }));
    assert.equal(sub.getText(), "object Core\n");
    const link = await vscode.workspace.openTextDocument(gitUri({ root, path: "libs/core", ref: "HEAD" }));
    assert.match(link.getText(), /^Subproject commit [0-9a-f]{40}/);
  });

  await check("a change opens in the native diff and Alt+Right moves to the next file", async () => {
    const top = await api.changes.getChildren();
    const files: any[] = [];
    const walk = async (n: any) => {
      const kids = await api.changes.getChildren(n);
      if (!kids.length && n.kind === "file") files.push(n);
      for (const k of kids) await walk(k);
    };
    await walk(top[0]);
    await vscode.commands.executeCommand("changesWorkbench.changes.open", files[0]);
    await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
    const first = (vscode.window.tabGroups.activeTabGroup.activeTab!.input as vscode.TabInputTextDiff).modified.toString();
    await vscode.commands.executeCommand("changesWorkbench.nextFile");
    await until(() => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      return input instanceof vscode.TabInputTextDiff && input.modified.toString() !== first;
    });
    await vscode.commands.executeCommand("changesWorkbench.changes.showAll");
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  await check("commits page in with their files", async () => {
    const commits = await api.commits.getChildren();
    assert.equal(commits[0].commit.subject, "add app");
    assert.equal(commits.length, 2);
    const files = await api.commits.getChildren(commits[0]);
    assert.deepEqual(files.map((f: any) => f.file.path).sort(), ["src/App.kt"]);
    const item = await api.commits.resolveTreeItem(api.commits.getTreeItem(commits[0]), commits[0]);
    assert.match((item.tooltip as vscode.MarkdownString).value, /Body/);
    await vscode.commands.executeCommand("changesWorkbench.commits.openFile", files[0]);
    await vscode.commands.executeCommand("changesWorkbench.fileHistory", vscode.Uri.file(path.join(root, "src/App.kt")));
    const history = await api.commits.getChildren();
    assert.deepEqual(history.map((n: any) => n.commit.subject), ["add app"]);
  });

  await check("blame names the author per line, and of unsaved lines", async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(root, "src/App.kt"));
    const blame = await api.blame.blame(doc);
    assert.equal(blame.lines[0].local, true);
    const committed = await vscode.workspace.openTextDocument(path.join(root, "README.md"));
    const b2 = await api.blame.blame(committed);
    assert.equal(b2.lines[0].author, "Ana Souza");
    await vscode.window.showTextDocument(committed);
    await vscode.commands.executeCommand("changesWorkbench.toggleBlame");
    await vscode.commands.executeCommand("changesWorkbench.toggleBlame");
    // Close Annotations, as IntelliJ's gutter menu.
    await vscode.commands.executeCommand("changesWorkbench.toggleBlame");
    assert.equal(api.blame.annotated.size, 1);
    await vscode.commands.executeCommand("changesWorkbench.blame.close");
    assert.equal(api.blame.annotated.size, 0);
  });

  await check("run configurations run their Before launch steps first", async () => {
    const apps = await until(async () => {
      const nodes = await api.apps.getChildren();
      return nodes.find((n: any) => n.run?.name === "Hello") && nodes;
    });
    const hello = apps.find((n: any) => n.run?.name === "Hello");
    const steps = await api.apps.getChildren(hello);
    assert.deepEqual(steps.map((s: any) => s.label), ["Run 'Prepare'", "echo main >> out.txt"]);
    await vscode.commands.executeCommand("changesWorkbench.run", hello);
    const out = await until(async () => {
      const text = await fs.readFile(path.join(root, "out.txt"), "utf8").catch(() => "");
      return text.includes("main") && text;
    });
    assert.equal(out, "prepare\nmain\n");
    // The configuration used becomes the selected one and moves up.
    const again = (await api.apps.getChildren()).filter((n: any) => n.kind === "app");
    assert.equal(again[0].run.name, "Hello");
  });

  await check("Debug follows every JVM a Maven run forks, one after the other", async () => {
    // A JDWP client in place of the Java debugger: handshake, resume, and wait for the JVM to end.
    const ports: number[] = [];
    api.apps.connector = {
      ready: async () => true,
      connect: async (_root: string, _label: string, port: number) => {
        ports.push(port);
        const socket = net.connect(port, "127.0.0.1");
        await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
        socket.write("JDWP-Handshake");
        // VirtualMachine.Resume: length 11, id 1, flags 0, command set 1, command 9.
        socket.write(Buffer.from([0, 0, 0, 11, 0, 0, 0, 1, 0, 1, 9]));
        socket.resume();
        const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()).once("error", () => resolve()));
        return { ended, stop: async () => void socket.destroy() };
      },
    };
    const nodes = await until(async () => {
      const all = [...(await api.apps.getChildren())];
      for (const n of [...all]) if (n.kind === "more") all.push(...(await api.apps.getChildren(n)));
      return all.find((n: any) => n.run?.name === "Maven tests") && all;
    });
    const maven = nodes.find((n: any) => n.run?.name === "Maven tests");
    await vscode.commands.executeCommand("changesWorkbench.debug", maven);
    const ran = await until(async () => {
      const text = await fs.readFile(path.join(root, "forks/ran.txt"), "utf8").catch(() => "");
      return text.includes("app") && text;
    }, 60000);
    assert.equal(ran, "core\napp\n");
    assert.equal(ports.length, 2);
    assert.equal(ports[0], ports[1]);
  });

  await check("Maven profiles: listed from the poms, chosen once, passed to the run", async () => {
    const top = await until(async () => {
      const all = await api.apps.getChildren();
      return all.find((n: any) => n.kind === "profiles") && all;
    });
    const node = top.find((n: any) => n.kind === "profiles");
    assert.deepEqual(node.profiles.map((p: any) => p.id), ["ci", "fast"]);
    assert.equal(api.apps.getTreeItem(node).description, "fast");
    await vscode.commands.executeCommand("changesWorkbench.selectProfiles", node, ["ci", "fast"]);
    const maven = top.find((n: any) => n.run?.name === "Maven tests") ?? (await api.apps.getChildren(top.find((n: any) => n.kind === "more"))).find((n: any) => n.run?.name === "Maven tests");
    await fs.rm(path.join(root, "forks/args.txt"), { force: true });
    await vscode.commands.executeCommand("changesWorkbench.run", maven);
    const args = await until(async () => (await fs.readFile(path.join(root, "forks/args.txt"), "utf8").catch(() => "")) || undefined, 60000);
    assert.equal(args.trim(), "test -P ci,fast");
  });

  await check("Maven sync: Maven's own profile list joins the poms' one", async () => {
    await vscode.commands.executeCommand("changesWorkbench.maven.sync");
    const node = await until(async () => {
      const found = (await api.apps.getChildren()).find((n: any) => n.kind === "profiles");
      return found?.profiles.some((p: any) => p.id === "corp-release") && found;
    }, 60000);
    assert.deepEqual(node.profiles.map((p: any) => p.id), ["ci", "corp-release", "fast"]);
    assert.ok((await api.apps.getChildren()).some((n: any) => n.run?.name === "Maven tests" || n.kind === "more"));
  });

  await check("Cmd+click, hover, usages and Search Everywhere in Kotlin", async () => {
    const uri = vscode.Uri.file(path.join(root, "src/Checkout.kt"));
    await vscode.window.showTextDocument(uri);
    const defs = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", uri, new vscode.Position(3, 17));
    assert.ok(defs.some((d) => d.uri.fsPath.endsWith("PriceCalculator.kt") && d.range.start.line === 3), JSON.stringify(defs));
    const local = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", uri, new vscode.Position(4, 14));
    assert.ok(local.some((d) => d.uri.fsPath.endsWith("Checkout.kt") && d.range.start.line === 3), JSON.stringify(local));
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", uri, new vscode.Position(3, 17));
    const text = hovers.flatMap((h) => h.contents.map((c) => (typeof c === "string" ? c : c.value))).join("\n");
    assert.match(text, /class PriceCalculator/);
    const refs = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", uri, new vscode.Position(3, 17));
    assert.equal(refs.length, 3, JSON.stringify(refs));
    // ⌘-click on a declaration's name: the editor sees the cursor on the result and shows the
    // usages instead (editor.gotoLocation.alternativeDefinitionCommand), as Android Studio does.
    const declaration = vscode.Uri.file(path.join(root, "src/shop/PriceCalculator.kt"));
    const own = new vscode.Position(3, 12);
    const self = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", declaration, own);
    assert.ok(self.length === 1 && self[0].range.contains(own), JSON.stringify(self));
    assert.equal(vscode.workspace.getConfiguration("editor.gotoLocation").get("alternativeDefinitionCommand"), "editor.action.goToReferences");
    const usages = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", declaration, own);
    assert.deepEqual(
      usages.map((u) => `${path.basename(u.uri.fsPath)}:${u.range.start.line}`).sort(),
      ["Checkout.kt:0", "Checkout.kt:3"],
    );
    const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>("vscode.executeWorkspaceSymbolProvider", "PriCal");
    assert.equal(symbols[0]?.name, "PriceCalculator");
  });

  await check("⌘-click opens library sources from Gradle's cache", async () => {
    const uri = vscode.Uri.file(path.join(root, "src/Screen.kt"));
    await vscode.window.showTextDocument(uri);
    const cls = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", uri, new vscode.Position(2, 16));
    assert.equal(cls[0]?.uri.scheme, "cwlib", JSON.stringify(cls));
    assert.equal(cls[0].range.start.line, 3);
    const member = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeDefinitionProvider", uri, new vscode.Position(2, 27));
    assert.equal(member[0]?.range.start.line, 4, JSON.stringify(member));
    const doc = await vscode.workspace.openTextDocument(cls[0].uri);
    assert.equal(doc.languageId, "kotlin");
    assert.match(doc.getText(), /class Button/);
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", uri, new vscode.Position(2, 16));
    const text = hovers.flatMap((h) => h.contents.map((c) => (typeof c === "string" ? c : c.value))).join("\n");
    assert.match(text, /Presses/);
  });

  await check("Logcat opens in the panel for a device, tagged by app", async () => {
    api.devices.setAdb(process.env.CW_FAKE_ADB);
    api.devices.start();
    const phone = await until(() => api.devices.online()[0]);
    assert.equal(phone.serial, "R58M123");
    // Each device row opens Logcat in the bottom panel.
    await vscode.commands.executeCommand("changesWorkbench.devices.logcat", phone);
    const logcat = api.logcat as any;
    await until(() => logcat.ready);
    assert.equal(logcat.serial, "R58M123");
    // The view is drawn by its script, which then received the lines with their app.
    const sent: any[] = [];
    const post = logcat.post.bind(logcat);
    logcat.post = (m: any) => (sent.push(m), post(m));
    logcat.follow("R58M123", true);
    const lines = await until(() => sent.filter((m) => m.type === "lines").flatMap((m) => m.lines).find((l: any) => l[4] === "AndroidRuntime" && l[6]) && sent);
    const crash = lines.filter((m: any) => m.type === "lines").flatMap((m: any) => m.lines).find((l: any) => l[4] === "AndroidRuntime");
    assert.equal(crash[6], "com.shop.app");
    // A stack frame opens the project's file at its line.
    await logcat.openFrame("\tat com.shop.Checkout.pay(Checkout.kt:5)");
    await until(() => vscode.window.activeTextEditor?.document.fileName.endsWith("Checkout.kt") && vscode.window.activeTextEditor.selection.active.line === 4);
  });

  await check("Network lists the app's HTTP calls from OkHttp's log", async () => {
    const phone = api.devices.online()[0];
    await vscode.commands.executeCommand("changesWorkbench.devices.network", phone);
    const network = api.network as any;
    await until(() => network.ready);
    const call = await until(() => [...network.calls.values()].find((e: any) => e.done));
    assert.equal(call.url, "https://api.shop.dev/items");
    assert.equal(call.status, 200);
    assert.equal(call.ms, 90);
    assert.equal(call.responseBody, '{"items":[1,2]}');
    assert.equal(call.pkg, "com.shop.app");
    await network.message({ type: "curl", id: call.id });
    assert.equal(await vscode.env.clipboard.readText(), "curl 'https://api.shop.dev/items'");
  });

  await check("a merge stops on conflicts: the wand, the merge window, Mark as Resolved, Conclude", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_EDITOR: "true" } });
    const write = (name: string, text: string) => fs.writeFile(path.join(root, "merge", name), text);
    git("config", "user.name", "Ana Souza");
    git("config", "user.email", "ana@example.test");
    await fs.mkdir(path.join(root, "merge"), { recursive: true });
    await write("Simple.kt", "import a.A\n\nfun f() = call(a, b)\n");
    await write("Hard.kt", "fun g() = keep(a, b)\n// stays\nval x = 1\n");
    git("add", "merge");
    git("commit", "-m", "merge base");
    git("checkout", "-b", "side");
    await write("Simple.kt", "import a.A\nimport b.B\n\nfun f() = call(a, y)\n");
    await write("Hard.kt", "fun g() = keep(a, y)\n// stays\nval x = 3\n");
    git("commit", "-m", "side", "--", "merge");
    git("checkout", "main");
    await write("Simple.kt", "import a.A\nimport c.C\n\nfun f() = call(x, b)\n");
    await write("Hard.kt", "fun g() = keep(x, b)\n// stays\nval x = 2\n");
    git("commit", "-m", "main", "--", "merge");
    assert.throws(() => git("merge", "--no-edit", "side"));
    const [repo] = await api.repos.all();
    const snap = await repo.read(true);
    assert.equal(snap.operation, "merge");
    // Conflicts come first in Changes.
    const top = await api.changes.getChildren();
    const first = api.changes.getTreeItem(top[0]);
    assert.equal(first.label, "Merge Conflicts");
    assert.equal(first.contextValue, "conflicts.merge.open");
    // The wand resolves the file whose conflicts are all simple and stages it.
    void vscode.commands.executeCommand("changesWorkbench.conflicts.resolveSimple", { repo });
    await until(async () => !(await repo.read(true)).changes.some((c: any) => c.path === "merge/Simple.kt" && c.status === "U"));
    assert.equal(await fs.readFile(path.join(root, "merge/Simple.kt"), "utf8"), "import a.A\nimport b.B\nimport c.C\n\nfun f() = call(x, y)\n");
    // The merge window for the other one, with the wand in its title bar.
    const change = (await repo.read(true)).changes.find((c: any) => c.path === "merge/Hard.kt");
    assert.equal(change.status, "U");
    await vscode.commands.executeCommand("changesWorkbench.conflicts.merge", { repo, change });
    const tab = await until(() => {
      const t = vscode.window.tabGroups.activeTabGroup.activeTab;
      return (t?.input as any)?.result ? t : undefined;
    });
    assert.equal(((tab!.input as any).result as vscode.Uri).fsPath, path.join(root, "merge/Hard.kt"));
    void vscode.commands.executeCommand("changesWorkbench.conflicts.resolveSimple");
    const doc = await vscode.workspace.openTextDocument(path.join(root, "merge/Hard.kt"));
    await until(() => doc.getText().includes("keep(x, y)")).catch((e) => {
      console.log("  result was:\n" + doc.getText());
      throw e;
    });
    assert.doesNotMatch(doc.getText(), /val x = [23]\n[\s\S]*val x = /);
    void vscode.commands.executeCommand("changesWorkbench.conflicts.markResolved");
    await until(async () => !(await repo.read(true)).changes.some((c: any) => c.status === "U"));
    const done = await api.changes.getChildren();
    assert.equal(api.changes.getTreeItem(done[0]).contextValue, "conflicts.merge.done");
    void vscode.commands.executeCommand("changesWorkbench.git.conclude", { repo });
    await until(async () => !(await repo.read(true)).operation);
    assert.match(git("log", "-1", "--format=%s"), /Merge branch 'side'/);
  });

  await check("Update Project fetches and merges the tracked branch", async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    const remote = path.join(root, "..", "remote.git");
    const other = path.join(root, "..", "other");
    git(root, "clone", "--quiet", "--bare", "--no-recurse-submodules", root, remote);
    git(root, "remote", "add", "origin", remote);
    git(root, "fetch", "--quiet", "origin");
    git(root, "branch", "--set-upstream-to=origin/main");
    git(path.dirname(root), "clone", "--quiet", remote, other);
    await fs.writeFile(path.join(other, "Incoming.kt"), "object Incoming\n");
    git(other, "add", ".");
    git(other, "-c", "user.name=Other", "-c", "user.email=other@example.com", "commit", "-m", "incoming");
    git(other, "push", "--quiet");
    git(root, "fetch", "--quiet", "origin");
    const [repo] = await api.repos.all();
    // The status bar's Pull shows the incoming commit.
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(root, "README.md")));
    await api.vcs.showCounts();
    assert.equal(api.vcs.pullStatus.text, "$(arrow-down) 1");
    // Pull and Push sit right after the branch (SCM's items are at 10000), Git's own sync is hidden.
    assert.ok(api.vcs.pullStatus.priority > 9999 && api.vcs.pullStatus.priority < 10000);
    assert.equal(vscode.workspace.getConfiguration("git").get("enableStatusBarSync"), false);
    const before = (await repo.read(true)).head;
    void vscode.commands.executeCommand("changesWorkbench.git.update");
    await until(async () => (await repo.read(true)).head !== before && (await fs.stat(path.join(root, "Incoming.kt")).catch(() => undefined)), 60000);
    // Local changes were stashed and put back.
    assert.ok((await repo.read(true)).changes.some((c: any) => c.path === "src/App.kt"));
    await until(async () => (await api.vcs.showCounts(), api.vcs.pullStatus.text === "$(arrow-down)"));
  });

  await fs.writeFile(path.join(root, "..", "desktop-results.txt"), results.join("\n") + "\n");
}
