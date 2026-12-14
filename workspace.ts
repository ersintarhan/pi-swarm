import { execFile } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { Member } from "./board.ts";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await run("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout;

export async function workingCopy(cwd: string, name: string) {
  const source = await realpath(cwd);
  const root = await git(source, "rev-parse", "--show-toplevel").then(
    (s) => s.trimEnd(),
    () => "",
  );
  const dest = await mkdtemp(join(await realpath(tmpdir()), "pi-swarm-"));
  let branch: string | undefined;
  try {
    if (!root) {
      let count = 0,
        size = 0;
      await cp(source, dest, {
        recursive: true,
        verbatimSymlinks: true,
        filter: async (path) => {
          const stat = await lstat(path);
          if (++count > 100000 || (size += stat.size) > 4 * 1024 ** 3)
            throw new Error("Copy exceeds 100,000 entries or 4 GiB");
          return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
        },
      });
      return { cwd: dest };
    }
    const id = `swarm-${name}-${dest.slice(-6)}`;
    await git(root, "worktree", "add", "--no-checkout", "-b", id, dest, "HEAD");
    branch = id;
    // Seed the index separately so staged and unstaged edits stay distinct.
    const tree = (await git(root, "write-tree")).trim();
    await git(dest, "read-tree", tree);
    const files = await git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard");
    for (const file of files.split("\0")) {
      if (!file) continue;
      const path = join(root, file);
      const stat = await lstat(path).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      if (!stat || !(stat.isFile() || stat.isSymbolicLink())) continue;
      // A tracked directory may have been replaced by a symlink in the dirty tree.
      if ((await realpath(dirname(path))) !== dirname(path)) throw new Error("Unsafe symlink in copy");
      const target = join(dest, file);
      await mkdir(dirname(target), { recursive: true });
      await cp(path, target, { verbatimSymlinks: true, force: false, errorOnExist: true });
    }
    const copy = join(dest, relative(root, source));
    await mkdir(copy, { recursive: true });
    return { cwd: copy, branch };
  } catch (e) {
    if (branch) {
      await git(root, "worktree", "remove", "--force", dest);
      await git(root, "branch", "-d", branch);
    } else await rm(dest, { recursive: true, force: true });
    throw e;
  }
}

// Never force-remove user changes or delete a path supplied by a resumed session.
export async function cleanCopy(member: Pick<Member, "name" | "cwd" | "branch">, source: string) {
  if (!member.branch) return;
  const root = (await git(member.cwd, "rev-parse", "--show-toplevel")).trimEnd();
  if (
    dirname(root) !== (await realpath(tmpdir())) ||
    !basename(root).startsWith("pi-swarm-") ||
    member.branch !== `swarm-${member.name}-${root.slice(-6)}` ||
    (await git(root, "branch", "--show-current")).trim() !== member.branch
  )
    return;
  if ((await git(root, "status", "--porcelain", "--ignored")).length) return `Kept non-empty changes in ${root}`;
  await git(source, "worktree", "remove", root);
  return `Removed clean worktree; retained branch ${member.branch}`;
}
