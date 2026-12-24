import assert from "node:assert/strict";
import test from "node:test";
import { blockerGuidance, withBlockerGuidance } from "../src/blocker-guidance.ts";

test("known blockers name the cause and the resolving call", () => {
  assert.match(blockerGuidance("git push failed: fatal: could not read Username for 'https://github.com': terminal prompts disabled"), /^Blocked: .*credentials.*\nResolve: set GITHUB_TOKEN or GH_TOKEN/u);
  assert.match(blockerGuidance("Retiring local branch 'feature/x' is occupied by 1 registered worktree record(s)."), /Resolve: change_branch/u);
  assert.match(blockerGuidance("git push failed: ! [rejected] main -> main (fetch first)"), /Resolve: fetch_branch, then pull_branch/u);
  assert.match(blockerGuidance("git fetch failed: fatal: couldn't find remote ref refs/heads/main"), /Resolve: fetch_remote/u);
  assert.match(blockerGuidance("The target worktree has staged, unstaged, untracked, or unmerged changes; clean it before removal."), /possible untracked files.*\nResolve: .*explicit authorization/u);
  assert.equal(blockerGuidance("title is required."), null);
});

test("a fetch rejected into a local branch names the diverged target while a rejected push keeps its own guidance", () => {
  // Remote-tracking refs are force-updated, so only land_branch's local target sync can be refused.
  // It routes with -C and its receipt flattens Git's output to one line.
  const rejectedSync = "git -C /repo fetch --no-prune --no-prune-tags --refmap= --no-tags --no-recurse-submodules origin refs/heads/main:refs/heads/main failed: From /tmp/origin  ! [rejected]        main       -> main  (non-fast-forward)";
  assert.equal(blockerGuidance(rejectedSync), [
    "Blocked: the local target branch has commits its remote branch does not, so it cannot be fast-forwarded.",
    "Resolve: the receipt's targetSync.aheadBehind counts them. Those commits need their own delivery (a branch and pull request) or the user's decision; a local branch is never force-updated. Do not retry unchanged.",
  ].join("\n"));
  assert.match(
    blockerGuidance("git fetch --no-tags --no-recurse-submodules origin refs/heads/main:refs/heads/main failed: From /tmp/origin\n ! [rejected]        main       -> main  (non-fast-forward)"),
    /^Blocked: the local target branch has commits its remote branch does not/u,
  );
  for (const rejectedPush of [
    "git push origin HEAD:refs/heads/topic failed: To /tmp/origin\n ! [rejected]        HEAD -> topic (non-fast-forward)",
    "git push origin HEAD:refs/heads/feature/fetch-api failed: To /tmp/origin\n ! [rejected]        HEAD -> feature/fetch-api (fetch first)",
  ]) {
    assert.match(blockerGuidance(rejectedPush), /^Blocked: the remote branch has commits the local branch does not\.\nResolve: fetch_branch, then pull_branch/u);
  }
});

test("merge readiness and landing evidence refusals name their own next step", () => {
  assert.match(
    blockerGuidance("Host readiness is blocked, unknown, or stale (mergeState=BEHIND); inspect pull_request_checks. No merge/bypass was attempted."),
    /^Blocked: GitHub does not report the pull request as ready to merge\.\nResolve: pull_request_checks shows each state\..*BEHIND needs update_from_base then push_branch.*Never bypass\.$/u,
  );
  assert.match(
    blockerGuidance("The merged PR head aaaaaaaaaaaa is not available in this clone, so the local source branch cannot be proven contained in it; landing refused to keep the branch."),
    /^Blocked: the pull request received commits this clone never fetched.*\nResolve: fetch_branch with branch set to the source branch/u,
  );
  assert.match(
    blockerGuidance("conclude_merge: refused. 2 unmerged paths have no conflict markers and still hold the version Git left in place, so no side was chosen."),
    /^Blocked: a conflict without markers is still as Git left it.*\nResolve: read its sides with git_conflicts.*keepUnmarked/u,
  );
});

test("a missing token names the process environment when the .env fallback is off", () => {
  assert.equal(
    blockerGuidance("GitHub token is required. Set GITHUB_TOKEN or GH_TOKEN in the process environment; the repository .env fallback is turned off by BRANCHME_DOTENV_TOKEN."),
    [
      "Blocked: no GitHub token is in the process environment, and this session does not take one from the repository .env.",
      "Resolve: the session needs GITHUB_TOKEN or GH_TOKEN in its process environment before it starts; no tool call can add one, so report that the session has no GitHub access.",
    ].join("\n"),
  );
  assert.match(
    blockerGuidance("GitHub token is required. Set GITHUB_TOKEN or GH_TOKEN in the process environment or repository .env file."),
    /^Blocked: no GitHub token was found\.\nResolve: set GITHUB_TOKEN or GH_TOKEN in the process environment or the repository \.env, then retry\.$/u,
  );
});

test("Git timeouts do not mislabel local failures as unreachable remotes", () => {
  for (const command of ["git diff", "git status", "git fetch"]) {
    const guidance = blockerGuidance(`${command} failed (killed): command was killed or timed out`);
    assert.match(guidance, /git was killed or did not finish within the time limit/u);
    assert.match(guidance, /local Git performance\/state for local commands/u);
    assert.doesNotMatch(guidance, /report the remote as unreachable|slow or unreachable network/u);
  }
});

test("wrapped tools append guidance to errors once and pass results through", async () => {
  const failing = withBlockerGuidance({ name: "x", execute: async () => { throw new Error("Already on branch 'main'."); } });
  await assert.rejects(failing.execute("id", {}, undefined), (error) => {
    assert.equal(error.message.match(/\nResolve: /gu).length, 1);
    assert.match(error.message, /^Already on branch 'main'\.\nBlocked: /u);
    return true;
  });
  const passing = withBlockerGuidance({ name: "y", execute: async () => "ok" });
  assert.equal(await passing.execute("id", {}, undefined), "ok");
});

test("an aborted call rethrows the original error", async () => {
  const controller = new AbortController();
  controller.abort();
  const original = new Error("git fetch failed (killed): command was killed or timed out");
  const tool = withBlockerGuidance({ name: "z", execute: async () => { throw original; } });
  await assert.rejects(tool.execute("id", {}, controller.signal), (error) => error === original);
});
