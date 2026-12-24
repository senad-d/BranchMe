import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import { concludeMerge, integrateBranch } from "../src/git-integration.ts";
import {
  changeExistingLocalBranch,
  createLocalBranch,
  fetchCurrentBranch,
  fetchRemoteBranch,
  getBranchStatus,
  getLocalBranchAncestry,
  createWorktree,
  getRecentCommits,
  getWorkingTreeStatus,
  initializeRepository,
  listWorktrees,
  pullCurrentBranch,
  removeWorktree,
  pushCurrentBranch,
  rebaseCurrentBranch,
} from "../src/git.ts";

function gitEnv() {
  const inheritedEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return {
    ...inheritedEnvironment,
    GIT_AUTHOR_EMAIL: "branchme-test@example.invalid",
    GIT_AUTHOR_NAME: "BranchMe Test",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_COMMITTER_EMAIL: "branchme-test@example.invalid",
    GIT_COMMITTER_NAME: "BranchMe Test",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: devNull,
    GIT_TERMINAL_PROMPT: "0",
  };
}

function execFileResult(command, args, options) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: gitEnv(),
        maxBuffer: 1024 * 1024,
        signal: options.signal,
        timeout: options.timeout ?? 30_000,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, code: 0, killed: false });
          return;
        }

        const code = typeof error.code === "number" ? error.code : 1;
        resolve({ stdout: error.stdout ?? stdout ?? "", stderr: error.stderr ?? stderr ?? error.message, code, killed: Boolean(error.killed) });
      },
    );
  });
}

async function runGit(cwd, args) {
  const output = await execFileResult("git", args, { cwd });
  if (output.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${output.stderr || output.stdout}`);
  return output;
}

function pathIsInside(candidatePath, rootPath) {
  return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}${sep}`);
}

function makeRealGitPi(repoRoot, approvedWorktreePaths = []) {
  const temporaryRoot = dirname(repoRoot);
  assert.equal(
    approvedWorktreePaths.every((worktreePath) => pathIsInside(worktreePath, temporaryRoot)),
    true,
    "approved worktrees must stay inside the temporary test root",
  );

  const allowedRoots = [repoRoot, ...approvedWorktreePaths];
  const calls = [];
  return {
    calls,
    async exec(command, args, options) {
      assert.equal(command, "git");
      assert.ok(Array.isArray(args), "git args must be passed as an argv array");
      assert.ok(
        allowedRoots.some((allowedRoot) => pathIsInside(options.cwd, allowedRoot)),
        `git cwd ${options.cwd} must stay inside an approved temporary checkout`,
      );
      calls.push({ command, args: [...args], options });
      return execFileResult(command, args, options);
    },
  };
}

async function withTempGitRepo(fn) {
  const rawTemporaryRoot = await mkdtemp(join(tmpdir(), "branchme-real-git-"));
  const temporaryRoot = await realpath(rawTemporaryRoot);
  const repoRoot = join(temporaryRoot, "source");
  try {
    await mkdir(repoRoot);
    await runGit(repoRoot, ["init", "--initial-branch=main"]);
    await runGit(repoRoot, ["config", "user.email", "branchme-test@example.invalid"]);
    await runGit(repoRoot, ["config", "user.name", "BranchMe Test"]);
    await runGit(repoRoot, ["config", "commit.gpgsign", "false"]);
    await writeFile(join(repoRoot, "README.md"), "# BranchMe real git fixture\n", "utf8");
    await runGit(repoRoot, ["add", "README.md"]);
    await runGit(repoRoot, ["commit", "-m", "initial commit"]);

    return await fn(repoRoot, temporaryRoot);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

async function currentBranch(repoRoot) {
  return (await runGit(repoRoot, ["branch", "--show-current"])).stdout.trim();
}

async function localRefExists(repoRoot, ref) {
  const result = await execFileResult("git", ["show-ref", "--verify", "--quiet", ref], { cwd: repoRoot });
  return result.code === 0;
}

async function refHead(repoRoot, ref = "HEAD") {
  return (await runGit(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim();
}

async function commitFile(repoRoot, path, content, message, force = false) {
  await writeFile(join(repoRoot, path), content, "utf8");
  await runGit(repoRoot, ["add", ...(force ? ["--force"] : []), "--", path]);
  await runGit(repoRoot, ["commit", "-m", message]);
  return refHead(repoRoot);
}

async function gitCommandSucceeds(repoRoot, args) {
  return (await execFileResult("git", args, { cwd: repoRoot })).code === 0;
}

async function gitStatePathExists(repoRoot, name) {
  const statePath = (await runGit(
    repoRoot,
    ["rev-parse", "--path-format=absolute", "--git-path", name],
  )).stdout.trim();
  try {
    await access(statePath);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function assertNoMergeState(repoRoot) {
  assert.equal(await gitStatePathExists(repoRoot, "MERGE_HEAD"), false);
  assert.equal(await gitStatePathExists(repoRoot, "AUTO_MERGE"), false);
}

async function assertIntegrationFixtureIsolation(repoRoot) {
  assert.equal((await runGit(repoRoot, ["remote"])).stdout, "");
  assert.equal((await runGit(repoRoot, ["config", "--local", "--get", "user.name"])).stdout.trim(), "BranchMe Test");
  assert.equal(
    (await runGit(repoRoot, ["config", "--local", "--get", "user.email"])).stdout.trim(),
    "branchme-test@example.invalid",
  );
  assert.equal((await runGit(repoRoot, ["config", "--local", "--get", "commit.gpgsign"])).stdout.trim(), "false");
  const inheritedPolicy = await execFileResult(
    "git",
    ["config", "--show-origin", "--get-regexp", "^(core\\.hooksPath|merge\\.|rerere\\.)"],
    { cwd: repoRoot },
  );
  assert.equal(inheritedPolicy.code, 1);
  assert.equal(inheritedPolicy.stdout, "");
}

async function withTempGitIntegrationRepo(fn) {
  return withTempGitRepo(async (repoRoot, temporaryRoot) => {
    await assertIntegrationFixtureIsolation(repoRoot);
    const value = await fn(repoRoot, temporaryRoot);
    assert.equal((await runGit(repoRoot, ["remote"])).stdout, "");
    return value;
  });
}

function integrationMergePolicyArgs(sourceBranch) {
  return [
    "-c",
    "rerere.enabled=false",
    "merge",
    "--ff",
    "--no-edit",
    "--no-autostash",
    "--no-rerere-autoupdate",
    "--no-overwrite-ignore",
    `refs/heads/${sourceBranch}`,
  ];
}

function integrationSubcommand(args) {
  return args[0] === "-c" ? args[2] : args[0];
}

function assertSafeIntegrationCalls(calls) {
  const forbiddenCommands = new Set([
    "add",
    "branch",
    "checkout",
    "commit",
    "fetch",
    "pull",
    "push",
    "rebase",
    "reset",
    "stash",
    "switch",
    "worktree",
  ]);
  const forbiddenArguments = new Set([
    "--allow-unrelated-histories",
    "--delete",
    "--force",
    "--no-verify",
    "-D",
    "-d",
    "-f",
  ]);
  assert.deepEqual(
    calls.filter((call) => forbiddenCommands.has(integrationSubcommand(call.args))).map((call) => call.args),
    [],
  );
  assert.deepEqual(
    calls.filter((call) => call.args.some((argument) => forbiddenArguments.has(argument))).map((call) => call.args),
    [],
  );
}

function assertIntegrationMergePolicy(calls, sourceBranch) {
  assert.deepEqual(
    calls.filter((call) => integrationSubcommand(call.args) === "merge" && call.args[0] === "-c").map((call) => call.args),
    [integrationMergePolicyArgs(sourceBranch)],
  );
  assert.equal(calls.some((call) => call.args.includes("--no-verify")), false);
}

async function assertSuccessfulIntegrationState(
  repoRoot,
  sourceBranch,
  targetBranch,
  sourceHead,
  previousTargetHead,
  expectedTargetHead,
) {
  assert.equal(await currentBranch(repoRoot), targetBranch);
  assert.equal(await refHead(repoRoot), expectedTargetHead);
  assert.equal(await refHead(repoRoot, `refs/heads/${sourceBranch}`), sourceHead);
  assert.equal((await runGit(repoRoot, ["status", "--porcelain=v1", "--untracked-files=normal"])).stdout, "");
  await assertNoMergeState(repoRoot);
  assert.equal(
    await gitCommandSucceeds(repoRoot, ["merge-base", "--is-ancestor", sourceHead, expectedTargetHead]),
    true,
  );
  assert.equal(
    await gitCommandSucceeds(repoRoot, ["merge-base", "--is-ancestor", previousTargetHead, expectedTargetHead]),
    true,
  );
}

async function assertRestoredIntegrationState(
  repoRoot,
  sourceBranch,
  targetBranch,
  sourceHead,
  targetHead,
) {
  assert.equal(await currentBranch(repoRoot), targetBranch);
  assert.equal(await refHead(repoRoot), targetHead);
  assert.equal(await refHead(repoRoot, `refs/heads/${targetBranch}`), targetHead);
  assert.equal(await refHead(repoRoot, `refs/heads/${sourceBranch}`), sourceHead);
  assert.equal((await runGit(repoRoot, ["status", "--porcelain=v1", "--untracked-files=normal"])).stdout, "");
  await assertNoMergeState(repoRoot);
}

async function installPreMergeCommitHook(repoRoot, markerPath) {
  const hookPath = join(repoRoot, ".git", "hooks", "pre-merge-commit");
  const script =
    "#!/usr/bin/env node\n" +
    `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "pre-merge-commit ran\\n", "utf8");\n`;
  await writeFile(hookPath, script, "utf8");
  await chmod(hookPath, 0o755);
}

test("real git integrateBranch returns an independently verified already-integrated result", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/already-integrated";
    const targetBranch = "main";
    const sourceHead = await refHead(repoRoot);
    await runGit(repoRoot, ["branch", sourceBranch]);
    const targetHead = await commitFile(
      repoRoot,
      "target-after-source.txt",
      "target contains source history\n",
      "advance target after source",
    );
    const pi = makeRealGitPi(repoRoot);

    const details = await integrateBranch(
      pi,
      { cwd: repoRoot },
      { sourceBranch, targetBranch },
    );

    assert.equal(details.status, "already_integrated");
    assert.equal(details.mergeExecuted, false);
    assert.deepEqual(details.verified.heads, {
      before: { sourceHead, targetHead },
      after: { sourceHead, targetHead },
    });
    assert.equal(details.verified.finalAncestry.sourceIsAncestorOfTarget, true);
    assert.equal(details.verified.finalAncestry.previousTargetIsAncestorOfTarget, true);
    await assertSuccessfulIntegrationState(
      repoRoot,
      sourceBranch,
      targetBranch,
      sourceHead,
      targetHead,
      targetHead,
    );
    assert.equal(pi.calls.some((call) => integrationSubcommand(call.args) === "merge"), false);
    assertSafeIntegrationCalls(pi.calls);
  });
});

test("real git integrateBranch fast-forwards a clean target with the approved merge policy", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/fast-forward";
    const targetBranch = "main";
    const previousTargetHead = await refHead(repoRoot);
    await runGit(repoRoot, ["switch", "-c", sourceBranch]);
    const sourceHead = await commitFile(
      repoRoot,
      "fast-forward.txt",
      "committed source content\n",
      "add fast-forward source",
    );
    await runGit(repoRoot, ["switch", targetBranch]);
    const pi = makeRealGitPi(repoRoot);

    const details = await integrateBranch(
      pi,
      { cwd: repoRoot },
      { sourceBranch, targetBranch },
    );

    assert.equal(details.status, "fast_forward");
    assert.equal(details.mergeExecuted, true);
    assert.deepEqual(details.verified.heads, {
      before: { sourceHead, targetHead: previousTargetHead },
      after: { sourceHead, targetHead: sourceHead },
    });
    assert.equal(await readFile(join(repoRoot, "fast-forward.txt"), "utf8"), "committed source content\n");
    await assertSuccessfulIntegrationState(
      repoRoot,
      sourceBranch,
      targetBranch,
      sourceHead,
      previousTargetHead,
      sourceHead,
    );
    assertIntegrationMergePolicy(pi.calls, sourceBranch);
    assertSafeIntegrationCalls(pi.calls);
  });
});

