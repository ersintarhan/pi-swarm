import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir, uptime } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await run("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, maxBuffer: 32 * 1024 * 1024 })).stdout;

/** On disk rather than in the temp directory, which is often in memory and lost with the power. */
export function copiesRoot() {
  const state = process.env.XDG_STATE_HOME;
  return join(state && isAbsolute(state) ? state : join(homedir(), ".local", "state"), "pi-swarm", "worktrees");
}

// Kept beside each copy, so cleanup never depends on a path taken from a session file.
type Owner = { source: string; branch?: string; pid: number; time: number };
const ownerFile = (dest: string) => `${dest}.json`;
async function saveOwner(dest: string, owner: Omit<Owner, "pid" | "time">) {
  // Another session may read this at any moment, so never leave it half written.
  const draft = `${ownerFile(dest)}.${process.pid}.tmp`;
  await writeFile(draft, JSON.stringify({ ...owner, pid: process.pid, time: Date.now() }), { mode: 0o600 });
  await rename(draft, ownerFile(dest));
}

async function readOwner(dest: string): Promise<Owner | undefined> {
  try {
    const owner = JSON.parse(await readFile(ownerFile(dest), "utf8")) as Partial<Owner>;
    if (typeof owner.source === "string" && Number.isInteger(owner.pid) && typeof owner.time === "number") return owner as Owner;
  } catch {}
}

function inUse({ pid, time }: Owner) {
  // Process IDs start over after a reboot.
  if (time < Date.now() - uptime() * 1000) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The copy that contains cwd: <root>/<repo>/<copy>. Undefined for paths Swarm doesn't manage. */
async function managedCopy(cwd: string) {
  const root = await realpath(copiesRoot()).catch(() => copiesRoot());
  const parts = relative(root, cwd).split(sep);
  if (parts.length < 2 || parts[0] === ".." || isAbsolute(parts[0])) return;
  return join(root, parts[0], parts[1]);
}

export async function workingCopy(cwd: string, name: string) {
  const source = await realpath(cwd);
  const root = await git(source, "rev-parse", "--show-toplevel").then(
    (s) => s.trimEnd(),
    () => "",
  );
  const project = root || source;
  const id = `swarm-${name}-${randomBytes(3).toString("hex")}`;
  const hash = createHash("sha256").update(project).digest("hex").slice(0, 6);
  const parent = join(copiesRoot(), `${basename(project)}-${hash}`);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dest = join(await realpath(parent), id);
  let branch: string | undefined;
  try {
    // Claim the copy first, so another session's cleanup can't see it half made.
    await saveOwner(dest, { source: project, branch: root ? id : undefined });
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
    await rm(ownerFile(dest), { force: true });
    throw e;
  }
}

/**
 * Removes a copy only when nothing would be lost: no uncommitted or untracked files, and its commit is on a branch.
 * Ignored files such as build output don't count. The branch goes too once it is merged.
 */
export async function removeCopy(cwd: string): Promise<{ removed: boolean; note: string } | undefined> {
  const dest = await managedCopy(cwd);
  const owner = dest && await readOwner(dest);
  if (!dest || !owner) return;
  const kept = (reason: string) => ({ removed: false, note: `Kept ${dest}: ${reason}` });
  const { source, branch } = owner;
  if (existsSync(dest)) {
    if (!branch) return kept("not a Git repository, so its changes can't be checked");
    try {
      const root = (await git(dest, "rev-parse", "--show-toplevel")).trimEnd();
      // Without its .git file, Git would answer for a repository further up.
      if (root !== dest) return kept("not a Git worktree");
      if ((await git(dest, "status", "--porcelain", "--untracked-files=all")).length) return kept("uncommitted changes");
      if (!(await git(dest, "for-each-ref", "--count=1", "--contains", "HEAD", "refs/heads", "refs/remotes")).length)
        return kept("commits that are on no branch");
      // Without --force, Git checks for changes once more.
      await git(source, "worktree", "remove", dest);
    } catch (e) {
      return kept(e instanceof Error ? e.message.trim() : String(e));
    }
  }
  let note = "Removed the working copy";
  if (branch) {
    await git(source, "worktree", "prune").catch(() => {});
    const merged = await git(source, "branch", "-d", branch).then(() => true, () => false);
    note = merged ? `Removed the clean worktree and merged branch ${branch}` : `Removed clean worktree; retained branch ${branch}`;
  }
  await rm(ownerFile(dest), { force: true });
  await rmdir(dirname(dest)).catch(() => {}); // Only succeeds after the last copy of this repository.
  return { removed: true, note };
}

/** Removes finished copies that ended sessions left behind and returns why the others were kept. */
export async function sweepCopies() {
  const kept: string[] = [];
  const root = await realpath(copiesRoot()).catch(() => undefined);
  if (!root) return kept;
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = join(root, project.name);
    for (const file of await readdir(dir).catch(() => [])) {
      if (!file.endsWith(".json")) continue;
      const dest = join(dir, file.slice(0, -5));
      const owner = await readOwner(dest);
      if (!owner || inUse(owner)) continue;
      const result = await removeCopy(dest);
      if (result && !result.removed) kept.push(result.note);
    }
  }
  return kept;
}

/** Marks a resumed session's copy as in use. */
export async function claimCopy(cwd: string) {
  const dest = await managedCopy(cwd);
  const owner = dest && await readOwner(dest);
  if (dest && owner) await saveOwner(dest, { source: owner.source, branch: owner.branch });
}

/** Brings back a clean worktree that was removed after its session ended. Returns whether it had to. */
export async function reviveCopy(cwd: string, branch: string, source: string) {
  if (existsSync(cwd)) return false;
  const dest = await managedCopy(cwd);
  if (!dest || basename(dest) !== branch) return false;
  const root = (await git(source, "rev-parse", "--show-toplevel")).trimEnd();
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  await saveOwner(dest, { source: root, branch });
  await git(root, "worktree", "prune");
  const exists = await git(root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);
  // A merged branch was deleted with its worktree; its work is in the current commit.
  await git(root, "worktree", "add", ...(exists ? [dest, branch] : ["-b", branch, dest, "HEAD"]));
  await mkdir(cwd, { recursive: true });
  return true;
}
