import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { concludeMerge, integrateBranch } from "../src/git-integration.ts";
import { registerBranchMeTools } from "../src/tools/branchme-tools.ts";
import { checked, fixture, git } from "./helpers/git-fixture.mjs";

const OURS_BINARY = Buffer.from([0, 7, 7, 7]);
const THEIRS_BINARY = Buffer.from([0, 9, 9, 9]);

async function commitAll(root, message) {
  await checked(root, ["add", "-A"]);
  await checked(root, ["commit", "-m", message]);
}

// main is "ours" and stays checked out; feature is "theirs".
async function keptConflict(t, kind) {
  const f = await fixture(t);
  const path = kind === "binary" ? "logo.bin" : kind === "unmergeable-text" ? "data.lock" : "file.txt";
  if (kind === "binary") {
    await writeFile(join(f.root, path), Buffer.from([0, 1, 2, 3]));
    await commitAll(f.root, "add binary");
  }
  if (kind === "unmergeable-text") {
    await writeFile(join(f.root, ".gitattributes"), "data.lock -merge\n");
    await writeFile(join(f.root, path), "base\n");
    await commitAll(f.root, "add lock file");
  }
  await checked(f.root, ["switch", "-c", "feature"]);
  if (kind === "binary") await writeFile(join(f.root, path), THEIRS_BINARY);
  else if (kind === "deleted-by-them") await rm(join(f.root, path));
  else await writeFile(join(f.root, path), "theirs\n");
  await commitAll(f.root, "feature side");
  await checked(f.root, ["switch", "main"]);
  if (kind === "binary") await writeFile(join(f.root, path), OURS_BINARY);
  else if (kind === "deleted-by-us") await rm(join(f.root, path));
  else await writeFile(join(f.root, path), "ours\n");
  await commitAll(f.root, "main side");
  const kept = await integrateBranch(f.pi, { cwd: f.root }, { sourceBranch: "feature", targetBranch: "main", keepConflicts: true });
  assert.equal(kept.status, "conflict_kept");
  assert.deepEqual(kept.conflict.paths, [{ path }]);
  f.calls.length = 0;
  return { ...f, path, mergeHead: await checked(f.root, ["rev-parse", "MERGE_HEAD"]), head: await checked(f.root, ["rev-parse", "HEAD"]) };
}

function conclude(f, keepUnmarked) {
  return concludeMerge(f.pi, { cwd: f.root }, { action: "conclude", ...(keepUnmarked ? { keepUnmarked } : {}) });
}

async function assertRefusedUndecided(f) {
  await assert.rejects(conclude(f), (error) => {
    assert.equal(error.message, [
      "conclude_merge: refused. 1 unmerged path has no conflict markers and still holds the version Git left in place, so no side was chosen (one side deleted the file, or Git could not merge it as text). For each path: delete the file to accept the deletion, replace it with the version to keep, or list its exact path in keepUnmarked to keep the current file; git_conflicts shows which sides exist. Then retry conclude_merge or abort it. Nothing was staged.",
      "Undecided paths:",
      `- ${f.path}`,
    ].join("\n"));
    return true;
  });
  assert.equal(await checked(f.root, ["rev-parse", "HEAD"]), f.head);
  assert.equal(await checked(f.root, ["rev-parse", "MERGE_HEAD"]), f.mergeHead);
  assert.equal(await checked(f.root, ["diff", "--name-only", "--diff-filter=U"]), f.path);
  assert.ok(f.calls.every((call) => call.args[0] !== "commit" && !call.args.includes("add")));
}

