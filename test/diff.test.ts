import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileDiff, listChanges, parsePatch } from "../diff.ts";

test("diff detail numbers each side independently and marks gaps instead of showing hunk headers", () => {
  const patch = [
    "diff --git a/demo.py b/demo.py",
    "index 123..456 100644",
    "--- a/demo.py",
    "+++ b/demo.py",
    "@@ -5,3 +5,4 @@ def demo",
    "     setup()",
    "-    old()",
    "+    new()",
    "+    extra()",
    "     finish()",
    "@@ -12 +13 @@",
    "-old_tail",
    "+new_tail",
    "\\ No newline at end of file",
  ].join("\n");
  assert.deepEqual(parsePatch(patch), [
    { gap: 4, rows: [
      { mark: " ", number: 5, text: "    setup()" },
      { mark: "-", number: 6, text: "    old()" },
      { mark: "+", number: 6, text: "    new()" },
      { mark: "+", number: 7, text: "    extra()" },
      { mark: " ", number: 8, text: "    finish()" },
    ] },
    { gap: 4, rows: [
      { mark: "-", number: 12, text: "old_tail" },
      { mark: "+", number: 13, text: "new_tail" },
      { text: "\\ No newline at end of file" },
    ] },
  ]);
  assert.deepEqual(parsePatch("@@ -0,0 +1 @@\n+first\n@@ -10 +9,0 @@\n-last"), [
    { gap: 0, rows: [{ mark: "+", number: 1, text: "first" }] },
    { gap: 8, rows: [{ mark: "-", number: 10, text: "last" }] },
  ]);
});

async function repo(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "swarm-diff-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=test", "-c", "user.email=test@example.org",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args,
  ], { cwd, encoding: "utf8" });
  git("init", "-q");
  return { cwd, git, write: (path: string, text: string) => writeFile(join(cwd, path), text) };
}

test("diff lists changes from the worktree root and keeps staged and unstaged patches separate", async (t) => {
  const { cwd, git, write } = await repo(t);
  await write("tracked", "base\n");
  await write("deleted", "remove me\n");
  await write(".gitignore", "ignored\n");
  git("add", ".");
  git("commit", "-qm", "base");
  await mkdir(join(cwd, "subdir"));
  await write("tracked", "staged\n");
  git("add", "tracked");
  await write("tracked", "base\n");
  await rm(join(cwd, "deleted"));
  const unusual = ":(glob)*\n中文";
  await write(unusual, "new contents\n");
  await write("ignored", "not listed\n");
  await symlink("subdir", join(cwd, "link"));

  const before = git("status", "--porcelain=v1", "-z");
  const { root, files } = await listChanges(join(cwd, "subdir"));
  const entries = new Map(files.map((file) => [file.path, file]));
  assert.equal(root, cwd);
  assert.deepEqual(new Map(files.map(({ path, status }) => [path, status])), new Map([
    ["deleted", " D"], ["tracked", "MM"], [unusual, "??"], ["link", "??"],
  ]));

  const patch = async (path: string) => {
    const file = entries.get(path);
    assert.ok(file);
    return fileDiff(root, file);
  };
  const tracked = await patch("tracked");
  assert.deepEqual(tracked.map(({ label }) => label), ["Staged", "Unstaged"]);
  assert.match(tracked[0].patch, /-base\n\+staged/);
  assert.match(tracked[1].patch, /-staged\n\+base/);
  assert.match((await patch("deleted"))[0].patch, /-remove me/);
  const untracked = await patch(unusual);
  assert.equal(untracked[0].label, "Untracked");
  assert.match(untracked[0].patch, /\+new contents/);
  assert.match((await patch("link"))[0].patch, /\+subdir/);
  assert.equal(git("status", "--porcelain=v1", "-z"), before);
  assert.equal(git("show", ":tracked"), "staged\n");
});

test("diff handles an empty repository and a staged file before the first commit", async (t) => {
  const { cwd, git, write } = await repo(t);
  assert.deepEqual((await listChanges(cwd)).files, []);
  const literal = "name*[1]";
  await write(literal, "first\n");
  git("add", "--", literal);
  const { root, files } = await listChanges(cwd);
  assert.deepEqual(files, [{ path: literal, status: "A " }]);
  const [staged] = await fileDiff(root, files[0]);
  assert.equal(staged.label, "Staged");
  assert.match(staged.patch, /\+first/);
});