// Mission infra objective 18: one stray untracked file in the checkout refused every local merge.
test("real git integrateBranch leaves untracked control files alone and still merges", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/untracked-control";
    await runGit(repoRoot, ["switch", "-c", sourceBranch]);
    const sourceHead = await commitFile(repoRoot, "source.txt", "source\n", "add source");
    await runGit(repoRoot, ["switch", "main"]);
    await writeFile(join(repoRoot, "stray.txt"), "untracked\n", "utf8");

    const details = await integrateBranch(makeRealGitPi(repoRoot), { cwd: repoRoot }, { sourceBranch, targetBranch: "main" });

    assert.equal(details.status, "fast_forward");
    assert.equal(await refHead(repoRoot), sourceHead);
    assert.equal((await runGit(repoRoot, ["status", "--porcelain"])).stdout, "?? stray.txt\n");
  });
});

test("real git integrateBranch creates one normal two-parent merge commit and preserves hooks", async () => {
  await withTempGitIntegrationRepo(async (repoRoot, temporaryRoot) => {
    const sourceBranch = "feature/divergent";
    const targetBranch = "main";
    const hookMarker = join(temporaryRoot, "pre-merge-hook-ran.txt");
    await runGit(repoRoot, ["switch", "-c", sourceBranch]);
    const sourceHead = await commitFile(
      repoRoot,
      "source-only.txt",
      "source side\n",
      "add source side",
    );
    await runGit(repoRoot, ["switch", targetBranch]);
    const previousTargetHead = await commitFile(
      repoRoot,
      "target-only.txt",
      "target side\n",
      "add target side",
    );
    const commitCountBefore = Number.parseInt(
      (await runGit(repoRoot, ["rev-list", "--count", "--all"])).stdout.trim(),
      10,
    );
    await installPreMergeCommitHook(repoRoot, hookMarker);
    const pi = makeRealGitPi(repoRoot);

    const details = await integrateBranch(
      pi,
      { cwd: repoRoot },
      { sourceBranch, targetBranch },
    );
    const mergeHead = await refHead(repoRoot);
    const parents = (await runGit(repoRoot, ["rev-list", "--parents", "-n", "1", mergeHead]))
      .stdout.trim().split(/\s+/u);

    assert.equal(details.status, "merge_commit");
    assert.equal(details.mergeExecuted, true);
    assert.notEqual(mergeHead, sourceHead);
    assert.notEqual(mergeHead, previousTargetHead);
    assert.deepEqual(parents, [mergeHead, previousTargetHead, sourceHead]);
    assert.equal(
      Number.parseInt((await runGit(repoRoot, ["rev-list", "--count", "--all"])).stdout.trim(), 10),
      commitCountBefore + 1,
    );
    assert.equal(await readFile(hookMarker, "utf8"), "pre-merge-commit ran\n");
    assert.equal(details.verified.heads.before.sourceHead, sourceHead);
    assert.equal(details.verified.heads.before.targetHead, previousTargetHead);
    assert.equal(details.verified.heads.after.targetHead, mergeHead);
    await assertSuccessfulIntegrationState(
      repoRoot,
      sourceBranch,
      targetBranch,
      sourceHead,
      previousTargetHead,
      mergeHead,
    );
    assertIntegrationMergePolicy(pi.calls, sourceBranch);
    assertSafeIntegrationCalls(pi.calls);
  });
});

test("real git integrateBranch captures a content conflict and automatically restores exact state", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/conflict";
    const targetBranch = "main";
    await commitFile(repoRoot, "conflict.txt", "shared base\n", "add conflict base");
    await runGit(repoRoot, ["switch", "-c", sourceBranch]);
    const sourceHead = await commitFile(
      repoRoot,
      "conflict.txt",
      "source version\n",
      "change conflict on source",
    );
    await runGit(repoRoot, ["switch", targetBranch]);
    const targetHead = await commitFile(
      repoRoot,
      "conflict.txt",
      "target version\n",
      "change conflict on target",
    );
    const worktreesBefore = (await runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"])).stdout;
    const commitCountBefore = (await runGit(repoRoot, ["rev-list", "--count", "--all"])).stdout.trim();
    const pi = makeRealGitPi(repoRoot);

    const details = await integrateBranch(
      pi,
      { cwd: repoRoot },
      { sourceBranch, targetBranch },
    );

    assert.equal(details.status, "conflict");
    assert.equal(details.mergeExecuted, true);
    assert.deepEqual(details.conflict.paths, [{ path: "conflict.txt" }]);
    assert.equal(details.conflict.omitted, 0);
    assert.deepEqual(details.conflict.abort, { attempted: true, succeeded: true });
    assert.equal(details.conflict.restoration.verified, true);
    assert.equal(details.conflict.restoration.sourceHeadPreserved, true);
    assert.equal(details.conflict.restoration.targetHeadRestored, true);
    assert.equal(details.conflict.restoration.operationStateCleared, true);
    assert.equal(details.conflict.restoration.cleanControlWorktree, true);
    await assertRestoredIntegrationState(
      repoRoot,
      sourceBranch,
      targetBranch,
      sourceHead,
      targetHead,
    );
    assert.equal(await readFile(join(repoRoot, "conflict.txt"), "utf8"), "target version\n");
    assert.equal((await runGit(repoRoot, ["rev-list", "--count", "--all"])).stdout.trim(), commitCountBefore);
    assert.equal((await runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"])).stdout, worktreesBefore);
    assert.equal(await localRefExists(repoRoot, `refs/heads/${sourceBranch}`), true);
    assert.equal(await localRefExists(repoRoot, `refs/heads/${targetBranch}`), true);
    assert.deepEqual(
      pi.calls.filter((call) => call.args[0] === "merge" && call.args[1] === "--abort").map((call) => call.args),
      [["merge", "--abort"]],
    );
    assertIntegrationMergePolicy(pi.calls, sourceBranch);
    assertSafeIntegrationCalls(pi.calls);
  });
});

