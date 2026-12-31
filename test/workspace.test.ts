import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Swarm } from "../swarm.ts";
import { claimCopy, copiesRoot, removeCopy, reviveCopy, sweepCopies, workingCopy } from "../workspace.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.org",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgSign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  );

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "swarm-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Git copies keep staged, unstaged, untracked and deleted files distinct; cleanup refuses dirty worktrees", async (t) => {
  const src = await temp(t);
  git(src, "init", "-q");
  await writeFile(join(src, "file"), "base");
  await writeFile(join(src, "remove"), "remove");
  git(src, "add", ".");
  git(src, "commit", "-qm", "base");
  await writeFile(join(src, "file"), "staged");
  git(src, "add", "file");
  await writeFile(join(src, "file"), "unstaged");
  await rm(join(src, "remove"));
  await writeFile(join(src, "untracked"), "new");
  await symlink("file", join(src, "link"));
  const before = git(src, "status", "--porcelain");
  const copy = await workingCopy(src, "docs");
  t.after(() => rm(copy.cwd, { recursive: true, force: true }));
  assert.equal(git(copy.cwd, "status", "--porcelain"), before);
  assert.equal(git(copy.cwd, "show", ":file"), "staged");
  assert.equal(await readFile(join(copy.cwd, "link"), "utf8"), "unstaged");
  await writeFile(join(copy.cwd, "file"), "changed");
  assert.equal(await readFile(join(src, "file"), "utf8"), "unstaged");
  assert.match((await removeCopy(copy.cwd))?.note ?? "", /Kept.*uncommitted/);
  git(copy.cwd, "add", ".");
  git(copy.cwd, "commit", "-qm", "land");
  assert.match((await removeCopy(copy.cwd))?.note ?? "", /Removed.*retained branch/);
  assert.equal(git(src, "status", "--porcelain"), before);
  assert.equal(git(src, "show", `${copy.branch}:file`), "changed");
});

test("non-Git folders are copied without writing through to the original", async (t) => {
  const src = await temp(t);
  await writeFile(join(src, "file"), "original");
  const copy = await workingCopy(src, "docs");
  t.after(() => rm(copy.cwd, { recursive: true, force: true }));
  await writeFile(join(copy.cwd, "file"), "changed");
  assert.equal(await readFile(join(src, "file"), "utf8"), "original");
  assert.equal((await removeCopy(copy.cwd))?.removed, false);
  assert.ok(existsSync(join(copy.cwd, "file")));
});

async function repo(t: TestContext) {
  const src = await temp(t);
  git(src, "init", "-q");
  await writeFile(join(src, ".gitignore"), "bin/\n");
  await writeFile(join(src, "file"), "base");
  git(src, "add", ".");
  git(src, "commit", "-qm", "base");
  const copy = async (name: string) => {
    const made = await workingCopy(src, name);
    t.after(() => rm(made.cwd, { recursive: true, force: true }));
    return { cwd: made.cwd, branch: made.branch! };
  };
  const branches = () => git(src, "branch", "--list", "swarm-*", "--format=%(refname:short)").split("\n").filter(Boolean);
  return { src, copy, branches };
}

/** Rewrites the owner as if its session had ended. */
async function abandon(cwd: string) {
  const file = `${cwd}.json`;
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), pid: 2 ** 30 }));
}

test("copies live in the state directory; build output and a merged branch don't keep them", async (t) => {
  const { copy, branches } = await repo(t);
  const { cwd } = await copy("docs");
  assert.ok(cwd.startsWith(copiesRoot()));
  await mkdir(join(cwd, "bin"));
  await writeFile(join(cwd, "bin", "out"), "build");
  assert.match((await removeCopy(cwd))!.note, /merged branch/);
  assert.equal(existsSync(cwd), false);
  assert.equal(existsSync(`${cwd}.json`), false);
  assert.deepEqual(branches(), []);
});

