import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createLocalBranch, pushCurrentBranch, validateBranchNameInput } from "../src/git.ts";
import { registerBranchMeTools } from "../src/tools/branchme-tools.ts";
import { checked, fixture, git } from "./helpers/git-fixture.mjs";

async function publishedOrigin(t) {
  const f = await fixture(t);
  const origin = join(f.temp, "origin.git");
  await checked(f.temp, ["init", "--bare", "-b", "main", origin]);
  await checked(f.root, ["remote", "add", "origin", origin]);
  await checked(f.root, ["push", "-u", "origin", "main"]);
  return { ...f, origin };
}

// git clone --depth implies --single-branch: the fetch refspec maps only the cloned branch.
async function singleBranchFeature(t) {
  const f = await publishedOrigin(t);
  const clone = join(f.temp, "single");
  await checked(f.temp, ["clone", "--single-branch", f.origin, clone]);
  await checked(clone, ["config", "commit.gpgsign", "false"]);
  assert.equal(await checked(clone, ["config", "--get-all", "remote.origin.fetch"]), "+refs/heads/main:refs/remotes/origin/main");
  await checked(clone, ["switch", "-c", "feature/receipt"]);
  await writeFile(join(clone, "feature.txt"), "feature\n");
  await checked(clone, ["add", "."]);
  await checked(clone, ["commit", "-m", "feature"]);
  return { ...f, clone, head: await checked(clone, ["rev-parse", "HEAD"]) };
}

test("push_branch reads the remote head from the remote when the clone keeps no tracking ref for the branch", async (t) => {
  const f = await singleBranchFeature(t);

  const details = await pushCurrentBranch(f.pi, { cwd: f.clone });

  assert.equal(details.mode, "publish");
  assert.equal(details.head, f.head);
  assert.equal(details.remoteHead, f.head);
  assert.equal(details.remoteHeadSource, "ls-remote");
  assert.equal(details.remoteTrackingRef, "origin/feature/receipt");
  assert.equal(await checked(f.origin, ["rev-parse", "refs/heads/feature/receipt"]), f.head);
  assert.notEqual((await git(f.clone, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/feature/receipt"])).code, 0);

  // A repeated push stays a success: the tool no longer fails on every call.
  const again = await pushCurrentBranch(f.pi, { cwd: f.clone });
  assert.equal(again.remoteHead, f.head);
  assert.equal(again.remoteHeadSource, "ls-remote");
});

test("push_branch keeps the receipt when the remote cannot be asked after an accepted push", async (t) => {
  const f = await singleBranchFeature(t);
  const pi = {
    async exec(command, args, options) {
      if (args[0] === "ls-remote") return { stdout: "", stderr: "fatal: unable to access the remote\n", code: 128, killed: false };
      return f.pi.exec(command, args, options);
    },
  };
  const tools = [];
  registerBranchMeTools({ registerTool: (tool) => tools.push(tool), exec: pi.exec });

  const result = await tools.find((tool) => tool.name === "push_branch").execute("call", {}, undefined, undefined, { cwd: f.clone });

  assert.equal(result.details.remoteHead, null);
  assert.equal(result.details.remoteHeadSource, "unverified");
  assert.equal(result.content[0].text, `Published current branch feature/receipt at ${f.head}; origin/feature/receipt was not read back (no remote-tracking ref here, and the remote did not answer); git reported the push as accepted.`);
  assert.equal(await checked(f.origin, ["rev-parse", "refs/heads/feature/receipt"]), f.head);
});

test("push_branch still proves the remote head with the remote-tracking ref in an ordinary clone", async (t) => {
  const f = await publishedOrigin(t);
  await checked(f.root, ["switch", "-c", "feature/ordinary"]);
  await writeFile(join(f.root, "feature.txt"), "feature\n");
  await checked(f.root, ["add", "."]);
  await checked(f.root, ["commit", "-m", "feature"]);
  f.calls.length = 0;

  const details = await pushCurrentBranch(f.pi, { cwd: f.root });

  assert.equal(details.remoteHead, details.head);
  assert.equal(details.remoteHeadSource, "remote-tracking-ref");
  assert.equal(f.calls.some((call) => call.args[0] === "ls-remote"), false);
});

test("a branch name holding the @{-N} shorthand is refused before Git can expand it", async (t) => {
  const f = await fixture(t);
  await checked(f.root, ["switch", "-c", "old-topic"]);
  await checked(f.root, ["switch", "main"]);
  await checked(f.root, ["branch", "-D", "old-topic"]);
  // Git itself accepts the shorthand and would name the previous branch.
  assert.equal(await checked(f.root, ["check-ref-format", "--branch", "@{-1}"]), "old-topic");
  f.calls.length = 0;

  await assert.rejects(() => createLocalBranch(f.pi, { cwd: f.root }, "@{-1}"), /Branch name cannot contain '@\{'/u);

  assert.equal(await checked(f.root, ["branch", "--show-current"]), "main");
  assert.equal(await checked(f.root, ["branch", "--list", "old-topic"]), "");
  assert.equal(f.calls.some((call) => call.args[0] === "switch" || call.args[0] === "check-ref-format"), false);
  for (const name of ["@{-1}", "feature@{1}", "main@{upstream}"]) {
    assert.throws(() => validateBranchNameInput(name, "baseRef"), /baseRef cannot contain '@\{'/u, name);
  }
  assert.doesNotThrow(() => validateBranchNameInput("feature/user@host"));
});