test("real git integrateBranch keeps a conflicted merge in progress with keepConflicts for conclude_merge", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/conflict";
    const targetBranch = "main";
    await commitFile(repoRoot, "conflict.txt", "shared base\n", "add conflict base");
    await runGit(repoRoot, ["switch", "-c", sourceBranch]);
    const sourceHead = await commitFile(repoRoot, "conflict.txt", "source version\n", "change conflict on source");
    await runGit(repoRoot, ["switch", targetBranch]);
    const targetHead = await commitFile(repoRoot, "conflict.txt", "target version\n", "change conflict on target");
    const pi = makeRealGitPi(repoRoot);

    const details = await integrateBranch(
      pi,
      { cwd: repoRoot },
      { sourceBranch, targetBranch, keepConflicts: true },
    );

    assert.equal(details.status, "conflict_kept");
    assert.deepEqual(details.request, { sourceBranch, targetBranch });
    assert.deepEqual(details.heads, { sourceHead, targetHead });
    assert.deepEqual(details.conflict, { paths: [{ path: "conflict.txt" }], omitted: 0, kept: true, mergeInProgress: true });
    assert.equal(await gitStatePathExists(repoRoot, "MERGE_HEAD"), true);
    assert.equal(await refHead(repoRoot), targetHead);
    assert.match(await readFile(join(repoRoot, "conflict.txt"), "utf8"), /^<<<<<<< /mu);
    assert.equal(pi.calls.some((call) => call.args[0] === "merge" && call.args[1] === "--abort"), false);

    const aborted = await concludeMerge(pi, { cwd: repoRoot }, { action: "abort" });
    assert.equal(aborted.status, "aborted");
    await assertRestoredIntegrationState(repoRoot, sourceBranch, targetBranch, sourceHead, targetHead);
  });
});

test("real git integrateBranch rejects target mismatch before merge", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/mismatch-source";
    const targetBranch = "release/mismatch-target";
    await runGit(repoRoot, ["branch", sourceBranch]);
    await runGit(repoRoot, ["branch", targetBranch]);
    const headBefore = await refHead(repoRoot);
    const pi = makeRealGitPi(repoRoot);

    await assert.rejects(
      () => integrateBranch(pi, { cwd: repoRoot }, { sourceBranch, targetBranch }),
      /must already have the requested target branch checked out/i,
    );

    assert.equal(await currentBranch(repoRoot), "main");
    assert.equal(await refHead(repoRoot), headBefore);
    await assertNoMergeState(repoRoot);
    assert.equal(pi.calls.some((call) => integrationSubcommand(call.args) === "merge"), false);
    assertSafeIntegrationCalls(pi.calls);
  });
});

test("real git integrateBranch rejects a dirty control worktree before merge", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/dirty-control";
    const targetBranch = "main";
    await runGit(repoRoot, ["branch", sourceBranch]);
    const targetHead = await refHead(repoRoot);
    await writeFile(join(repoRoot, "README.md"), "unstaged control change\n", "utf8");
    const pi = makeRealGitPi(repoRoot);

    await assert.rejects(
      () => integrateBranch(pi, { cwd: repoRoot }, { sourceBranch, targetBranch }),
      /control worktree must be clean/i,
    );

    assert.equal(await refHead(repoRoot), targetHead);
    assert.equal((await runGit(repoRoot, ["status", "--porcelain"])).stdout, " M README.md\n");
    await assertNoMergeState(repoRoot);
    assert.equal(pi.calls.some((call) => integrationSubcommand(call.args) === "merge"), false);
    assertSafeIntegrationCalls(pi.calls);
  });
});

test("real git integrateBranch rejects branch-specific target merge options before mutation", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/configured-merge-options";
    const targetBranch = "main";
    const targetHead = await refHead(repoRoot);
    await runGit(repoRoot, ["switch", "-c", sourceBranch]);
    const sourceHead = await commitFile(
      repoRoot,
      "configured-merge-options.txt",
      "source content\n",
      "add source for configured merge options",
    );
    await runGit(repoRoot, ["switch", targetBranch]);
    await runGit(repoRoot, ["config", `branch.${targetBranch}.mergeOptions`, "--no-commit"]);
    const pi = makeRealGitPi(repoRoot);

    await assert.rejects(
      () => integrateBranch(pi, { cwd: repoRoot }, { sourceBranch, targetBranch }),
      /branch-specific merge options.*fixed merge policy/iu,
    );

    await assertRestoredIntegrationState(
      repoRoot,
      sourceBranch,
      targetBranch,
      sourceHead,
      targetHead,
    );
    assert.equal(pi.calls.some((call) => integrationSubcommand(call.args) === "merge"), false);
    assert.deepEqual(
      pi.calls.find((call) => call.args[0] === "config").args,
      ["config", "--get-all", `branch.${targetBranch}.mergeOptions`],
    );
    assertSafeIntegrationCalls(pi.calls);
  });
});

test("real git integrateBranch refuses unrelated histories without leaving merge state", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/unrelated";
    const targetBranch = "main";
    const emptyTree = (await runGit(repoRoot, ["hash-object", "-t", "tree", devNull])).stdout.trim();
    const sourceHead = (await runGit(repoRoot, ["commit-tree", emptyTree, "-m", "unrelated root"])).stdout.trim();
    await runGit(repoRoot, ["update-ref", `refs/heads/${sourceBranch}`, sourceHead]);
    const targetHead = await refHead(repoRoot);
    const commitCountBefore = (await runGit(repoRoot, ["rev-list", "--count", "--all"])).stdout.trim();
    const pi = makeRealGitPi(repoRoot);

    await assert.rejects(
      () => integrateBranch(pi, { cwd: repoRoot }, { sourceBranch, targetBranch }),
      /unrelated histories/i,
    );

    await assertRestoredIntegrationState(
      repoRoot,
      sourceBranch,
      targetBranch,
      sourceHead,
      targetHead,
    );
    assert.equal((await runGit(repoRoot, ["rev-list", "--count", "--all"])).stdout.trim(), commitCountBefore);
    assertIntegrationMergePolicy(pi.calls, sourceBranch);
    assertSafeIntegrationCalls(pi.calls);
  });
});

test("real git integrateBranch preserves an ignored control file that source would overwrite", async () => {
  await withTempGitIntegrationRepo(async (repoRoot) => {
    const sourceBranch = "feature/ignored-overwrite";
    const targetBranch = "main";
    await commitFile(repoRoot, ".gitignore", "ignored-local.txt\n", "ignore local integration file");
    await runGit(repoRoot, ["switch", "-c", sourceBranch]);
    const sourceHead = await commitFile(
      repoRoot,
      "ignored-local.txt",
      "tracked source value\n",
      "track source version of ignored file",
      true,
    );
    await runGit(repoRoot, ["switch", targetBranch]);
    const targetHead = await refHead(repoRoot);
    await writeFile(join(repoRoot, "ignored-local.txt"), "preserve local ignored value\n", "utf8");
    const pi = makeRealGitPi(repoRoot);

    await assert.rejects(
      () => integrateBranch(pi, { cwd: repoRoot }, { sourceBranch, targetBranch }),
      /overwritten by merge|would be overwritten/i,
    );

    await assertRestoredIntegrationState(
      repoRoot,
      sourceBranch,
      targetBranch,
      sourceHead,
      targetHead,
    );
    assert.equal(
      await readFile(join(repoRoot, "ignored-local.txt"), "utf8"),
      "preserve local ignored value\n",
    );
    assert.equal(
      (await runGit(repoRoot, ["status", "--porcelain=v1", "--ignored=matching"])).stdout,
      "!! ignored-local.txt\n",
    );
    assertIntegrationMergePolicy(pi.calls, sourceBranch);
    assertSafeIntegrationCalls(pi.calls);
  });
});

