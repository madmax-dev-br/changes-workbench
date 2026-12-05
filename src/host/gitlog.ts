import path from "node:path";
/** A commit as the log lists it. */
export interface Commit {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  /** Author time, Unix seconds. */
  time: number;
  /** Branches and tags pointing at it, as `git log --decorate` names them. */
  refs: string[];
  subject: string;
}
/** A file a commit changed, relative to its repository. */
export interface CommitFile {
  path: string;
  oldPath?: string;
  status: "A" | "M" | "D" | "R" | "C" | "T" | "U";
}

const FIELD = "\x1f";
const RECORD = "\x1e";
/** `git log` format read by `parseLog`. */
export const LOG_FORMAT = ["%H", "%P", "%an", "%ae", "%at", "%D", "%s"].join(
  "%x1f",
) + "%x1e";

export function parseLog(output: string): Commit[] {
  return output
    .split(RECORD)
    .map((r) => r.replace(/^\s+/, ""))
    .filter(Boolean)
    .flatMap((record) => {
      const [sha, parents, author, email, time, refs, subject] =
        record.split(FIELD);
      if (!/^[0-9a-f]{40,64}$/.test(sha ?? "")) return [];
      return [
        {
          sha,
          parents: parents ? parents.split(" ").filter(Boolean) : [],
          author,
          email,
          time: Number(time) || 0,
          refs: refs
            ? refs
                .split(", ")
                .map((r) => r.replace(/^HEAD -> /, "").replace(/^tag: /, "🏷 "))
                .filter((r) => r && r !== "HEAD")
            : [],
          subject: subject ?? "",
        },
      ];
    });
}

/** `git diff-tree -z --name-status -M` output. */
export function parseNameStatus(output: string): CommitFile[] {
  const fields = output.split("\0");
  const files: CommitFile[] = [];
  for (let i = 0; i < fields.length; i++) {
    const code = fields[i];
    if (!code || !/^[AMDRCTUX]/.test(code)) continue;
    const status = code[0] as CommitFile["status"];
    if (status === "R" || status === "C") {
      const oldPath = fields[++i];
      const path = fields[++i];
      if (path) files.push({ path, oldPath, status });
    } else {
      const path = fields[++i];
      if (path) files.push({ path, status });
    }
  }
  return files;
}

/** Arguments that list the files of a commit, compared with its first parent. */
export function commitFilesArgs(commit: Pick<Commit, "sha" | "parents">) {
  return commit.parents.length
    ? ["diff-tree", "-r", "-z", "-M", "--name-status", commit.parents[0], commit.sha]
    : ["diff-tree", "--root", "-r", "-z", "-M", "--name-status", commit.sha];
}

/** A short ref list for a tree description: `main, origin/main`. */
export const refLabel = (refs: string[]) =>
  refs.length ? `[${refs.slice(0, 3).join(", ")}${refs.length > 3 ? ", …" : ""}] ` : "";

/** The repository (outer or submodule) that owns `file`, and the path inside it. */
export function route(
  root: string,
  file: string,
  submodules: string[],
): { dir: string; file: string; gitlink: boolean } {
  const sub = submodules
    .filter((s) => file.startsWith(`${s}/`) || file === s)
    .sort((a, b) => b.length - a.length)[0];
  if (!sub || sub === file) return { dir: root, file, gitlink: sub === file };
  const inner = route(path.join(root, sub), file.slice(sub.length + 1), []);
  return { ...inner, gitlink: false };
}

