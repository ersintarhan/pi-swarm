import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cleanCopy, workingCopy } from "../workspace.ts";

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "swarm-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Git copies keep staged, unstaged, untracked and deleted files distinct; cleanup refuses dirty worktrees", async (t) => {
  const src = await temp(t);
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
  const member = { ...copy, name: "docs" };
  t.after(() => rm(copy.cwd, { recursive: true, force: true }));
  assert.equal(git(copy.cwd, "status", "--porcelain"), before);
  assert.equal(git(copy.cwd, "show", ":file"), "staged");
  assert.equal(await readFile(join(copy.cwd, "link"), "utf8"), "unstaged");
  await writeFile(join(copy.cwd, "file"), "changed");
  assert.equal(await readFile(join(src, "file"), "utf8"), "unstaged");
  assert.match((await cleanCopy(member, src)) ?? "", /Kept/);
  git(copy.cwd, "add", ".");
  git(copy.cwd, "commit", "-qm", "land");
  assert.match((await cleanCopy(member, src)) ?? "", /Removed/);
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
});