test("real git integrateBranch leaves a dirty linked source worktree untouched", async () => {
  await withTempGitIntegrationRepo(async (repoRoot, temporaryRoot) => {
    const sourceBranch = "feature/linked-source";
    const targetBranch = "main";
    const sourceWorktree = join(temporaryRoot, "linked-source");
    const previousTargetHead = await refHead(repoRoot);
    await runGit(repoRoot, ["worktree", "add", "-b", sourceBranch, sourceWorktree, "HEAD"]);
    const sourceHead = await commitFile(
      sourceWorktree,
      "linked-source.txt",
      "committed linked source value\n",
      "commit linked source",
    );
    await writeFile(join(sourceWorktree, "linked-source.txt"), "dirty linked source value\n", "utf8");
    await writeFile(join(sourceWorktree, "untracked-linked.txt"), "untracked linked value\n", "utf8");
    const sourceStatusBefore = (
      await runGit(sourceWorktree, ["status", "--porcelain=v1", "--untracked-files=normal"])
    ).stdout;
    const pi = makeRealGitPi(repoRoot, [sourceWorktree]);

    const details = await integrateBranch(
      pi,
      { cwd: repoRoot },
      { sourceBranch, targetBranch },
    );

    assert.equal(details.status, "fast_forward");
    await assertSuccessfulIntegrationState(
      repoRoot,
      sourceBranch,
      targetBranch,
      sourceHead,
      previousTargetHead,
      sourceHead,
    );
    assert.equal(await currentBranch(sourceWorktree), sourceBranch);
    assert.equal(await refHead(sourceWorktree), sourceHead);
    assert.equal(await readFile(join(sourceWorktree, "linked-source.txt"), "utf8"), "dirty linked source value\n");
    assert.equal(await readFile(join(sourceWorktree, "untracked-linked.txt"), "utf8"), "untracked linked value\n");
    assert.equal(
      (await runGit(sourceWorktree, ["status", "--porcelain=v1", "--untracked-files=normal"])).stdout,
      sourceStatusBefore,
    );
    assert.equal(await readFile(join(repoRoot, "linked-source.txt"), "utf8"), "committed linked source value\n");
    const worktreeInventory = (await runGit(repoRoot, ["worktree", "list", "--porcelain"])).stdout;
    assert.match(worktreeInventory, new RegExp(`worktree ${sourceWorktree.replaceAll("\\", "\\\\")}`));
    assert.match(worktreeInventory, /branch refs\/heads\/feature\/linked-source/u);
    assert.equal(pi.calls.every((call) => call.options.cwd === repoRoot), true);
    assertIntegrationMergePolicy(pi.calls, sourceBranch);
    assertSafeIntegrationCalls(pi.calls);
  });
});

test("real git initializeRepository creates only a verified non-bare unborn repository", async (t) => {
  const temporaryRoot = await realpath(await mkdtemp(join(tmpdir(), "branchme-git-init-")));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const repositoryPath = join(temporaryRoot, "new-repository");
  await mkdir(repositoryPath);
  await writeFile(join(repositoryPath, "existing.txt"), "preserve me\n", "utf8");
  const pi = makeRealGitPi(repositoryPath);

  const details = await initializeRepository(pi, { cwd: repositoryPath }, "trunk");

  assert.deepEqual(details, {
    action: "init_repository",
    request: { initialBranch: "trunk" },
    repoRoot: repositoryPath,
    gitDirectory: join(repositoryPath, ".git"),
    initialBranch: "trunk",
    bare: false,
    unborn: true,
  });
  assert.equal(await currentBranch(repositoryPath), "trunk");
  assert.equal((await runGit(repositoryPath, ["rev-parse", "--is-bare-repository"])).stdout.trim(), "false");
  assert.equal(await readFile(join(repositoryPath, "existing.txt"), "utf8"), "preserve me\n");
  assert.equal((await execFileResult("git", ["rev-parse", "--verify", "HEAD"], { cwd: repositoryPath })).code !== 0, true);
  assert.deepEqual(
    pi.calls.filter((call) => call.args[0] === "init").map((call) => call.args),
    [["init", "--no-template", "--initial-branch", "trunk"]],
  );

  await assert.rejects(
    () => initializeRepository(pi, { cwd: repositoryPath }),
    /already contains a \.git entry.*reinitialization is not allowed/iu,
  );
  const nestedPath = join(repositoryPath, "nested");
  await mkdir(nestedPath);
  await assert.rejects(
    () => initializeRepository(pi, { cwd: nestedPath }),
    /already inside a Git repository.*nested initialization is not allowed/iu,
  );
  assert.equal(pi.calls.filter((call) => call.args[0] === "init").length, 1);

  const defaultRepositoryPath = join(temporaryRoot, "default-repository");
  await mkdir(defaultRepositoryPath);
  const defaultPi = makeRealGitPi(defaultRepositoryPath);
  const defaultDetails = await initializeRepository(defaultPi, { cwd: defaultRepositoryPath });
  assert.equal(defaultDetails.initialBranch, "main");
  assert.equal(await currentBranch(defaultRepositoryPath), "main");
});