async function assertConcluded(f, details, keptUnmarkedPaths = []) {
  const head = await checked(f.root, ["rev-parse", "HEAD"]);
  assert.equal(details.status, "concluded");
  assert.deepEqual(details.resolvedPaths, [{ path: f.path }]);
  assert.deepEqual(details.keptUnmarkedPaths, keptUnmarkedPaths);
  assert.equal(await checked(f.root, ["rev-list", "--parents", "-n", "1", "HEAD"]), `${head} ${f.head} ${f.mergeHead}`);
  assert.equal((await git(f.root, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).code, 1);
}

for (const kind of ["deleted-by-us", "deleted-by-them"]) {
  test(`conclude_merge refuses a ${kind} conflict that is still as Git left it`, async (t) => {
    const f = await keptConflict(t, kind);
    assert.equal(await readFile(join(f.root, f.path), "utf8"), kind === "deleted-by-us" ? "theirs\n" : "ours\n");

    await assertRefusedUndecided(f);
  });

  test(`conclude_merge keeps the surviving file of a ${kind} conflict only when keepUnmarked names it`, async (t) => {
    const f = await keptConflict(t, kind);

    await assertConcluded(f, await conclude(f, [f.path]), [{ path: f.path }]);

    assert.equal(await checked(f.root, ["show", `HEAD:${f.path}`]), kind === "deleted-by-us" ? "theirs" : "ours");
  });

  test(`conclude_merge accepts the deletion of a ${kind} conflict once the file is removed`, async (t) => {
    const f = await keptConflict(t, kind);
    await rm(join(f.root, f.path));

    await assertConcluded(f, await conclude(f));

    assert.notEqual((await git(f.root, ["cat-file", "-e", `HEAD:${f.path}`])).code, 0);
  });

  test(`conclude_merge accepts a ${kind} conflict whose file was rewritten`, async (t) => {
    const f = await keptConflict(t, kind);
    await writeFile(join(f.root, f.path), "decided\n");

    await assertConcluded(f, await conclude(f));

    assert.equal(await checked(f.root, ["show", `HEAD:${f.path}`]), "decided");
  });
}

test("conclude_merge refuses a binary conflict that still holds our side", async (t) => {
  const f = await keptConflict(t, "binary");
  assert.deepEqual(await readFile(join(f.root, f.path)), OURS_BINARY);

  await assertRefusedUndecided(f);

  await assertConcluded(f, await conclude(f, [f.path]), [{ path: f.path }]);
  assert.equal(await checked(f.root, ["rev-parse", `HEAD:${f.path}`]), await checked(f.root, ["rev-parse", `${f.head}:${f.path}`]));
});

test("conclude_merge accepts a binary conflict replaced by their side without acknowledgment", async (t) => {
  const f = await keptConflict(t, "binary");
  await writeFile(join(f.root, f.path), THEIRS_BINARY);

  await assertConcluded(f, await conclude(f));

  assert.equal(await checked(f.root, ["rev-parse", `HEAD:${f.path}`]), await checked(f.root, ["rev-parse", `${f.mergeHead}:${f.path}`]));
});

test("conclude_merge refuses a text file whose merge attribute left it without markers", async (t) => {
  const f = await keptConflict(t, "unmergeable-text");
  assert.equal(await readFile(join(f.root, f.path), "utf8"), "ours\n");

  await assertRefusedUndecided(f);
});

test("conclude_merge concludes a text conflict resolved to exactly our side without acknowledgment", async (t) => {
  const f = await keptConflict(t, "text");
  assert.match(await readFile(join(f.root, f.path), "utf8"), /^<<<<<<< /mu);
  await writeFile(join(f.root, f.path), "ours\n");

  await assertConcluded(f, await conclude(f));

  assert.equal(await checked(f.root, ["show", `HEAD:${f.path}`]), "ours");
});

test("conclude_merge refuses keepUnmarked for paths that are not undecided conflicts", async (t) => {
  const f = await keptConflict(t, "text");
  await writeFile(join(f.root, f.path), "resolved by editing\n");

  for (const stale of [f.path, "not-unmerged.txt"]) {
    await assert.rejects(conclude(f, [stale]), (error) => {
      assert.equal(error.message, [
        "conclude_merge: refused. keepUnmarked names 1 path that is not an undecided conflict without markers right now; inspect git_conflicts and list only such paths. Nothing was staged.",
        "Paths not accepted:",
        `- ${stale}`,
      ].join("\n"));
      return true;
    });
  }
  assert.equal(await checked(f.root, ["rev-parse", "MERGE_HEAD"]), f.mergeHead);
  assert.ok(f.calls.every((call) => call.args[0] !== "commit" && !call.args.includes("add")));
});

test("conclude_merge validates keepUnmarked before inspecting the merge", async (t) => {
  const f = await keptConflict(t, "deleted-by-them");
  const run = (request) => concludeMerge(f.pi, { cwd: f.root }, request);

  await assert.rejects(run({ action: "abort", keepUnmarked: [f.path] }), /keepUnmarked applies only to action "conclude"/u);
  await assert.rejects(run({ action: "conclude", keepUnmarked: [] }), /1 to 100 distinct exact paths/u);
  await assert.rejects(run({ action: "conclude", keepUnmarked: [f.path, f.path] }), /1 to 100 distinct exact paths/u);
  await assert.rejects(run({ action: "conclude", keepUnmarked: [42] }), /paths must be strings/u);
  for (const unsafe of ["/abs/file.txt", "../file.txt", "dir/./file.txt", "file\n.txt"]) {
    await assert.rejects(run({ action: "conclude", keepUnmarked: [unsafe] }), /bounded repository-relative identity/u);
  }
  assert.equal(f.calls.length, 0);
});

test("the conclude_merge tool accepts keepUnmarked and guides an undecided refusal", async (t) => {
  const f = await keptConflict(t, "deleted-by-them");
  const tools = [];
  registerBranchMeTools({ registerTool: (tool) => tools.push(tool), exec: f.pi.exec.bind(f.pi) });
  const tool = tools.find((candidate) => candidate.name === "conclude_merge");
  const run = (params) => tool.execute("call", params, undefined, undefined, { cwd: f.root });

  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["action", "keepUnmarked", "worktreePath"]);
  assert.match(tool.parameters.properties.keepUnmarked.description, /without conflict markers.*never stages other paths/u);
  await assert.rejects(run({ action: "conclude" }), /Undecided paths:\n- file\.txt\nBlocked: a conflict without markers is still as Git left it[^\n]*\nResolve: [^\n]*git_conflicts[^\n]*keepUnmarked/u);

  const result = await run({ action: "conclude", keepUnmarked: [f.path] });

  assert.deepEqual(result.details.keptUnmarkedPaths, [{ path: f.path }]);
  assert.match(result.content[0].text, /remain unstaged\. 1 of them had no conflict markers and was kept as the working tree held it \(keepUnmarked\)\. The commit includes/u);
});