test("unsaved work is never removed", async (t) => {
  const { src, copy, branches } = await repo(t);
  const untracked = await copy("untracked");
  await writeFile(join(untracked.cwd, "new"), "work");
  git(untracked.cwd, "config", "status.showUntrackedFiles", "no");
  const detached = await copy("detached");
  git(detached.cwd, "checkout", "-q", "--detach");
  git(detached.cwd, "commit", "-q", "--allow-empty", "-m", "loose");
  const broken = await copy("broken");
  await rm(join(broken.cwd, ".git"));
  for (const { cwd } of [untracked, detached, broken]) {
    assert.equal((await removeCopy(cwd))?.removed, false);
    await abandon(cwd);
  }
  assert.equal((await sweepCopies()).filter((note) => /untracked|detached|broken/.test(note)).length, 3);
  assert.ok([untracked, detached, broken].every(({ cwd }) => existsSync(join(cwd, "file"))));
  assert.equal(branches().length, 3);
  // Paths outside the managed directory are left alone, whatever a session file says.
  assert.equal(await removeCopy(src), undefined);
  assert.equal(await removeCopy(copiesRoot()), undefined);
  assert.equal(await removeCopy(join(copiesRoot(), "..", "..")), undefined);
  assert.ok(existsSync(join(src, "file")));
});

test("a sweep skips copies of running sessions and removes finished ones", async (t) => {
  const { copy } = await repo(t);
  const live = await copy("live");
  const ended = await copy("ended");
  const resumed = await copy("resumed");
  const own = await copy("own-branch");
  git(own.cwd, "checkout", "-qb", "feat/x");
  git(own.cwd, "commit", "-q", "--allow-empty", "-m", "work");
  for (const { cwd } of [ended, resumed, own]) await abandon(cwd);
  await claimCopy(resumed.cwd);
  await sweepCopies();
  assert.deepEqual([live, ended, resumed, own].map(({ cwd }) => existsSync(cwd)), [true, false, true, false]);
  assert.match(git(join(live.cwd), "log", "--oneline", "feat/x"), /work/);
});

test("a removed copy comes back with its commits when its worker resumes", async (t) => {
  const { src, copy } = await repo(t);
  const { cwd, branch } = await copy("docs");
  await writeFile(join(cwd, "file"), "worker");
  git(cwd, "commit", "-qam", "work");
  assert.equal(await reviveCopy(cwd, branch, src), false);
  assert.equal((await removeCopy(cwd))?.removed, true);
  assert.equal(await reviveCopy(cwd, branch, src), true);
  assert.equal(await readFile(join(cwd, "file"), "utf8"), "worker");
  git(src, "merge", "-q", branch);
  assert.match((await removeCopy(cwd))!.note, /merged branch/);
  assert.equal(await reviveCopy(cwd, branch, src), true);
  assert.equal(await readFile(join(cwd, "file"), "utf8"), "worker");
  assert.equal(await reviveCopy(join(src, "missing"), branch, src), false);
});

test("stopping a swarm removes finished copies and names the ones with work", async (t) => {
  const { src } = await repo(t);
  const notes: string[] = [];
  const saved: unknown[] = [];
  const model = { provider: "mock", id: "one" };
  const create = () => new Swarm({ appendEntry: (_: string, data: unknown) => saved.push(data), appendUsage() {}, getSettings: () => ({}) } as unknown as ExtensionAPI, {
    model, mode: "print", hasUI: false, cwd: src, scopedModels: [], isProjectTrusted: () => false,
    ui: { notify: (text: string) => notes.push(text) },
    sessionManager: { getBranch: () => saved.map((data) => ({ type: "custom", customType: "pi-swarm-v1", data })) },
    modelRegistry: { getAvailable: () => [model], streamSimple() { throw new Error("offline"); } },
  } as unknown as ExtensionContext);
  const first = create();
  first.start("goal");
  for (const name of ["clean", "dirty"]) await first.manage({ action: "add", name, brief: "work", isolated: true });
  await first.waitForWorkers();
  first.stop();
  // Stopping right after a resume must not race the claim made while restoring.
  const s = create();
  s.restore();
  const [clean, dirty] = ["clean", "dirty"].map((name) => s.member(name).cwd);
  t.after(() => rm(dirty, { recursive: true, force: true }));
  writeFileSync(join(dirty, "new"), "work");
  s.stop();
  await s.removeCopies();
  assert.deepEqual([existsSync(`${clean}.json`), existsSync(`${dirty}.json`)], [false, true]);
  assert.deepEqual([existsSync(clean), existsSync(dirty)], [false, true]);
  assert.ok(notes.some((note) => note.includes(dirty) && !note.includes(clean)));
});