test("repository initialization refuses Git path overrides before executing Git", async (t) => {
  const temporaryRoot = await realpath(await mkdtemp(join(tmpdir(), "branchme-git-init-env-")));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const pi = makeRealGitPi(temporaryRoot);
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY", "GIT_INDEX_FILE", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    const previous = process.env[key];
    process.env[key] = join(temporaryRoot, "outside-target");
    try {
      await assert.rejects(initializeRepository(pi, { cwd: temporaryRoot }), /Git environment.*initialization/);
      assert.equal(pi.calls.length, 0);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  await assert.rejects(access(join(temporaryRoot, ".git")));
});

test("repository initialization refuses failed discovery instead of assuming a non-repository", async (t) => {
  const temporaryRoot = await realpath(await mkdtemp(join(tmpdir(), "branchme-git-init-probe-")));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const delegate = makeRealGitPi(temporaryRoot);
  const pi = { async exec(command, args, options) {
    if (args.join(" ") === "rev-parse --git-dir") {
      return { stdout: "", stderr: "fatal: detected dubious ownership in repository\n", code: 128, killed: false };
    }
    return delegate.exec(command, args, options);
  } };
  await assert.rejects(initializeRepository(pi, { cwd: temporaryRoot }), /discovery.*failed/);
  assert.ok(delegate.calls.every((call) => call.args[0] !== "init"));
  await assert.rejects(access(join(temporaryRoot, ".git")));
});

test("repository initialization preserves partial state and explains failed postconditions", async (t) => {
  const temporaryRoot = await realpath(await mkdtemp(join(tmpdir(), "branchme-git-init-postconditions-")));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const delegate = makeRealGitPi(temporaryRoot);
  const pi = { async exec(command, args, options) {
    if (args.join(" ") === "rev-parse --is-bare-repository") {
      return { stdout: "true\n", stderr: "", code: 0, killed: false };
    }
    return delegate.exec(command, args, options);
  } };
  await assert.rejects(initializeRepository(pi, { cwd: temporaryRoot }), /did not complete with verified postconditions.*Inspect the current directory.*no automatic cleanup/);
  await access(join(temporaryRoot, ".git"));
});

test("repository initialization refuses nesting below invalid Git metadata", async (t) => {
  const temporaryRoot = await realpath(await mkdtemp(join(tmpdir(), "branchme-git-init-nesting-")));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  await writeFile(join(temporaryRoot, ".git"), "gitdir: missing\n");
  const nested = join(temporaryRoot, "nested");
  await mkdir(nested);
  const pi = makeRealGitPi(nested);
  await assert.rejects(initializeRepository(pi, { cwd: nested }), /nested initialization is not allowed/);
  assert.ok(pi.calls.every((call) => call.args[0] !== "init"));
  await assert.rejects(access(join(nested, ".git")));
});

test("real git getBranchStatus reports a clean local repository", async () => {
  await withTempGitRepo(async (repoRoot) => {
    const pi = makeRealGitPi(repoRoot);
    const details = await getBranchStatus(pi, { cwd: repoRoot });
    const workingTree = await getWorkingTreeStatus(pi, { cwd: repoRoot });
    const recentCommits = await getRecentCommits(pi, { cwd: repoRoot });

    assert.equal(details.repoRoot, repoRoot);
    assert.equal(details.currentBranch, "main");
    assert.equal(details.detached, false);
    assert.equal(details.upstream, null);
    assert.equal(details.hasChanges, false);
    assert.equal(details.ahead, null);
    assert.equal(details.behind, null);
    assert.deepEqual(workingTree, {
      workingTree: { state: "clean", staged: 0, unstaged: 0, untracked: 0 },
      unstagedChanges: { entries: [], omitted: 0 },
    });
    assert.equal(recentCommits.length, 1);
    assert.equal(recentCommits[0].subject, "initial commit");
    assert.equal(recentCommits[0].hash.startsWith(recentCommits[0].shortHash), true);
    assert.equal(pi.calls.some((call) => ["switch", "push", "commit", "add"].includes(call.args[0])), false);
  });
});

test("real git listWorktrees reports the main worktree", async () => {
  await withTempGitRepo(async (repoRoot) => {
    const pi = makeRealGitPi(repoRoot);
    const head = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    const details = await listWorktrees(pi, { cwd: repoRoot });

    assert.equal(details.action, "list_worktrees");
    assert.equal(details.repoRoot, repoRoot);
    assert.equal(details.omitted, 0);
    assert.deepEqual(details.worktrees, [
      {
        path: repoRoot,
        head,
        branch: "main",
        detached: false,
        bare: false,
        locked: false,
        lockReason: null,
        prunable: false,
        pruneReason: null,
        main: true,
        current: true,
      },
    ]);
    assert.deepEqual(pi.calls.filter((call) => call.args[0] === "worktree").map((call) => call.args), [
      ["worktree", "list", "--porcelain", "-z"],
    ]);
  });
});

test("real git createWorktree creates missing ancestors after validation for new and existing branches", async () => {
  await withTempGitRepo(async (repoRoot, temporaryRoot) => {
    await runGit(repoRoot, ["branch", "feature/existing"]);
    for (const branchMode of ["new", "existing"]) {
      const parentPath = join(temporaryRoot, `${branchMode}-worktrees`);
      const worktreePath = join(parentPath, "nested", "linked");
      const pi = makeRealGitPi(repoRoot, [worktreePath]);
      await assert.rejects(access(parentPath), { code: "ENOENT" });

      const created = await createWorktree(pi, { cwd: repoRoot }, worktreePath, `feature/${branchMode}`, branchMode);

      assert.equal(created.action, "create_worktree");
      assert.equal(created.handoff.cwd, worktreePath);
      assert.equal(created.handoff.ready, true);
      assert.equal(created.verified.after.worktree.path, worktreePath);
      await access(worktreePath);
    }
  });
});

test("real git createWorktree leaves missing parents untouched when branch or base validation fails", async () => {
  await withTempGitRepo(async (repoRoot, temporaryRoot) => {
    const parentPath = join(temporaryRoot, "missing-worktrees");
    const worktreePath = join(parentPath, "nested", "linked");
    const cases = [
      { branch: "main", mode: "new", error: /already exists/u },
      { branch: "feature/absent", mode: "existing", error: /does not exist/u },
      { branch: "main", mode: "existing", error: /already checked out/u },
      { branch: "feature/new", mode: "new", base: "absent-base", error: /baseRef .* does not name/u },
    ];
    for (const scenario of cases) {
      const pi = makeRealGitPi(repoRoot, [worktreePath]);
      await assert.rejects(
        createWorktree(pi, { cwd: repoRoot }, worktreePath, scenario.branch, scenario.mode, undefined, scenario.base),
        scenario.error,
      );
      await assert.rejects(access(parentPath), { code: "ENOENT" });
      assert.equal(pi.calls.some((call) => call.args[0] === "worktree" && call.args[1] === "add"), false);
      assert.equal(await currentBranch(repoRoot), "main");
      assert.equal(await localRefExists(repoRoot, "refs/heads/feature/new"), false);
    }
  });
});

test("real git worktree lifecycle preserves a dirty source and retained branch", async () => {
  await withTempGitRepo(async (repoRoot, temporaryRoot) => {
    const worktreePath = join(temporaryRoot, "feature-new");
    const pi = makeRealGitPi(repoRoot, [worktreePath]);
    const sourceHead = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    await writeFile(join(repoRoot, "README.md"), "# Dirty source remains\n", "utf8");

    const created = await createWorktree(
      pi,
      { cwd: repoRoot },
      worktreePath,
      "feature/integration-worktree",
      "new",
    );

    assert.equal(created.action, "create_worktree");
    assert.equal(created.verified.before.sourceHead, sourceHead);
    assert.equal(created.verified.before.branchExisted, false);
    assert.equal(created.verified.after.worktree.path, worktreePath);
    assert.deepEqual(created.verified.after.workingTree, {
      state: "clean",
      staged: 0,
      unstaged: 0,
      untracked: 0,
    });
    assert.deepEqual(
      {
        cwd: created.handoff.cwd,
        branch: created.handoff.branch,
        head: created.handoff.head,
        ready: created.handoff.ready,
      },
      {
        cwd: worktreePath,
        branch: "feature/integration-worktree",
        head: sourceHead,
        ready: true,
      },
    );
    assert.equal(await currentBranch(repoRoot), "main");
    assert.equal(await readFile(join(repoRoot, "README.md"), "utf8"), "# Dirty source remains\n");
    assert.equal((await runGit(repoRoot, ["status", "--porcelain"])).stdout, " M README.md\n");
    assert.equal(await currentBranch(worktreePath), "feature/integration-worktree");
    assert.equal((await runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), sourceHead);
    assert.equal((await runGit(worktreePath, ["status", "--porcelain"])).stdout, "");

    const listed = await listWorktrees(pi, { cwd: repoRoot });
    assert.equal(listed.worktrees.length, 2);
    assert.equal(listed.worktrees[0].main, true);
    assert.equal(listed.worktrees[0].current, true);
    assert.equal(listed.worktrees[1].path, worktreePath);
    assert.equal(listed.worktrees[1].branch, "feature/integration-worktree");
    assert.equal(listed.worktrees[1].main, false);
    assert.equal(listed.worktrees[1].current, false);

    await writeFile(join(worktreePath, "dirty.txt"), "dirty\n", "utf8");
    await assert.rejects(
      () => removeWorktree(pi, { cwd: repoRoot }, worktreePath),
      /staged, unstaged, untracked, or unmerged changes/i,
    );
    assert.equal(await realpath(worktreePath), worktreePath);
    assert.equal((await listWorktrees(pi, { cwd: repoRoot })).worktrees.length, 2);

    await rm(join(worktreePath, "dirty.txt"));
    const removed = await removeWorktree(pi, { cwd: repoRoot }, worktreePath);

    assert.equal(removed.action, "remove_worktree");
    assert.equal(removed.verified.before.worktree.path, worktreePath);
    assert.equal(removed.verified.before.worktree.branch, "feature/integration-worktree");
    assert.deepEqual(removed.verified.after, {
      worktreePresent: false,
      branchRetained: true,
      branch: "feature/integration-worktree",
      head: sourceHead,
    });
    assert.equal(removed.handoff.cwd, null);
    assert.equal(removed.handoff.ready, false);
    assert.equal(removed.handoff.branch, "feature/integration-worktree");
    assert.equal(removed.handoff.head, sourceHead);
    await assert.rejects(() => realpath(worktreePath), { code: "ENOENT" });
    assert.equal((await listWorktrees(pi, { cwd: repoRoot })).worktrees.length, 1);
    assert.equal(
      (await runGit(repoRoot, ["rev-parse", "refs/heads/feature/integration-worktree"])).stdout.trim(),
      sourceHead,
    );
    assert.equal(
      pi.calls.some((call) => call.args[0] === "worktree" && call.args.includes("--force")),
      false,
    );
  });
});

test("real git removeWorktree preserves ignored residue by default and deletes it with explicit authorization", async () => {
  await withTempGitRepo(async (repoRoot, temporaryRoot) => {
    const worktreePath = join(temporaryRoot, "feature-ignored-removal");
    const ignoredPath = join(worktreePath, ".env");
    const pi = makeRealGitPi(repoRoot, [worktreePath]);
    await writeFile(join(repoRoot, ".gitignore"), ".env\n", "utf8");
    await runGit(repoRoot, ["add", ".gitignore"]);
    await runGit(repoRoot, ["commit", "-m", "ignore local environment file"]);

    await createWorktree(
      pi,
      { cwd: repoRoot },
      worktreePath,
      "feature/ignored-removal",
      "new",
    );
    await writeFile(ignoredPath, "local-only test data\n", "utf8");

    await assert.rejects(
      () => removeWorktree(pi, { cwd: repoRoot }, worktreePath),
      /contains ignored files or directories/i,
    );

    assert.equal(await realpath(worktreePath), worktreePath);
    assert.equal(await readFile(ignoredPath, "utf8"), "local-only test data\n");
    assert.equal((await listWorktrees(pi, { cwd: repoRoot })).worktrees.length, 2);
    assert.equal(
      pi.calls.some((call) => call.args[0] === "worktree" && call.args[1] === "remove"),
      false,
    );

    const removed = await removeWorktree(pi, { cwd: repoRoot }, worktreePath, undefined, true);

    assert.deepEqual(removed.request, { worktreePath, deleteIgnored: true });
    assert.deepEqual(removed.deletedIgnoredPaths, [".env"]);
    assert.equal(removed.verified.after.branchRetained, true);
    await assert.rejects(() => realpath(worktreePath), { code: "ENOENT" });
  });
});

test("real git removeWorktree discards uncommitted changes only with explicit authorization and lists them", async () => {
  await withTempGitRepo(async (repoRoot, temporaryRoot) => {
    const worktreePath = join(temporaryRoot, "feature-discard-removal");
    const pi = makeRealGitPi(repoRoot, [worktreePath]);
    await createWorktree(pi, { cwd: repoRoot }, worktreePath, "feature/discard-removal", "new");
    const head = (await runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    await writeFile(join(worktreePath, "README.md"), "# unwanted edit\n", "utf8");
    await mkdir(join(worktreePath, "docs"), { recursive: true });
    await writeFile(join(worktreePath, "docs", "draft.md"), "unwanted\n", "utf8");

    await assert.rejects(() => removeWorktree(pi, { cwd: repoRoot }, worktreePath), /discardChanges: true/);
    assert.equal(await readFile(join(worktreePath, "README.md"), "utf8"), "# unwanted edit\n");

    const removed = await removeWorktree(pi, { cwd: repoRoot }, worktreePath, undefined, false, true);

    assert.deepEqual(removed.request, { worktreePath, discardChanges: true });
    assert.deepEqual(removed.discardedPaths, ["docs/", "README.md"]);
    assert.equal(removed.verified.before.workingTree.state, "dirty");
    assert.equal(removed.verified.after.branchRetained, true);
    assert.equal((await runGit(repoRoot, ["rev-parse", "refs/heads/feature/discard-removal"])).stdout.trim(), head);
    await assert.rejects(() => realpath(worktreePath), { code: "ENOENT" });
  });
});

test("real git worktree mutations reject non-lossless machine identities before changing state", async () => {
  await withTempGitRepo(async (repoRoot, temporaryRoot) => {
    const tokenPath = join(temporaryRoot, "ghp_losslesspathsecret123");
    const tokenBranchPath = join(temporaryRoot, "token-branch-destination");
    const retainedBranchPath = join(temporaryRoot, "retained-token-branch");
    const safeBranch = "feature/lossless-path-rejection";
    const tokenBranch = "feature/ghp_losslessbranchsecret123";
    const retainedTokenBranch = "feature/ghp_retainedbranchsecret123";
    const sourceHead = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    const pi = makeRealGitPi(repoRoot, [tokenPath, tokenBranchPath, retainedBranchPath]);

    await assert.rejects(
      () => createWorktree(pi, { cwd: repoRoot }, tokenPath, safeBranch, "new"),
      /canonical worktree path cannot be returned safely and losslessly/i,
    );
    await assert.rejects(() => realpath(tokenPath), { code: "ENOENT" });
    assert.equal(await localRefExists(repoRoot, `refs/heads/${safeBranch}`), false);

    await assert.rejects(
      () => createWorktree(pi, { cwd: repoRoot }, tokenBranchPath, tokenBranch, "new"),
      /local branch name cannot be returned safely and losslessly/i,
    );
    await assert.rejects(() => realpath(tokenBranchPath), { code: "ENOENT" });
    assert.equal(await localRefExists(repoRoot, `refs/heads/${tokenBranch}`), false);
    assert.equal(
      pi.calls.some((call) => call.args[0] === "worktree" && call.args[1] === "add"),
      false,
    );

    await runGit(repoRoot, ["worktree", "add", "-b", retainedTokenBranch, retainedBranchPath, "HEAD"]);
    await assert.rejects(
      () => removeWorktree(pi, { cwd: repoRoot }, retainedBranchPath),
      /local branch name cannot be returned safely and losslessly/i,
    );
    assert.equal(await realpath(retainedBranchPath), retainedBranchPath);
    assert.equal(await localRefExists(repoRoot, `refs/heads/${retainedTokenBranch}`), true);
    assert.equal(
      (await runGit(repoRoot, ["rev-parse", `refs/heads/${retainedTokenBranch}`])).stdout.trim(),
      sourceHead,
    );
    assert.equal(
      pi.calls.some((call) => call.args[0] === "worktree" && call.args[1] === "remove"),
      false,
    );
  });
});

test("real git createWorktree uses an existing local branch only when it is not checked out", async () => {
  await withTempGitRepo(async (repoRoot, temporaryRoot) => {
    const worktreePath = join(temporaryRoot, "feature-existing");
    const rejectedPath = join(temporaryRoot, "feature-existing-duplicate");
    const pi = makeRealGitPi(repoRoot, [worktreePath, rejectedPath]);
    const branchHead = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    await runGit(repoRoot, ["branch", "feature/existing-worktree"]);

    const created = await createWorktree(
      pi,
      { cwd: repoRoot },
      worktreePath,
      "feature/existing-worktree",
      "existing",
    );

    assert.equal(created.verified.before.branchExisted, true);
    assert.equal(created.handoff.cwd, worktreePath);
    assert.equal(created.handoff.branch, "feature/existing-worktree");
    assert.equal(created.handoff.head, branchHead);
    assert.equal(await currentBranch(worktreePath), "feature/existing-worktree");
    assert.equal((await runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim(), branchHead);
    assert.equal((await runGit(worktreePath, ["status", "--porcelain"])).stdout, "");

    await assert.rejects(
      () => createWorktree(
        pi,
        { cwd: repoRoot },
        rejectedPath,
        "feature/existing-worktree",
        "existing",
      ),
      /already checked out in a worktree/i,
    );
    await assert.rejects(() => realpath(rejectedPath), { code: "ENOENT" });

    await removeWorktree(pi, { cwd: repoRoot }, worktreePath);
    assert.equal(
      (await runGit(repoRoot, ["rev-parse", "refs/heads/feature/existing-worktree"])).stdout.trim(),
      branchHead,
    );
  });
});

test("real git working-tree collection distinguishes staged, unstaged, and untracked paths", async () => {
  await withTempGitRepo(async (repoRoot) => {
    await writeFile(join(repoRoot, "staged.txt"), "staged\n", "utf8");
    await runGit(repoRoot, ["add", "staged.txt"]);
    await writeFile(join(repoRoot, "README.md"), "unstaged\n", "utf8");
    await writeFile(join(repoRoot, "untracked.txt"), "untracked\n", "utf8");

    const pi = makeRealGitPi(repoRoot);
    const details = await getWorkingTreeStatus(pi, { cwd: repoRoot });

    assert.deepEqual(details.workingTree, { state: "dirty", staged: 1, unstaged: 1, untracked: 1 });
    assert.deepEqual(
      details.unstagedChanges.entries.map((entry) => ({ status: entry.status, path: entry.path })),
      [
        { status: " M", path: "README.md" },
        { status: "??", path: "untracked.txt" },
      ],
    );
    assert.equal(details.unstagedChanges.omitted, 0);
    assert.deepEqual(
      pi.calls.map((call) => call.args),
      [
        ["rev-parse", "--show-toplevel"],
        ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
      ],
    );
    assert.equal(pi.calls.some((call) => ["switch", "push", "commit", "add"].includes(call.args[0])), false);
  });
});

test("real git getRecentCommits returns an empty list for an unborn repository", async () => {
  const rawRoot = await mkdtemp(join(tmpdir(), "branchme-unborn-git-"));
  const repoRoot = await realpath(rawRoot);
  try {
    await runGit(repoRoot, ["init", "--initial-branch=main"]);
    const pi = makeRealGitPi(repoRoot);

    assert.deepEqual(await getRecentCommits(pi, { cwd: repoRoot }), []);
    assert.deepEqual(await getWorkingTreeStatus(pi, { cwd: repoRoot }), {
      workingTree: { state: "clean", staged: 0, unstaged: 0, untracked: 0 },
      unstagedChanges: { entries: [], omitted: 0 },
    });
    assert.equal(pi.calls.filter((call) => call.args[0] === "log").length, 1);
    assert.equal(pi.calls.some((call) => ["switch", "push", "commit", "add"].includes(call.args[0])), false);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("real git createLocalBranch creates and checks out a branch from HEAD", async () => {
  await withTempGitRepo(async (repoRoot) => {
    const pi = makeRealGitPi(repoRoot);
    const details = await createLocalBranch(pi, { cwd: repoRoot }, "feature/integration");

    const head = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    assert.deepEqual(details, { repoRoot, previousBranch: "main", newBranch: "feature/integration", head });
    assert.equal(await currentBranch(repoRoot), "feature/integration");
    assert.deepEqual(pi.calls.filter((call) => call.args[0] === "switch").map((call) => call.args), [["switch", "-c", "feature/integration"]]);
  });
});

test("real git pullCurrentBranch fast-forwards main and refuses divergent history", async () => {
  await withTempGitRepo(async (repoRoot) => {
    const rawRemoteRoot = await mkdtemp(join(tmpdir(), "branchme-real-remote-"));
    const remoteRoot = await realpath(rawRemoteRoot);
    const rawUpdaterRoot = await mkdtemp(join(tmpdir(), "branchme-real-updater-"));
    const updaterRoot = await realpath(rawUpdaterRoot);
    const updaterCheckout = join(updaterRoot, "checkout");

    try {
      await runGit(remoteRoot, ["init", "--bare", "--initial-branch=main"]);
      await runGit(repoRoot, ["remote", "add", "origin", remoteRoot]);
      await runGit(repoRoot, ["push", "--set-upstream", "origin", "main"]);
      await runGit(updaterRoot, ["clone", remoteRoot, updaterCheckout]);
      await runGit(updaterCheckout, ["config", "user.email", "branchme-test@example.invalid"]);
      await runGit(updaterCheckout, ["config", "user.name", "BranchMe Test"]);
      await writeFile(join(updaterCheckout, "README.md"), "# Updated base branch\n", "utf8");
      await runGit(updaterCheckout, ["add", "README.md"]);
      await runGit(updaterCheckout, ["commit", "-m", "update base branch"]);
      await runGit(updaterCheckout, ["push", "origin", "main"]);

      const pi = makeRealGitPi(repoRoot);
      const details = await pullCurrentBranch(pi, { cwd: repoRoot });

      assert.equal(details.currentBranch, "main");
      assert.equal(details.upstream, "origin/main");
      assert.equal(details.remote, "origin");
      assert.equal(details.remoteRef, "refs/heads/main");
      assert.equal(details.head, (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim());
      assert.equal(await readFile(join(repoRoot, "README.md"), "utf8"), "# Updated base branch\n");
      assert.deepEqual(pi.calls.filter((call) => call.args[0] === "pull").map((call) => call.args), [
        ["pull", "--ff-only", "--no-rebase", "--no-autostash", "origin", "refs/heads/main"],
      ]);

      await writeFile(join(repoRoot, "local-only.txt"), "local\n", "utf8");
      await runGit(repoRoot, ["add", "local-only.txt"]);
      await runGit(repoRoot, ["commit", "-m", "local divergence"]);
      await writeFile(join(updaterCheckout, "remote-only.txt"), "remote\n", "utf8");
      await runGit(updaterCheckout, ["add", "remote-only.txt"]);
      await runGit(updaterCheckout, ["commit", "-m", "remote divergence"]);
      await runGit(updaterCheckout, ["push", "origin", "main"]);
      const localCommitBeforePull = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
      const divergentPi = makeRealGitPi(repoRoot);

      await assert.rejects(() => pullCurrentBranch(divergentPi, { cwd: repoRoot }), /fast-forward|divergent/i);

      assert.equal((await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim(), localCommitBeforePull);
      assert.deepEqual(divergentPi.calls.filter((call) => call.args[0] === "pull").map((call) => call.args), [
        ["pull", "--ff-only", "--no-rebase", "--no-autostash", "origin", "refs/heads/main"],
      ]);
    } finally {
      await rm(remoteRoot, { recursive: true, force: true });
      await rm(updaterRoot, { recursive: true, force: true });
    }
  });
});

test("real git pushCurrentBranch publishes a feature branch tracking origin/main to its own name, never onto main", async () => {
  await withTempGitRepo(async (repoRoot) => {
    const remoteRoot = await realpath(await mkdtemp(join(tmpdir(), "branchme-push-guard-remote-")));
    try {
      await runGit(remoteRoot, ["init", "--bare", "--initial-branch=main"]);
      await runGit(repoRoot, ["remote", "add", "origin", remoteRoot]);
      await runGit(repoRoot, ["push", "--set-upstream", "origin", "main"]);
      const mainBefore = (await runGit(remoteRoot, ["rev-parse", "refs/heads/main"])).stdout.trim();
      // The #15 incident: a feature branch created from origin/main with tracking.
      await runGit(repoRoot, ["switch", "--create", "feat/62", "--track", "origin/main"]);
      await writeFile(join(repoRoot, "feature.txt"), "feature\n", "utf8");
      await runGit(repoRoot, ["add", "feature.txt"]);
      await runGit(repoRoot, ["commit", "-m", "feature work"]);
      const head = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();

      const details = await pushCurrentBranch(makeRealGitPi(repoRoot), { cwd: repoRoot });

      assert.equal(details.mode, "publish");
      assert.equal(details.upstream, "origin/main");
      assert.equal(details.remoteRef, "refs/heads/feat/62");
      assert.equal(details.head, head);
      assert.equal(details.remoteTrackingRef, "origin/feat/62");
      assert.equal(details.remoteHead, head);
      assert.equal((await runGit(remoteRoot, ["rev-parse", "refs/heads/main"])).stdout.trim(), mainBefore);
      assert.equal((await runGit(remoteRoot, ["rev-parse", "refs/heads/feat/62"])).stdout.trim(), head);
      assert.equal(
        (await runGit(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])).stdout.trim(),
        "origin/feat/62",
      );
    } finally {
      await rm(remoteRoot, { recursive: true, force: true });
    }
  });
});

test("real git fetchCurrentBranch refreshes upstream state and rebaseCurrentBranch replays local commits", async () => {
  await withTempGitRepo(async (repoRoot) => {
    const rawRemoteRoot = await mkdtemp(join(tmpdir(), "branchme-fetch-rebase-remote-"));
    const remoteRoot = await realpath(rawRemoteRoot);
    const rawUpdaterRoot = await mkdtemp(join(tmpdir(), "branchme-fetch-rebase-updater-"));
    const updaterRoot = await realpath(rawUpdaterRoot);
    const updaterCheckout = join(updaterRoot, "checkout");

    try {
      await runGit(remoteRoot, ["init", "--bare", "--initial-branch=main"]);
      await runGit(repoRoot, ["remote", "add", "origin", remoteRoot]);
      await runGit(repoRoot, ["push", "--set-upstream", "origin", "main"]);
      await runGit(repoRoot, ["switch", "-c", "feature/rebase"]);
      await runGit(repoRoot, ["push", "--set-upstream", "origin", "feature/rebase"]);

      await writeFile(join(repoRoot, "local-only.txt"), "local\n", "utf8");
      await runGit(repoRoot, ["add", "local-only.txt"]);
      await runGit(repoRoot, ["commit", "-m", "local feature commit"]);
      const localCommitBeforeFetch = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();

      await runGit(updaterRoot, ["clone", remoteRoot, updaterCheckout]);
      await runGit(updaterCheckout, ["config", "user.email", "branchme-test@example.invalid"]);
      await runGit(updaterCheckout, ["config", "user.name", "BranchMe Test"]);
      await runGit(updaterCheckout, ["switch", "feature/rebase"]);
      await writeFile(join(updaterCheckout, "remote-only.txt"), "remote\n", "utf8");
      await runGit(updaterCheckout, ["add", "remote-only.txt"]);
      await runGit(updaterCheckout, ["commit", "-m", "remote feature commit"]);
      await runGit(updaterCheckout, ["push", "origin", "feature/rebase"]);
      const remoteCommit = (await runGit(updaterCheckout, ["rev-parse", "HEAD"])).stdout.trim();

      const fetchPi = makeRealGitPi(repoRoot);
      const fetchDetails = await fetchCurrentBranch(fetchPi, { cwd: repoRoot });

      assert.equal(fetchDetails.currentBranch, "feature/rebase");
      assert.equal(fetchDetails.upstream, "origin/feature/rebase");
      assert.equal(fetchDetails.remote, "origin");
      assert.equal((await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim(), localCommitBeforeFetch);
      assert.equal((await runGit(repoRoot, ["rev-parse", "origin/feature/rebase"])).stdout.trim(), remoteCommit);
      assert.deepEqual(fetchPi.calls.filter((call) => call.args[0] === "fetch").map((call) => call.args), [
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "origin",
          "+refs/heads/feature/rebase:refs/remotes/origin/feature/rebase",
        ],
      ]);

      const rebasePi = makeRealGitPi(repoRoot);
      const rebaseDetails = await rebaseCurrentBranch(rebasePi, { cwd: repoRoot });
      const rebasedCommit = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();

      assert.equal(rebaseDetails.currentBranch, "feature/rebase");
      assert.equal(rebaseDetails.upstream, "origin/feature/rebase");
      assert.notEqual(rebasedCommit, localCommitBeforeFetch);
      await runGit(repoRoot, ["merge-base", "--is-ancestor", remoteCommit, rebasedCommit]);
      assert.equal(await readFile(join(repoRoot, "local-only.txt"), "utf8"), "local\n");
      assert.equal(await readFile(join(repoRoot, "remote-only.txt"), "utf8"), "remote\n");
      assert.deepEqual(rebasePi.calls.filter((call) => call.args[0] === "rebase").map((call) => call.args), [
        ["rebase", "--no-autostash", "--no-update-refs", "origin/feature/rebase"],
      ]);
    } finally {
      await rm(remoteRoot, { recursive: true, force: true });
      await rm(updaterRoot, { recursive: true, force: true });
    }
  });
});

test("real git targeted fetch, remote-baseline worktree creation, and remote-tracking ancestry cover the merged-PR cleanup flow", async () => {
  await withTempGitRepo(async (repoRoot, temporaryRoot) => {
    const rawRemoteRoot = await mkdtemp(join(tmpdir(), "branchme-remote-baseline-remote-"));
    const remoteRoot = await realpath(rawRemoteRoot);
    const rawUpdaterRoot = await mkdtemp(join(tmpdir(), "branchme-remote-baseline-updater-"));
    const updaterRoot = await realpath(rawUpdaterRoot);
    const updaterCheckout = join(updaterRoot, "checkout");
    const worktreePath = join(temporaryRoot, "issue-15");

    try {
      await runGit(remoteRoot, ["init", "--bare", "--initial-branch=main"]);
      await runGit(repoRoot, ["remote", "add", "origin", remoteRoot]);
      await runGit(repoRoot, ["push", "origin", "main"]);
      const staleLocalMain = await refHead(repoRoot, "refs/heads/main");

      // The primary checkout sits on a feature branch without an upstream and is dirty,
      // while origin/main advances behind its back.
      await runGit(repoRoot, ["switch", "-c", "feat/14-bootstrap-monorepo"]);
      await writeFile(join(repoRoot, "dirty.txt"), "dirty\n", "utf8");
      await runGit(updaterRoot, ["clone", remoteRoot, updaterCheckout]);
      await runGit(updaterCheckout, ["config", "user.email", "branchme-test@example.invalid"]);
      await runGit(updaterCheckout, ["config", "user.name", "BranchMe Test"]);
      await writeFile(join(updaterCheckout, "merged.txt"), "merged\n", "utf8");
      await runGit(updaterCheckout, ["add", "merged.txt"]);
      await runGit(updaterCheckout, ["commit", "-m", "merged feature commit"]);
      await runGit(updaterCheckout, ["push", "origin", "main"]);
      const remoteMainCommit = (await runGit(updaterCheckout, ["rev-parse", "HEAD"])).stdout.trim();

      const pi = makeRealGitPi(repoRoot, [worktreePath]);
      const fetched = await fetchRemoteBranch(pi, { cwd: repoRoot }, "origin", "main");

      assert.equal(fetched.remote, "origin");
      assert.equal(fetched.branch, "main");
      assert.equal(fetched.refspec, "+refs/heads/main:refs/remotes/origin/main");
      assert.equal((await runGit(repoRoot, ["rev-parse", "origin/main"])).stdout.trim(), remoteMainCommit);
      assert.equal(await refHead(repoRoot, "refs/heads/main"), staleLocalMain);
      assert.equal(await currentBranch(repoRoot), "feat/14-bootstrap-monorepo");

      await assert.rejects(
        () => createWorktree(pi, { cwd: repoRoot }, worktreePath, "issue-15", "new", undefined, "origin/nonexistent"),
        /baseRef.*does not name an existing local branch, remote-tracking ref, or full commit/iu,
      );

      const created = await createWorktree(
        pi,
        { cwd: repoRoot },
        worktreePath,
        "issue-15",
        "new",
        undefined,
        "origin/main",
      );

      assert.equal(created.request.baseRef, "origin/main");
      assert.equal(created.handoff.cwd, worktreePath);
      assert.equal(created.handoff.head, remoteMainCommit);
      assert.equal(created.handoff.ready, true);
      assert.equal(await currentBranch(worktreePath), "issue-15");
      assert.equal((await runGit(worktreePath, ["status", "--porcelain"])).stdout, "");
      assert.equal(await currentBranch(repoRoot), "feat/14-bootstrap-monorepo");
      assert.equal((await runGit(repoRoot, ["status", "--porcelain"])).stdout, "?? dirty.txt\n");
      assert.equal(await refHead(repoRoot, "refs/heads/main"), staleLocalMain);

      const ancestry = await getLocalBranchAncestry(
        pi,
        { cwd: repoRoot },
        { sourceBranch: "issue-15", targetBranch: "origin/main" },
      );
      assert.deepEqual(ancestry, {
        sourceBranch: "issue-15",
        targetBranch: "origin/main",
        sourceHead: remoteMainCommit,
        targetHead: remoteMainCommit,
        isAncestor: true,
      });
      assert.equal((await runGit(repoRoot, ["rev-parse", "origin/main"])).stdout.trim(), remoteMainCommit);
    } finally {
      await rm(remoteRoot, { recursive: true, force: true });
      await rm(updaterRoot, { recursive: true, force: true });
    }
  });
});

test("real git changeExistingLocalBranch rejects tracked changes before switching", async () => {
  await withTempGitRepo(async (repoRoot) => {
    await runGit(repoRoot, ["branch", "feature/target"]);
    await writeFile(join(repoRoot, "README.md"), "changed\n", "utf8");

    const pi = makeRealGitPi(repoRoot);
    await assert.rejects(() => changeExistingLocalBranch(pi, { cwd: repoRoot }, "feature/target"), /change_branch refused: "README.md"/i);

    assert.equal(await currentBranch(repoRoot), "main");
    assert.equal(pi.calls.some((call) => call.args[0] === "switch"), false);
  });
});

test("real git changeExistingLocalBranch switches with an untracked file such as .env", async () => {
  await withTempGitRepo(async (repoRoot) => {
    await runGit(repoRoot, ["branch", "feature/target"]);
    await writeFile(join(repoRoot, ".env"), "GH_TOKEN=local\n", "utf8");

    await changeExistingLocalBranch(makeRealGitPi(repoRoot), { cwd: repoRoot }, "feature/target");

    assert.equal(await currentBranch(repoRoot), "feature/target");
    assert.equal(await readFile(join(repoRoot, ".env"), "utf8"), "GH_TOKEN=local\n");
  });
});

test("real git recent commits remain available on detached HEAD while branch-required operations fail", async () => {
  await withTempGitRepo(async (repoRoot) => {
    await runGit(repoRoot, ["switch", "--detach", "HEAD"]);

    const pi = makeRealGitPi(repoRoot);
    const recentCommits = await getRecentCommits(pi, { cwd: repoRoot });
    await assert.rejects(() => pushCurrentBranch(pi, { cwd: repoRoot }), /detached/i);

    assert.equal(recentCommits.length, 1);
    assert.equal(recentCommits[0].subject, "initial commit");
    assert.equal(pi.calls.some((call) => call.args[0] === "push"), false);
  });
});

test("real git mutations wait for another process's index.lock and fail with the lock named once the wait ends", { timeout: 30_000 }, async () => {
  await withTempGitRepo(async (repoRoot) => {
    await runGit(repoRoot, ["branch", "feature/target"]);
    const lockPath = join(repoRoot, ".git", "index.lock");
    await writeFile(lockPath, "", "utf8");
    const pi = makeRealGitPi(repoRoot);
    const released = new Promise((resolve) => setTimeout(resolve, 700)).then(() => rm(lockPath));

    await changeExistingLocalBranch(pi, { cwd: repoRoot }, "feature/target");
    await released;

    assert.equal(await currentBranch(repoRoot), "feature/target");
    assert.ok(pi.calls.filter((call) => call.args[0] === "switch").length > 1, "the switch must have retried");

    await writeFile(lockPath, "", "utf8");
    await assert.rejects(
      () => changeExistingLocalBranch(pi, { cwd: repoRoot }, "main"),
      /index\.lock': File exists[\s\S]*The lock was still held after waiting 10 s\./u,
    );
    await access(lockPath);
    assert.equal(await currentBranch(repoRoot), "feature/target");
  });
});
