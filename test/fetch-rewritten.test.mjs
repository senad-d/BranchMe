import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fetchCurrentBranch, fetchRemoteBranch, pullCurrentBranch } from "../src/git.ts";
import { trackBranch, updateFromBase } from "../src/git-workflow.ts";
import { registerBranchMeTools } from "../src/tools/branchme-tools.ts";
import { checked, fixture, git } from "./helpers/git-fixture.mjs";

// root: the checkout under test. other: a second clone that publishes to the same bare origin.
async function remoteFixture(t) {
  const f = await fixture(t);
  const origin = join(f.temp, "origin.git");
  const other = join(f.temp, "other");
  await checked(f.temp, ["init", "--bare", "-b", "main", origin]);
  await checked(f.root, ["remote", "add", "origin", origin]);
  await checked(f.root, ["push", "-u", "origin", "main"]);
  await checked(f.temp, ["clone", origin, other]);
  await checked(other, ["config", "commit.gpgsign", "false"]);
  return { ...f, origin, other };
}

async function commitFile(cwd, name, content, message) {
  await writeFile(join(cwd, name), content);
  await checked(cwd, ["add", name]);
  await checked(cwd, ["commit", "-m", message]);
  return checked(cwd, ["rev-parse", "HEAD"]);
}

// root publishes topic, then other rewrites it on the remote. Returns both tips.
async function rewrittenTopic(f) {
  await checked(f.root, ["switch", "-c", "topic"]);
  const published = await commitFile(f.root, "topic.txt", "one\n", "topic one");
  await checked(f.root, ["push", "-u", "origin", "topic"]);
  await checked(f.other, ["fetch", "origin"]);
  await checked(f.other, ["switch", "topic"]);
  await checked(f.other, ["commit", "--amend", "-m", "topic rewritten"]);
  await checked(f.other, ["push", "--force", "origin", "topic"]);
  return { published, rewritten: await checked(f.other, ["rev-parse", "HEAD"]) };
}

function tool(f, name) {
  const tools = [];
  registerBranchMeTools({ registerTool: (candidate) => tools.push(candidate), exec: f.pi.exec.bind(f.pi) });
  return tools.find((candidate) => candidate.name === name);
}

test("fetch_branch refreshes a force-pushed remote branch, reports the rewrite, and moves no local branch", async (t) => {
  const f = await remoteFixture(t);
  const { published, rewritten } = await rewrittenTopic(f);
  await checked(f.root, ["switch", "main"]);
  const headBefore = await checked(f.root, ["rev-parse", "HEAD"]);

  const result = await tool(f, "fetch_branch").execute("call", { branch: "topic" }, undefined, undefined, { cwd: f.root });

  assert.equal(result.details.refspec, "+refs/heads/topic:refs/remotes/origin/topic");
  assert.equal(result.details.previousHead, published);
  assert.equal(result.details.head, rewritten);
  assert.equal(result.details.rewritten, true);
  assert.equal(
    result.content[0].text,
    `Fetched origin/topic into remote-tracking ref refs/remotes/origin/topic without changing local branches. The remote branch was rewritten: its previous tip ${published.slice(0, 12)} is not contained in ${rewritten.slice(0, 12)}. Local branches were not moved.`,
  );
  assert.equal(await checked(f.root, ["rev-parse", "refs/remotes/origin/topic"]), rewritten);
  assert.equal(await checked(f.root, ["rev-parse", "refs/heads/topic"]), published);
  assert.equal(await checked(f.root, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(await checked(f.root, ["branch", "--show-current"]), "main");
});

test("the upstream fetch_branch forces only the tracking ref, and pull_branch still refuses the diverged branch", async (t) => {
  const f = await remoteFixture(t);
  const { published, rewritten } = await rewrittenTopic(f);

  const details = await fetchCurrentBranch(f.pi, { cwd: f.root });

  assert.equal(details.currentBranch, "topic");
  assert.equal(details.refspec, "+refs/heads/topic:refs/remotes/origin/topic");
  assert.equal(details.previousHead, published);
  assert.equal(details.head, rewritten);
  assert.equal(details.rewritten, true);
  assert.equal(await checked(f.root, ["rev-parse", "HEAD"]), published);
  await assert.rejects(() => pullCurrentBranch(f.pi, { cwd: f.root }), /git pull --ff-only[\s\S]*(?:fast-forward|diverg)/iu);
  assert.equal(await checked(f.root, ["rev-parse", "HEAD"]), published);
});

test("a fast-forward and a first fetch are not reported as rewrites", async (t) => {
  const f = await remoteFixture(t);
  const before = await checked(f.root, ["rev-parse", "refs/remotes/origin/main"]);
  const advanced = await commitFile(f.other, "next.txt", "next\n", "advance main");
  await checked(f.other, ["push", "origin", "main"]);
  await checked(f.other, ["switch", "-c", "brand-new"]);
  const brandNew = await commitFile(f.other, "new.txt", "new\n", "new branch");
  await checked(f.other, ["push", "origin", "brand-new"]);

  const fastForward = await fetchRemoteBranch(f.pi, { cwd: f.root }, "origin", "main");
  const first = await fetchRemoteBranch(f.pi, { cwd: f.root }, "origin", "brand-new");
  const unchanged = await fetchRemoteBranch(f.pi, { cwd: f.root }, "origin", "main");

  assert.deepEqual([fastForward.previousHead, fastForward.head, fastForward.rewritten], [before, advanced, false]);
  assert.deepEqual([first.previousHead, first.head, first.rewritten], [null, brandNew, false]);
  assert.deepEqual([unchanged.previousHead, unchanged.head, unchanged.rewritten], [advanced, advanced, false]);
  assert.equal(await checked(f.root, ["rev-parse", "refs/heads/main"]), before);
});

test("track_branch joins a force-pushed remote branch despite a stale cached tracking ref", async (t) => {
  const f = await remoteFixture(t);
  const { published, rewritten } = await rewrittenTopic(f);
  await checked(f.root, ["switch", "main"]);
  await checked(f.root, ["branch", "-D", "topic"]);
  assert.equal(await checked(f.root, ["rev-parse", "refs/remotes/origin/topic"]), published);

  const details = await trackBranch(f.pi, { cwd: f.root }, { branchName: "topic" });

  assert.equal(details.head, rewritten);
  assert.equal(details.upstream, "origin/topic");
  assert.equal(await checked(f.root, ["rev-parse", "HEAD"]), rewritten);
  assert.equal(await checked(f.root, ["branch", "--show-current"]), "topic");
});

test("update_from_base merges a rewritten remote base and says that it was rewritten", async (t) => {
  const f = await remoteFixture(t);
  const baseOne = await commitFile(f.root, "base.txt", "base\n", "base one");
  await checked(f.root, ["push", "origin", "main"]);
  await checked(f.root, ["switch", "-c", "feature"]);
  const feature = await commitFile(f.root, "feature.txt", "feature\n", "feature work");
  await checked(f.other, ["pull", "--ff-only", "origin", "main"]);
  await checked(f.other, ["commit", "--amend", "-m", "base one, reworded"]);
  await checked(f.other, ["push", "--force", "origin", "main"]);
  const rewrittenBase = await checked(f.other, ["rev-parse", "HEAD"]);

  const result = await tool(f, "update_from_base").execute("call", { baseBranch: "main" }, undefined, undefined, { cwd: f.root });

  assert.equal(result.details.status, "merge_commit");
  assert.deepEqual(result.details.base, { remoteTrackingRef: "refs/remotes/origin/main", previousHead: baseOne, head: rewrittenBase, rewritten: true });
  assert.equal(
    result.content[0].text,
    `update_from_base: merge_commit. Base integration verified without rewriting published history. The remote base was rewritten since this clone last fetched it: its previous tip ${baseOne.slice(0, 12)} is not contained in ${rewrittenBase.slice(0, 12)}. Commits only the previous tip held stay in this branch; report this before publishing.`,
  );
  const merge = await checked(f.root, ["rev-parse", "HEAD"]);
  assert.equal(await checked(f.root, ["rev-list", "--parents", "-n", "1", "HEAD"]), `${merge} ${feature} ${rewrittenBase}`);
  assert.equal(await checked(f.root, ["rev-parse", "refs/heads/main"]), baseOne);

  // A later ordinary advance of the base is merged without the note.
  await commitFile(f.other, "more.txt", "more\n", "base two");
  await checked(f.other, ["push", "origin", "main"]);
  const again = await tool(f, "update_from_base").execute("call", { baseBranch: "main" }, undefined, undefined, { cwd: f.root });
  assert.equal(again.details.base.rewritten, false);
  assert.equal(again.details.base.previousHead, rewrittenBase);
  assert.equal(again.content[0].text, "update_from_base: merge_commit. Base integration verified without rewriting published history.");
});

test("update_from_base names a rewritten base on its own line after a conflict's path list", async (t) => {
  const f = await remoteFixture(t);
  const baseOne = await commitFile(f.root, "base.txt", "base\n", "base one");
  await checked(f.root, ["push", "origin", "main"]);
  await checked(f.root, ["switch", "-c", "feature"]);
  const feature = await commitFile(f.root, "file.txt", "feature\n", "feature edits the shared file");
  await checked(f.other, ["pull", "--ff-only", "origin", "main"]);
  await checked(f.other, ["reset", "--hard", "HEAD~1"]);
  const rewrittenBase = await commitFile(f.other, "file.txt", "rewritten base\n", "base rewritten with a conflicting edit");
  await checked(f.other, ["push", "--force", "origin", "main"]);

  const result = await tool(f, "update_from_base").execute("call", { baseBranch: "main" }, undefined, undefined, { cwd: f.root });

  assert.equal(result.details.status, "conflict");
  assert.deepEqual(result.details.base, { remoteTrackingRef: "refs/remotes/origin/main", previousHead: baseOne, head: rewrittenBase, rewritten: true });
  assert.match(
    result.content[0].text,
    new RegExp(`^update_from_base: conflict\\. [^\\n]*\\nConflict paths:\\n- file\\.txt\\nThe remote base was rewritten since this clone last fetched it: its previous tip ${baseOne.slice(0, 12)} is not contained in ${rewrittenBase.slice(0, 12)}\\. Commits only the previous tip held stay in this branch; report this before publishing\\.$`, "u"),
  );
  assert.equal(await checked(f.root, ["rev-parse", "HEAD"]), feature);
  assert.equal(await checked(f.root, ["status", "--porcelain=v1"]), "");
});

test("fetch_branch refuses a symbolic remote-tracking destination that would move a local branch", async (t) => {
  const f = await remoteFixture(t);
  const { published, rewritten } = await rewrittenTopic(f);
  await checked(f.root, ["switch", "main"]);
  await checked(f.root, ["branch", "victim", published]);
  await checked(f.root, ["symbolic-ref", "refs/remotes/origin/topic", "refs/heads/victim"]);
  f.calls.length = 0;

  await assert.rejects(
    () => tool(f, "fetch_branch").execute("call", { branch: "topic" }, undefined, undefined, { cwd: f.root }),
    /Remote-tracking ref "origin\/topic" is symbolic; a direct ref is required, because a write through it would move another ref\./u,
  );
  // The upstream form resolves @{u} through the alias to a local branch and refuses that as well.
  await checked(f.root, ["switch", "topic"]);
  await assert.rejects(() => fetchCurrentBranch(f.pi, { cwd: f.root }), /configured upstream does not match its remote/u);

  // An alias to another tracking ref would make that ref the destination of topic's commits.
  const mainTracking = await checked(f.root, ["rev-parse", "refs/remotes/origin/main"]);
  await checked(f.root, ["symbolic-ref", "refs/remotes/origin/topic", "refs/remotes/origin/main"]);
  await assert.rejects(
    () => fetchCurrentBranch(f.pi, { cwd: f.root }),
    /Remote-tracking ref "origin\/topic" is symbolic; a direct ref is required/u,
  );
  assert.equal(await checked(f.root, ["rev-parse", "refs/remotes/origin/main"]), mainTracking);
  await checked(f.root, ["symbolic-ref", "refs/remotes/origin/topic", "refs/heads/victim"]);

  assert.equal(await checked(f.root, ["rev-parse", "refs/heads/victim"]), published);
  assert.equal(f.calls.some((call) => call.args[0] === "fetch"), false);

  // Control: Git itself writes through the symbolic ref, and the forced refspec moves the local branch.
  const raw = await git(f.root, ["fetch", "origin", "+refs/heads/topic:refs/remotes/origin/topic"]);
  assert.equal(raw.code, 0, raw.stderr);
  assert.equal(await checked(f.root, ["rev-parse", "refs/heads/victim"]), rewritten);
});
