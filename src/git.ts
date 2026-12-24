import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { withFileMutationQueue, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  GIT_BRANCH_ENTRY_LIMIT,
  GIT_BRANCH_PATTERN_LIMIT,
  GIT_BRANCH_RAW_OUTPUT_LIMIT_BYTES,
  GIT_CONTEXT_CHANGE_LIMIT,
  GIT_CONTEXT_RECENT_COMMIT_LIMIT,
  GIT_CONTEXT_VALUE_LIMIT_CHARS,
  GIT_FETCH_TIMEOUT_MS,
  GIT_LOCK_RETRY_INTERVAL_MS,
  GIT_LOCK_WAIT_MS,
  GIT_MUTATION_TIMEOUT_MS,
  GIT_PULL_TIMEOUT_MS,
  GIT_PUSH_TIMEOUT_MS,
  GIT_REBASE_TIMEOUT_MS,
  GIT_STATUS_TIMEOUT_MS,
  GIT_WORKTREE_ENTRY_LIMIT,
  GIT_WORKTREE_MUTATION_TIMEOUT_MS,
  GIT_WORKTREE_PATH_LIMIT_CHARS,
  GIT_WORKTREE_RAW_OUTPUT_LIMIT_BYTES,
  GIT_WORKTREE_REASON_LIMIT_CHARS,
  GIT_WORKTREE_SUMMARY_LIMIT_CHARS,
  MAX_SUMMARY_OUTPUT_CHARS,
  PULL_REQUEST_AUTOFILL_COMMIT_LIMIT,
  PULL_REQUEST_AUTOFILL_SUBJECT_LIMIT_CHARS,
} from "./constants.ts";
import { redactSecrets } from "./redaction.ts";
import type {
  AheadBehindCount,
  BranchEntry,
  BranchAncestryDetails,
  BranchStatusAncestryQuery,
  BranchStatusDetails,
  ChangeBranchDetails,
  CreateBranchDetails,
  CreateWorktreeDetails,
  CreateWorktreeMode,
  CurrentBranchInfo,
  FetchBranchDetails,
  FetchRemoteBranchDetails,
  GitExecResult,
  GitFileChange,
  GitFileChangeSummary,
  InitRepositoryDetails,
  ListBranchesDetails,
  ListBranchesToolInput,
  ListWorktreesDetails,
  PullBranchDetails,
  PushBranchDetails,
  RebaseBranchDetails,
  RemoveWorktreeDetails,
  RecentCommit,
  VerifiedLinkedWorktreeEntry,
  WorkingTreeDetails,
  WorktreeEntry,
} from "./types.ts";

export interface GitCommandContext {
  cwd: string;
}

export interface GitRunOptions {
  signal?: AbortSignal;
  timeout?: number;
  allowFailure?: boolean;
  tokens?: readonly string[];
}

const repositoryMutationQueues = new Map<string, Promise<void>>();

export async function withRepositoryMutationQueue<T>(repoRoot: string, operation: () => Promise<T>): Promise<T> {
  const previous = repositoryMutationQueues.get(repoRoot) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => current);
  repositoryMutationQueues.set(repoRoot, queued);

  await previous.catch(() => undefined);

  try {
    return await operation();
  } finally {
    releaseCurrent();
    if (repositoryMutationQueues.get(repoRoot) === queued) {
      void queued.finally(() => {
        if (repositoryMutationQueues.get(repoRoot) === queued) repositoryMutationQueues.delete(repoRoot);
      });
    }
  }
}

function trimOutput(value: string): string {
  return value.trimEnd();
}

function compactOutput(value: string): string {
  const text = trimOutput(value);
  if (text.length <= MAX_SUMMARY_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_SUMMARY_OUTPUT_CHARS)}… [truncated]`;
}

function safeOutput(value: string, tokens: readonly string[] = []): string {
  return compactOutput(redactSecrets(value, tokens));
}

function safeDetail(value: string): string {
  return redactSecrets(value);
}

function safeNullableDetail(value: string | null): string | null {
  return value === null ? null : safeDetail(value);
}

function commandLabel(args: readonly string[]): string {
  return `git ${args.join(" ")}`;
}

function safeCommandLabel(args: readonly string[], tokens: readonly string[] = []): string {
  return redactSecrets(commandLabel(args), tokens);
}

export function formatGitFailure(args: readonly string[], result: GitExecResult, tokens: readonly string[] = []): string {
  const fallbackReason = result.killed ? "command was killed or timed out" : `exit code ${result.code}`;
  const reason = safeOutput(result.stderr || result.stdout, tokens) || fallbackReason;
  const killed = result.killed ? " (killed)" : "";
  return `${safeCommandLabel(args, tokens)} failed${killed}: ${reason}`;
}

// git's "Unable to create '<path>.lock': File exists" for index.lock, HEAD.lock
// and ref locks: another git process holds the lock.
const GIT_LOCK_HELD_PATTERN = /Unable to create '[^'\n]*\.lock': File exists/u;

async function runGitWithLockRetry(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  args: string[],
  options: GitRunOptions,
  deadline: number,
): Promise<GitExecResult> {
  const result = await pi.exec("git", args, {
    cwd: ctx.cwd,
    signal: options.signal,
    timeout: options.timeout ?? GIT_STATUS_TIMEOUT_MS,
  });
  // Retries depend on the previous failure and must never run concurrently.
  // The lock belongs to another git process and is never touched here.
  if (result.killed || result.code === 0 || !GIT_LOCK_HELD_PATTERN.test(result.stderr) || options.signal?.aborted) {
    return result;
  }
  if (Date.now() >= deadline) {
    return { ...result, stderr: `${result.stderr.trimEnd()}\nThe lock was still held after waiting ${GIT_LOCK_WAIT_MS / 1000} s.` };
  }
  await sleep(GIT_LOCK_RETRY_INTERVAL_MS, undefined, { signal: options.signal });
  return runGitWithLockRetry(pi, ctx, args, options, deadline);
}

export async function runGit(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  args: string[],
  options: GitRunOptions = {},
): Promise<GitExecResult> {
  const result = await runGitWithLockRetry(pi, ctx, args, options, Date.now() + GIT_LOCK_WAIT_MS);

  if (result.killed) {
    throw new Error(formatGitFailure(args, result, options.tokens));
  }

  if (!options.allowFailure && result.code !== 0) {
    throw new Error(formatGitFailure(args, result, options.tokens));
  }

  return result;
}

function requireSafeInitializationEnvironment(): void {
  for (const key of [
    "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY",
    "GIT_INDEX_FILE", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_IMPLICIT_WORK_TREE",
    "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  ]) {
    if (process.env[key] !== undefined) {
      throw new Error(`Git environment override ${key} must be unset before repository initialization.`);
    }
  }
}

function requireLosslessRepositoryPath(value: string, label: string): string {
  if (isLosslessGitMetadata(value, GIT_WORKTREE_PATH_LIMIT_CHARS)) return value;
  throw new Error(
    `The canonical ${label} cannot be returned safely and losslessly. ` +
    `Use a path of at most ${GIT_WORKTREE_PATH_LIMIT_CHARS} characters without credential-like token text or control/format characters.`,
  );
}

async function resolveRepositoryInitializationDirectory(ctx: GitCommandContext): Promise<string> {
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(ctx.cwd);
  } catch {
    throw new Error("The current working directory does not exist or cannot be resolved.");
  }

  let directoryStats;
  try {
    directoryStats = await stat(canonicalPath);
  } catch {
    throw new Error("The current working directory cannot be inspected.");
  }
  if (!directoryStats.isDirectory()) throw new Error("The current working directory is not a directory.");
  if (dirname(canonicalPath) === canonicalPath) throw new Error("The filesystem root cannot be initialized as a repository.");
  return requireLosslessRepositoryPath(canonicalPath, "repository path");
}

async function gitMetadataEntryExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error("The target directory's .git entry cannot be inspected.");
  }
}

async function requireUninitializedRepositoryDirectory(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  canonicalPath: string,
  signal?: AbortSignal,
): Promise<void> {
  requireSafeInitializationEnvironment();
  const currentPath = await resolveRepositoryInitializationDirectory(ctx);
  if (currentPath !== canonicalPath) throw new Error("The current working directory changed while preparing git init.");
  if (await gitMetadataEntryExists(join(canonicalPath, ".git"))) {
    throw new Error("The current working directory already contains a .git entry; reinitialization is not allowed.");
  }

  // Do not let failed discovery (including invalid metadata or filesystem
  // boundaries) hide an enclosing checkout.
  for (let parent = dirname(canonicalPath); ; parent = dirname(parent)) {
    if (await gitMetadataEntryExists(join(parent, ".git"))) {
      throw new Error("The current working directory is already inside a Git repository; nested initialization is not allowed.");
    }
    if (dirname(parent) === parent) break;
  }

  const probe = await runGit(pi, { cwd: canonicalPath }, ["rev-parse", "--git-dir"], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (probe.code === 0) {
    throw new Error("The current working directory is already inside a Git repository; nested initialization is not allowed.");
  }
  // Only Git's explicit absence diagnostic permits initialization. Ownership,
  // permission, configuration and unrecognized/localized failures stay closed.
  if (probe.code !== 128 || probe.stdout ||
      !/^fatal: not a git repository \(or any (?:of the parent directories\): \.git|parent up to mount point [^\r\n]+\))/u.test(probe.stderr)) {
    throw new Error("Git repository discovery failed; inspect the current directory and Git configuration before initialization.");
  }
}

async function verifyInitializedRepository(
  pi: Pick<ExtensionAPI, "exec">,
  canonicalPath: string,
  initialBranch: string,
): Promise<InitRepositoryDetails> {
  const verificationCtx = { cwd: canonicalPath };
  const repoRoot = await getCanonicalGitWorktreeRoot(pi, verificationCtx);
  if (repoRoot !== canonicalPath) throw new Error("git init produced an unexpected repository root.");

  const current = await getCurrentBranch(pi, verificationCtx);
  if (current.detached || current.currentBranch !== initialBranch) {
    throw new Error("git init did not create the requested unborn initial branch.");
  }

  const gitDirectoryResult = await runGit(
    pi,
    verificationCtx,
    ["rev-parse", "--path-format=absolute", "--git-dir"],
  );
  const gitDirectoryOutput = trimOutput(gitDirectoryResult.stdout);
  let gitDirectory: string;
  try {
    gitDirectory = await realpath(gitDirectoryOutput);
  } catch {
    throw new Error("The initialized Git directory could not be resolved.");
  }
  if (gitDirectory !== join(canonicalPath, ".git")) {
    throw new Error("git init produced an unexpected or separate Git directory.");
  }

  const bareResult = await runGit(pi, verificationCtx, ["rev-parse", "--is-bare-repository"]);
  if (trimOutput(bareResult.stdout) !== "false") throw new Error("git init produced an unexpected bare repository.");

  const headResult = await runGit(pi, verificationCtx, ["rev-parse", "--verify", "HEAD"], {
    allowFailure: true,
  });
  if (headResult.code === 0) throw new Error("The initialized repository unexpectedly contains a commit.");

  return {
    action: "init_repository",
    request: { initialBranch },
    repoRoot,
    gitDirectory: requireLosslessRepositoryPath(gitDirectory, "Git directory path"),
    initialBranch,
    bare: false,
    unborn: true,
  };
}

async function initializeRepositoryWithinQueue(
  pi: Pick<ExtensionAPI, "exec">,
  targetCtx: GitCommandContext,
  canonicalPath: string,
  initialBranch: string,
  signal?: AbortSignal,
): Promise<InitRepositoryDetails> {
  await requireUninitializedRepositoryDirectory(pi, targetCtx, canonicalPath, signal);
  await validateBranchName(pi, targetCtx, initialBranch, signal);
  try {
    await runGit(pi, targetCtx, ["init", "--no-template", "--initial-branch", initialBranch], {
      signal,
      timeout: GIT_MUTATION_TIMEOUT_MS,
    });
    return await verifyInitializedRepository(pi, canonicalPath, initialBranch);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Repository initialization did not complete with verified postconditions. ${safeOutput(reason)} ` +
      "Inspect the current directory before retrying; no automatic cleanup was attempted.",
    );
  }
}

async function queueRepositoryInitialization(
  canonicalPath: string,
  initialize: () => Promise<InitRepositoryDetails>,
): Promise<InitRepositoryDetails> {
  return withRepositoryMutationQueue(canonicalPath, initialize);
}

export async function initializeRepository(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  initialBranch: unknown = "main",
  signal?: AbortSignal,
): Promise<InitRepositoryDetails> {
  requireSafeInitializationEnvironment();
  validateBranchNameInput(initialBranch, "Initial branch name");
  requireLosslessWorktreeIdentity(initialBranch, "branch");
  const canonicalPath = await resolveRepositoryInitializationDirectory(ctx);
  const targetCtx = { cwd: canonicalPath };
  const initialize: () => Promise<InitRepositoryDetails> = initializeRepositoryWithinQueue.bind(
    undefined,
    pi,
    targetCtx,
    canonicalPath,
    initialBranch,
    signal,
  );
  const queueRepositoryMutation = queueRepositoryInitialization.bind(undefined, canonicalPath, initialize);
  return withFileMutationQueue<InitRepositoryDetails>(join(canonicalPath, ".git"), queueRepositoryMutation);
}

export async function getGitRoot(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<string> {
  const args = ["rev-parse", "--show-toplevel"];
  const result = await runGit(pi, ctx, args, { signal, timeout: GIT_STATUS_TIMEOUT_MS, allowFailure: true });
  if (result.code !== 0) {
    throw new Error(`Not a git repository: ${safeOutput(result.stderr || result.stdout) || "git rev-parse failed"}`);
  }

  const root = trimOutput(result.stdout);
  if (!root) throw new Error("Not a git repository: git did not return a repository root.");
  return root;
}

export async function getCanonicalGitWorktreeRoot(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<string> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  if (!isAbsolute(repoRoot) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(repoRoot)) {
    throw new Error("Unable to verify the active worktree root: Git returned an invalid path.");
  }

  try {
    return await realpath(repoRoot);
  } catch {
    throw new Error("Unable to verify the active worktree root: the path could not be resolved.");
  }
}

export async function getCurrentBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<CurrentBranchInfo> {
  const args = ["symbolic-ref", "--quiet", "--short", "HEAD"];
  const result = await runGit(pi, ctx, args, { signal, timeout: GIT_STATUS_TIMEOUT_MS, allowFailure: true });
  if (result.code === 0) {
    const branch = trimOutput(result.stdout);
    if (!branch) throw new Error("Unable to determine current branch: git returned an empty branch name.");
    return { currentBranch: branch, detached: false };
  }

  const verify = await runGit(pi, ctx, ["rev-parse", "--verify", "HEAD"], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (verify.code === 0) return { currentBranch: null, detached: true };

  throw new Error(`Unable to determine current branch: ${safeOutput(result.stderr || verify.stderr) || "HEAD is invalid"}`);
}

export async function requireCurrentBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<string> {
  const current = await getCurrentBranch(pi, ctx, signal);
  if (current.detached || !current.currentBranch) {
    throw new Error("Cannot continue while HEAD is detached. Checkout a branch first.");
  }
  return current.currentBranch;
}

export async function getUpstreamBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<string | null> {
  const args = ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"];
  const result = await runGit(pi, ctx, args, { signal, timeout: GIT_STATUS_TIMEOUT_MS, allowFailure: true });
  if (result.code !== 0) return null;

  const upstream = trimOutput(result.stdout);
  return upstream || null;
}

interface ConfiguredUpstreamTarget {
  upstream: string;
  remote: string;
  remoteRef: string;
}

interface PushTarget {
  upstream: string | null;
  mode: "push" | "publish";
  remote: string;
  remoteRef: string;
  refspec: string;
  args: string[];
}

type UpstreamOperation = "fetch" | "pull" | "push" | "rebase";

function validateRemoteName(remote: string, operation: UpstreamOperation): void {
  if (!remote) throw new Error(`Unable to ${operation} current branch: upstream remote is missing.`);
  if (remote === ".") throw new Error(`Unable to ${operation} current branch: upstream is a local branch, not a remote.`);
  if (remote.startsWith("-")) throw new Error(`Unable to ${operation} current branch: upstream remote cannot start with '-'.`);
  if (remote.includes(":") || remote.includes("@")) {
    throw new Error(`Unable to ${operation} current branch: upstream remote name cannot be a URL or user-prefixed target.`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(remote) || /\s/u.test(remote)) {
    throw new Error(`Unable to ${operation} current branch: upstream remote contains whitespace or control characters.`);
  }
}

function normalizeRemoteHeadRef(mergeRef: string, operation: UpstreamOperation): string {
  if (!mergeRef.startsWith("refs/heads/")) {
    throw new Error(`Unable to ${operation} current branch: upstream merge ref is not a branch ref.`);
  }

  const branchName = mergeRef.slice("refs/heads/".length);
  validateBranchNameInput(branchName);
  return mergeRef;
}

async function getBranchConfigValue(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  currentBranch: string,
  key: "remote" | "merge",
  signal?: AbortSignal,
): Promise<string | null> {
  const result = await runGit(pi, ctx, ["config", "--get", `branch.${currentBranch}.${key}`], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (result.code !== 0) return null;

  const value = trimOutput(result.stdout);
  return value || null;
}

function remoteTrackingRef(upstream: string, remote: string): string {
  const prefix = `${remote}/`;
  if (!upstream.startsWith(prefix)) {
    throw new Error("Unable to fetch current branch: configured upstream does not match its remote.");
  }

  const trackingBranch = upstream.slice(prefix.length);
  validateBranchNameInput(trackingBranch, "Upstream branch name");
  return `refs/remotes/${upstream}`;
}

async function resolveConfiguredUpstreamTarget(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  currentBranch: string,
  operation: UpstreamOperation,
  signal?: AbortSignal,
): Promise<ConfiguredUpstreamTarget | null> {
  validateBranchNameInput(currentBranch);
  const upstream = await getUpstreamBranch(pi, ctx, signal);
  if (!upstream) return null;

  const remote = await getBranchConfigValue(pi, ctx, currentBranch, "remote", signal);
  const mergeRef = await getBranchConfigValue(pi, ctx, currentBranch, "merge", signal);
  if (!remote || !mergeRef) {
    throw new Error(`Unable to ${operation} current branch: upstream exists but branch remote/merge configuration is incomplete.`);
  }

  validateRemoteName(remote, operation);
  return {
    upstream,
    remote,
    remoteRef: normalizeRemoteHeadRef(mergeRef, operation),
  };
}

async function resolvePushTarget(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  currentBranch: string,
  signal?: AbortSignal,
): Promise<PushTarget> {
  const upstreamTarget = await resolveConfiguredUpstreamTarget(pi, ctx, currentBranch, "push", signal);
  if (!upstreamTarget) {
    const remoteRef = `refs/heads/${currentBranch}`;
    return {
      upstream: null,
      mode: "publish",
      remote: "origin",
      remoteRef,
      refspec: currentBranch,
      args: ["push", "--set-upstream", "origin", currentBranch],
    };
  }

  const sameNameRef = `refs/heads/${currentBranch}`;
  if (
    upstreamTarget.remoteRef !== sameNameRef &&
    await isIntegrationBranch(pi, ctx, upstreamTarget.remote, upstreamTarget.remoteRef, signal)
  ) {
    // A feature branch tracking the default or an integration branch (created
    // from origin/main with tracking) would push straight onto it. Publish to
    // the same-named branch instead and track that; the result reports the
    // previous upstream.
    const refspec = `HEAD:${sameNameRef}`;
    return {
      upstream: upstreamTarget.upstream,
      mode: "publish",
      remote: upstreamTarget.remote,
      remoteRef: sameNameRef,
      refspec,
      args: ["push", "--set-upstream", upstreamTarget.remote, refspec],
    };
  }

  const refspec = `HEAD:${upstreamTarget.remoteRef}`;
  return {
    ...upstreamTarget,
    mode: "push",
    refspec,
    args: ["push", upstreamTarget.remote, refspec],
  };
}

const INTEGRATION_BRANCH_NAMES = new Set(["main", "master", "trunk", "develop"]);

async function isIntegrationBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  remote: string,
  remoteRef: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const branch = remoteRef.slice("refs/heads/".length);
  if (INTEGRATION_BRANCH_NAMES.has(branch)) return true;
  return remote === "origin" && branch === await getOriginDefaultBranch(pi, ctx, signal);
}

export async function hasWorkingTreeChanges(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await runGit(pi, ctx, ["status", "--porcelain=v1", "--branch"], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  return result.stdout
    .split("\n")
    .some((line) => line.length > 0 && !line.startsWith("## "));
}

const TRACKED_CHANGE_PATH_LIMIT = 5;

/**
 * Refuses when tracked files have staged, unstaged, or unmerged changes. Untracked
 * files (a local .env, editor or tool state) never block: git itself refuses a
 * switch, pull, rebase, or merge that would overwrite one.
 */
export async function requireNoTrackedChanges(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  operation: string,
  signal?: AbortSignal,
): Promise<void> {
  const result = await runGit(pi, ctx, ["status", "--porcelain=v1", "--branch"], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  // Display only: git quotes unusual paths and shows renames as "old -> new".
  const paths = result.stdout
    .split("\n")
    .filter((line) => line.length > 3 && !line.startsWith("## ") && !line.startsWith("?? ") && !line.startsWith("!! "))
    .map((line) => line.slice(3));
  if (paths.length === 0) return;
  const shown = paths.slice(0, TRACKED_CHANGE_PATH_LIMIT).map((path) => JSON.stringify(safeDetail(path))).join(", ");
  const more = paths.length > TRACKED_CHANGE_PATH_LIMIT ? ` and ${paths.length - TRACKED_CHANGE_PATH_LIMIT} more` : "";
  throw new Error(`Tracked files have uncommitted changes; ${operation} refused: ${shown}${more}. Untracked files do not block ${operation}.`);
}

export interface WorkingTreeStatus {
  workingTree: WorkingTreeDetails;
  unstagedChanges: GitFileChangeSummary;
}

const UNMERGED_GIT_STATUSES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const GIT_STATUS_CODE_PATTERN = /^[ MADRCUT?!]{2}$/u;
const GIT_LOG_FIELD_SEPARATOR = "\u001f";
const NUL_SEPARATOR = "\u0000";
const GIT_LOG_FORMAT = `%x00%H%x1f%h%x1f%ad%x1f%s`;
const GIT_WORKTREE_REMOVAL_IGNORED_STATUS_ARGS = [
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=normal",
  "--ignored=matching",
];

function truncateGitContextValue(value: string): string {
  if (value.length <= GIT_CONTEXT_VALUE_LIMIT_CHARS) return value;

  let end = GIT_CONTEXT_VALUE_LIMIT_CHARS - 1;
  const lastCodePoint = value.codePointAt(end - 1);
  if (lastCodePoint !== undefined && lastCodePoint > 0xffff) end -= 1;
  return `${value.slice(0, end)}…`;
}

function escapeGitContextControlCharacter(character: string): string {
  const codePoint = character.codePointAt(0);
  return codePoint === undefined ? "" : String.raw`\u${codePoint.toString(16).padStart(4, "0")}`;
}

function safeGitContextValue(value: string): string {
  const redacted = redactSecrets(value);
  const escaped = redacted.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, escapeGitContextControlCharacter);
  return truncateGitContextValue(escaped);
}

interface ParsedWorktreeRecord {
  rawPath: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockReason: string | null;
  prunable: boolean;
  pruneReason: string | null;
}

interface WorktreeAttribute {
  key: string;
  value: string | null;
}

interface WorktreeRecordState extends ParsedWorktreeRecord {
  seen: Set<string>;
  headSeen: boolean;
  branchSeen: boolean;
}

function worktreeParseError(): TypeError {
  return new TypeError("Unable to parse worktrees: malformed git worktree output.");
}

function truncateWorktreeValue(value: string, limit: number): string {
  if (value.length <= limit) return value;

  let end = limit - 1;
  const lastCodePoint = value.codePointAt(end - 1);
  if (lastCodePoint !== undefined && lastCodePoint > 0xffff) end -= 1;
  return `${value.slice(0, end)}…`;
}

export function safeWorktreeValue(value: string, limit: number): string {
  const redacted = redactSecrets(value);
  const escaped = redacted.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, escapeGitContextControlCharacter);
  return truncateWorktreeValue(escaped, limit);
}

function splitWorktreeAttribute(line: string): WorktreeAttribute {
  const separator = line.indexOf(" ");
  if (separator < 0) return { key: line, value: null };
  return { key: line.slice(0, separator), value: line.slice(separator + 1) };
}

function assertUniqueWorktreeAttribute(seen: Set<string>, key: string): void {
  if (seen.has(key)) throw worktreeParseError();
  seen.add(key);
}

function createWorktreeRecordState(rawPath: string): WorktreeRecordState {
  return {
    rawPath,
    head: null,
    branch: null,
    detached: false,
    bare: false,
    locked: false,
    lockReason: null,
    prunable: false,
    pruneReason: null,
    seen: new Set<string>(),
    headSeen: false,
    branchSeen: false,
  };
}

function parseWorktreeHead(state: WorktreeRecordState, attribute: WorktreeAttribute): void {
  assertUniqueWorktreeAttribute(state.seen, attribute.key);
  if (attribute.value === null || !/^[0-9a-f]{40,64}$/iu.test(attribute.value)) {
    throw worktreeParseError();
  }
  state.head = attribute.value;
  state.headSeen = true;
}

function parseWorktreeBranch(state: WorktreeRecordState, attribute: WorktreeAttribute): void {
  assertUniqueWorktreeAttribute(state.seen, attribute.key);
  const prefix = "refs/heads/";
  if (!attribute.value?.startsWith(prefix)) throw worktreeParseError();
  const branchName = attribute.value.slice(prefix.length);
  if (!branchName) throw worktreeParseError();
  state.branch = branchName;
  state.branchSeen = true;
}

function parseDetachedWorktree(state: WorktreeRecordState, attribute: WorktreeAttribute): void {
  assertUniqueWorktreeAttribute(state.seen, attribute.key);
  if (attribute.value !== null) throw worktreeParseError();
  state.detached = true;
}

function parseBareWorktree(state: WorktreeRecordState, attribute: WorktreeAttribute): void {
  assertUniqueWorktreeAttribute(state.seen, attribute.key);
  if (attribute.value !== null) throw worktreeParseError();
  state.bare = true;
}

function parseLockedWorktree(state: WorktreeRecordState, attribute: WorktreeAttribute): void {
  assertUniqueWorktreeAttribute(state.seen, attribute.key);
  state.locked = true;
  state.lockReason = attribute.value
    ? safeWorktreeValue(attribute.value, GIT_WORKTREE_REASON_LIMIT_CHARS)
    : null;
}

function parsePrunableWorktree(state: WorktreeRecordState, attribute: WorktreeAttribute): void {
  assertUniqueWorktreeAttribute(state.seen, attribute.key);
  state.prunable = true;
  state.pruneReason = attribute.value
    ? safeWorktreeValue(attribute.value, GIT_WORKTREE_REASON_LIMIT_CHARS)
    : null;
}

function applyWorktreeAttribute(state: WorktreeRecordState, attribute: WorktreeAttribute): void {
  switch (attribute.key) {
    case "HEAD":
      parseWorktreeHead(state, attribute);
      break;
    case "branch":
      parseWorktreeBranch(state, attribute);
      break;
    case "detached":
      parseDetachedWorktree(state, attribute);
      break;
    case "bare":
      parseBareWorktree(state, attribute);
      break;
    case "locked":
      parseLockedWorktree(state, attribute);
      break;
    case "prunable":
      parsePrunableWorktree(state, attribute);
      break;
    case "worktree":
      throw worktreeParseError();
    default:
      break;
  }
}

function completeWorktreeRecord(state: WorktreeRecordState): ParsedWorktreeRecord {
  if (state.bare) {
    if (state.branchSeen || state.detached) throw worktreeParseError();
  } else if (!state.headSeen || state.branchSeen === state.detached) {
    throw worktreeParseError();
  }

  return {
    rawPath: state.rawPath,
    head: state.head,
    branch: state.branch,
    detached: state.detached,
    bare: state.bare,
    locked: state.locked,
    lockReason: state.lockReason,
    prunable: state.prunable,
    pruneReason: state.pruneReason,
  };
}

function parseWorktreeRecord(lines: string[]): ParsedWorktreeRecord {
  const worktreeLine = lines[0];
  if (!worktreeLine?.startsWith("worktree ")) throw worktreeParseError();

  const rawPath = worktreeLine.slice("worktree ".length);
  if (!rawPath || !isAbsolute(rawPath)) throw worktreeParseError();

  const state = createWorktreeRecordState(rawPath);
  for (const line of lines.slice(1)) {
    applyWorktreeAttribute(state, splitWorktreeAttribute(line));
  }
  return completeWorktreeRecord(state);
}

function splitWorktreeRecords(output: string): string[][] {
  if (Buffer.byteLength(output, "utf8") > GIT_WORKTREE_RAW_OUTPUT_LIMIT_BYTES) {
    throw new TypeError("Unable to parse worktrees: git worktree output exceeded the safety limit.");
  }

  const records: string[][] = [];
  let current: string[] = [];
  for (const field of output.split(NUL_SEPARATOR)) {
    if (field.length > 0) {
      current.push(field);
      continue;
    }
    if (current.length > 0) {
      records.push(current);
      current = [];
    }
  }
  if (current.length > 0) records.push(current);
  if (records.length === 0) throw worktreeParseError();
  return records;
}

function parseWorktreeRecords(output: string): ParsedWorktreeRecord[] {
  const records: ParsedWorktreeRecord[] = [];
  for (const lines of splitWorktreeRecords(output)) records.push(parseWorktreeRecord(lines));
  return records;
}

function worktreeEntry(record: ParsedWorktreeRecord, index: number, current: boolean): WorktreeEntry {
  return {
    path: safeWorktreeValue(record.rawPath, GIT_WORKTREE_PATH_LIMIT_CHARS),
    head: record.head,
    branch: record.branch === null ? null : safeWorktreeValue(record.branch, GIT_CONTEXT_VALUE_LIMIT_CHARS),
    detached: record.detached,
    bare: record.bare,
    locked: record.locked,
    lockReason: record.lockReason,
    prunable: record.prunable,
    pruneReason: record.pruneReason,
    main: index === 0,
    current,
  };
}

export function parseWorktreePorcelain(output: string): Pick<ListWorktreesDetails, "worktrees" | "omitted"> {
  const records = parseWorktreeRecords(output);
  const worktrees: WorktreeEntry[] = [];
  const returnedCount = Math.min(records.length, GIT_WORKTREE_ENTRY_LIMIT);
  for (let index = 0; index < returnedCount; index += 1) {
    worktrees.push(worktreeEntry(records[index], index, false));
  }
  return { worktrees, omitted: records.length - returnedCount };
}

export interface LocalBranchWorktreeOccupancy {
  branchName: string;
  completeInventoryInspected: true;
  occupied: boolean;
  matchingWorktreeCount: number;
}

export interface PresentDirectLocalBranchRef {
  status: "present";
  branchName: string;
  fullRef: string;
  objectId: string;
}

export interface AbsentDirectLocalBranchRef {
  status: "absent";
  branchName: string;
  fullRef: string;
}

export type DirectLocalBranchRefInspection =
  | PresentDirectLocalBranchRef
  | AbsentDirectLocalBranchRef;

interface WorktreeInventoryEntry {
  record: ParsedWorktreeRecord;
  index: number;
  canonicalPath: string | null;
}

interface WorktreeInventory {
  repoRoot: string;
  canonicalCurrentPath: string;
  entries: WorktreeInventoryEntry[];
}

interface ResolvedWorktreeRemovalTarget {
  repoRoot: string;
  canonicalPath: string;
  entry: WorktreeInventoryEntry;
  current: boolean;
  inventory: WorktreeInventory;
}

interface PreparedWorktreeCreation {
  inventory: WorktreeInventory;
  commonGitDir: string;
  canonicalPath: string;
}

export interface WorktreeCreationPathValidation {
  repoRoot: string;
  commonGitDir: string;
  canonicalPath: string;
}

export interface WorktreeRemovalPathValidation {
  repoRoot: string;
  canonicalPath: string;
  worktree: WorktreeEntry;
}

function filesystemErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function isMissingFilesystemPath(error: unknown): boolean {
  const code = filesystemErrorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function safeWorktreePathLabel(path: string): string {
  return JSON.stringify(safeWorktreeValue(path, GIT_WORKTREE_PATH_LIMIT_CHARS));
}

function safeWorktreeBranchLabel(branchName: string): string {
  return JSON.stringify(safeWorktreeValue(branchName, GIT_CONTEXT_VALUE_LIMIT_CHARS));
}

export function isLosslessGitMetadata(value: string, limit: number): boolean {
  return safeWorktreeValue(value, limit) === value;
}

export function requireLosslessWorktreeIdentity(
  value: string,
  identity: "cwd" | "branch",
): string {
  const limit = identity === "cwd" ? GIT_WORKTREE_PATH_LIMIT_CHARS : GIT_CONTEXT_VALUE_LIMIT_CHARS;
  if (isLosslessGitMetadata(value, limit)) return value;

  const label = identity === "cwd" ? "canonical worktree path" : "local branch name";
  throw new Error(
    `The ${label} cannot be returned safely and losslessly. Use a value of at most ${limit} characters without credential-like token text or control/format characters.`,
  );
}

export function validateWorktreePathInput(worktreePath: unknown): string {
  if (typeof worktreePath !== "string") throw new TypeError("worktreePath must be a string.");
  if (worktreePath.trim().length === 0) throw new Error("worktreePath is required and cannot be blank.");
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(worktreePath)) {
    throw new Error("worktreePath cannot contain NUL, newline, or control characters.");
  }
  if (!isAbsolute(worktreePath)) throw new Error("worktreePath must be an absolute path.");

  const normalizedPath = normalize(worktreePath);
  if (!basename(normalizedPath)) throw new Error("worktreePath must identify a destination below a parent directory.");
  return normalizedPath;
}

export async function canonicalizePathAllowMissing(path: string): Promise<string | null> {
  let candidate = normalize(path);
  const suffix: string[] = [];

  for (;;) {
    try {
      const canonicalAncestor = await realpath(candidate);
      return suffix.length === 0 ? canonicalAncestor : join(canonicalAncestor, ...suffix);
    } catch (error) {
      if (!isMissingFilesystemPath(error)) return null;
      const parent = dirname(candidate);
      if (parent === candidate) return null;
      suffix.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

async function resolveWorktreeInventoryEntry(
  record: ParsedWorktreeRecord,
  index: number,
): Promise<WorktreeInventoryEntry> {
  const canonicalPath = await canonicalizePathAllowMissing(record.rawPath);
  return { record, index, canonicalPath };
}

export async function collectWorktreeInventory(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<WorktreeInventory> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const args = ["worktree", "list", "--porcelain", "-z"];
  const result = await runGit(pi, { cwd: repoRoot }, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  const records = parseWorktreeRecords(result.stdout);
  const canonicalCurrentPath = await canonicalizePathAllowMissing(repoRoot);
  if (!canonicalCurrentPath) {
    throw new Error("Unable to inspect worktrees: current repository path could not be resolved.");
  }

  const entryPromises: Promise<WorktreeInventoryEntry>[] = [];
  for (const [index, record] of records.entries()) {
    entryPromises.push(resolveWorktreeInventoryEntry(record, index));
  }
  const entries = await Promise.all(entryPromises);
  return { repoRoot, canonicalCurrentPath, entries };
}

export function pathIsInsideOrEqual(candidatePath: string, boundaryPath: string): boolean {
  const relation = relative(boundaryPath, candidatePath);
  return relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
}

async function requireCanonicalCreationParent(parentPath: string): Promise<string> {
  try {
    // lstat distinguishes a missing directory from a dangling symlink.
    await lstat(parentPath);
  } catch (error) {
    if (filesystemErrorCode(error) === "ENOTDIR") {
      throw new Error(`worktreePath parent ${safeWorktreePathLabel(parentPath)} must be a directory.`);
    }
    const ancestorPath = dirname(parentPath);
    if (filesystemErrorCode(error) !== "ENOENT" || ancestorPath === parentPath) {
      throw new Error(`worktreePath parent ${safeWorktreePathLabel(parentPath)} could not be inspected.`);
    }
    // Resolve missing ancestors without writing; Git creates them after preflight.
    return join(await requireCanonicalCreationParent(ancestorPath), basename(parentPath));
  }

  let canonicalParent: string;
  try {
    canonicalParent = await realpath(parentPath);
  } catch {
    throw new Error(`worktreePath parent ${safeWorktreePathLabel(parentPath)} could not be resolved.`);
  }
  let parentStats;
  try {
    parentStats = await stat(canonicalParent);
  } catch {
    throw new Error(`worktreePath parent ${safeWorktreePathLabel(parentPath)} could not be inspected.`);
  }
  if (!parentStats.isDirectory()) {
    throw new Error(`worktreePath parent ${safeWorktreePathLabel(parentPath)} must be a directory.`);
  }
  return canonicalParent;
}

async function requireCanonicalCreationPath(worktreePath: string): Promise<string> {
  const canonicalParent = await requireCanonicalCreationParent(dirname(worktreePath));
  const canonicalPath = join(canonicalParent, basename(worktreePath));
  try {
    await lstat(canonicalPath);
  } catch (error) {
    if (filesystemErrorCode(error) === "ENOENT") return canonicalPath;
    throw new Error(`worktreePath destination ${safeWorktreePathLabel(canonicalPath)} could not be inspected.`);
  }
  throw new Error(`worktreePath destination ${safeWorktreePathLabel(canonicalPath)} already exists.`);
}

function stripSingleLineTerminator(value: string): string {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

export async function getCanonicalCommonGitDirectory(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<string> {
  const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const result = await runGit(pi, ctx, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  const commonGitDir = stripSingleLineTerminator(result.stdout);
  if (
    !commonGitDir ||
    !isAbsolute(commonGitDir) ||
    /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(commonGitDir)
  ) {
    throw new Error("Unable to verify repository identity: Git returned an invalid common directory.");
  }

  try {
    return await realpath(commonGitDir);
  } catch {
    throw new Error("Unable to verify repository identity: the common Git directory could not be resolved.");
  }
}

export type GitOperationKind = "merge" | "rebase" | "cherry-pick" | "revert" | "sequencer";

export interface GitOperationState {
  active: GitOperationKind[];
  mergeHeadPresent: boolean;
}

// AUTO_MERGE is no marker: merge-ort leaves it behind after a merge ended, with no MERGE_HEAD.
const GIT_OPERATION_MARKERS: ReadonlyArray<readonly [path: string, operation: GitOperationKind]> = [
  ["MERGE_HEAD", "merge"],
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["sequencer", "sequencer"],
];

async function gitOperationMarkerExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissingFilesystemPath(error)) return false;
    throw new Error("Unable to inspect repository operation state: a Git state path could not be inspected.");
  }
}

export async function getGitOperationState(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<GitOperationState> {
  const args = ["rev-parse", "--path-format=absolute"];
  for (const [path] of GIT_OPERATION_MARKERS) args.push("--git-path", path);
  const result = await runGit(pi, ctx, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  const paths = stripSingleLineTerminator(result.stdout).split(/\r?\n/u);
  if (
    paths.length !== GIT_OPERATION_MARKERS.length ||
    paths.some((path) => !isAbsolute(path) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path))
  ) {
    throw new Error("Unable to inspect repository operation state: Git returned invalid state paths.");
  }

  const active: GitOperationKind[] = [];
  const presentMarkers = await Promise.all(paths.map(gitOperationMarkerExists));
  for (const [index, present] of presentMarkers.entries()) {
    if (!present) continue;
    const operation = GIT_OPERATION_MARKERS[index][1];
    if (!active.includes(operation)) active.push(operation);
  }
  return {
    active,
    mergeHeadPresent: presentMarkers[0] === true,
  };
}

async function prepareWorktreeCreation(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  worktreePath: unknown,
  signal?: AbortSignal,
): Promise<PreparedWorktreeCreation> {
  const normalizedPath = validateWorktreePathInput(worktreePath);
  const canonicalPath = await requireCanonicalCreationPath(normalizedPath);
  const inventory = await collectWorktreeInventory(pi, ctx, signal);

  for (const entry of inventory.entries) {
    if (!entry.canonicalPath) {
      throw new Error("Unable to validate worktree path: a registered worktree path could not be resolved.");
    }
    if (pathIsInsideOrEqual(canonicalPath, entry.canonicalPath)) {
      throw new Error("worktreePath destination cannot be inside a registered worktree.");
    }
  }

  const commonGitDir = await getCanonicalCommonGitDirectory(
    pi,
    { cwd: inventory.repoRoot },
    signal,
  );
  if (pathIsInsideOrEqual(canonicalPath, commonGitDir)) {
    throw new Error("worktreePath destination cannot be inside the repository common Git directory.");
  }

  return { inventory, commonGitDir, canonicalPath };
}

export async function validateWorktreeCreationPath(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  worktreePath: unknown,
  signal?: AbortSignal,
): Promise<WorktreeCreationPathValidation> {
  const prepared = await prepareWorktreeCreation(pi, ctx, worktreePath, signal);
  return {
    repoRoot: prepared.inventory.repoRoot,
    commonGitDir: prepared.commonGitDir,
    canonicalPath: prepared.canonicalPath,
  };
}

async function resolveWorktreeRemovalTarget(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  worktreePath: unknown,
  signal?: AbortSignal,
): Promise<ResolvedWorktreeRemovalTarget> {
  const normalizedPath = validateWorktreePathInput(worktreePath);
  const canonicalPath = await canonicalizePathAllowMissing(normalizedPath);
  if (!canonicalPath) throw new Error("worktreePath could not be resolved for removal.");

  const inventory = await collectWorktreeInventory(pi, ctx, signal);
  const matches: WorktreeInventoryEntry[] = [];
  for (const entry of inventory.entries) {
    if (entry.canonicalPath === canonicalPath) matches.push(entry);
  }
  if (matches.length !== 1) {
    throw new Error("worktreePath must exactly match a registered worktree in the current repository.");
  }

  const entry = matches[0];
  return {
    repoRoot: inventory.repoRoot,
    canonicalPath,
    entry,
    current: canonicalPath === inventory.canonicalCurrentPath,
    inventory,
  };
}

export async function validateWorktreeRemovalPath(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  worktreePath: unknown,
  signal?: AbortSignal,
): Promise<WorktreeRemovalPathValidation> {
  const resolved = await resolveWorktreeRemovalTarget(pi, ctx, worktreePath, signal);
  return {
    repoRoot: resolved.repoRoot,
    canonicalPath: resolved.canonicalPath,
    worktree: worktreeEntry(resolved.entry.record, resolved.entry.index, resolved.current),
  };
}

/** Resolves an explicit worktreePath to the root of a live, non-bare worktree of the repository at ctx.cwd. */
export async function resolveRepositoryWorktreeCwd(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  worktreePath: unknown,
  signal?: AbortSignal,
): Promise<string> {
  const { canonicalPath, worktree } = await validateWorktreeRemovalPath(pi, ctx, worktreePath, signal);
  if (worktree.bare || worktree.prunable) {
    throw new Error("worktreePath must be an existing, non-bare worktree of the current repository.");
  }
  const targetCtx = { cwd: canonicalPath };
  if (await getCanonicalGitWorktreeRoot(pi, targetCtx, signal) !== canonicalPath ||
      await getCanonicalCommonGitDirectory(pi, targetCtx, signal) !== await getCanonicalCommonGitDirectory(pi, ctx, signal)) {
    throw new Error("worktreePath must be the root of a worktree of the current repository.");
  }
  return requireLosslessWorktreeIdentity(canonicalPath, "cwd");
}

const GIT_BRANCH_FORMAT = "%(refname)%00%(objectname)%00%(HEAD)%00%(upstream)%00%(symref)%00%(upstream:track)";

function branchTrackingCounts(upstream: string, track: string): AheadBehindCount {
  if (!upstream || track === "[gone]") return { ahead: null, behind: null };
  if (track !== "" && !/^\[(?:ahead \d+(?:, behind \d+)?|behind \d+)\]$/u.test(track)) {
    throw new TypeError("Unable to parse branches: malformed upstream counts.");
  }
  const ahead = Number(/ahead (\d+)/u.exec(track)?.[1] ?? 0);
  const behind = Number(/behind (\d+)/u.exec(track)?.[1] ?? 0);
  if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) throw new TypeError("Unable to parse branches: invalid upstream counts.");
  return { ahead, behind };
}

function parseBranchRecord(record: string): BranchEntry {
  const fields = record.split(NUL_SEPARATOR);
  if (fields.length !== 6) throw new TypeError("Unable to parse branches: malformed ref output.");
  const [fullRef, head, current, upstream, symbolicTarget, track] = fields;
  const kind = fullRef.startsWith("refs/heads/") ? "local" : "remote-tracking";
  const prefix = kind === "local" ? "refs/heads/" : "refs/remotes/";
  if (!fullRef.startsWith(prefix) || fullRef.length === prefix.length ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(head) || !["*", " "].includes(current)) {
    throw new TypeError("Unable to parse branches: malformed ref output.");
  }
  return {
    name: safeGitContextValue(fullRef.slice(prefix.length)),
    fullRef: safeGitContextValue(fullRef),
    kind,
    head,
    current: current === "*",
    upstream: upstream ? safeGitContextValue(upstream) : null,
    ...branchTrackingCounts(upstream, track),
    symbolicTarget: symbolicTarget ? safeGitContextValue(symbolicTarget) : null,
    worktreePaths: [],
  };
}

export function parseBranchRefs(output: string): Pick<ListBranchesDetails, "branches" | "omitted"> {
  if (Buffer.byteLength(output, "utf8") > GIT_BRANCH_RAW_OUTPUT_LIMIT_BYTES) {
    throw new TypeError("Unable to parse branches: ref output exceeded the safety limit.");
  }
  const records = output.endsWith("\n") ? output.slice(0, -1).split("\n") : output.split("\n");
  if (records.length === 1 && records[0] === "") return { branches: [], omitted: 0 };
  const branches: BranchEntry[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const branch = parseBranchRecord(record);
    const rawRef = record.split(NUL_SEPARATOR, 1)[0];
    if (seen.has(rawRef)) throw new TypeError("Unable to parse branches: duplicate ref output.");
    seen.add(rawRef);
    if (branches.length < GIT_BRANCH_ENTRY_LIMIT) branches.push(branch);
  }
  return { branches, omitted: records.length - branches.length };
}

function validateBranchFilters(filters: ListBranchesToolInput): void {
  if (filters.kind !== undefined && filters.kind !== "local" && filters.kind !== "remote-tracking") {
    throw new TypeError("list_branches kind must be 'local' or 'remote-tracking'.");
  }
  if (filters.patterns === undefined) return;
  if (!Array.isArray(filters.patterns) || filters.patterns.length === 0 || filters.patterns.length > GIT_BRANCH_PATTERN_LIMIT) {
    throw new TypeError(`list_branches patterns must contain 1 to ${GIT_BRANCH_PATTERN_LIMIT} strings.`);
  }
  for (const pattern of filters.patterns) {
    if (typeof pattern !== "string" || !pattern.trim() || pattern.length > GIT_CONTEXT_VALUE_LIMIT_CHARS ||
        /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(pattern) || pattern.startsWith("-")) {
      throw new TypeError("list_branches patterns must be nonblank, bounded strings without leading '-' or control characters.");
    }
  }
}

async function readBranchScope(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  patterns: string[],
  signal: AbortSignal | undefined,
  kind: string,
): Promise<string> {
  const result = await runGit(pi, ctx, [
    "branch", "--list", "--no-color", "--no-column", "--sort=refname",
    // Detached/rebasing pseudo-branches are not refs; render them as empty lines.
    `--format=%(if:equals=refs)%(refname:rstrip=-1)%(then)${GIT_BRANCH_FORMAT}%(end)`,
    ...(kind === "remote-tracking" ? ["--remotes"] : []), "--", ...patterns,
  ], { signal });
  return result.stdout;
}

async function readFilteredBranchRefs(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  filters: ListBranchesToolInput,
  signal?: AbortSignal,
): Promise<string> {
  const kinds = filters.kind === undefined ? ["local", "remote-tracking"] : [filters.kind];
  if (filters.patterns === undefined) {
    const prefixes = kinds.map((kind) => kind === "local" ? "refs/heads/" : "refs/remotes/");
    const result = await runGit(pi, ctx, [
      "for-each-ref", "--sort=refname", `--format=${GIT_BRANCH_FORMAT}`, ...prefixes,
    ], { signal });
    return result.stdout;
  }

  // Git applies branch-list glob semantics before the raw-output and entry limits.
  // Separate scopes keep remote names as origin/topic, not remotes/origin/topic.
  const outputs = await Promise.all(kinds.map(readBranchScope.bind(undefined, pi, ctx, filters.patterns, signal)));
  let output = "";
  for (const scopeOutput of outputs) {
    if (Buffer.byteLength(output, "utf8") + Buffer.byteLength(scopeOutput, "utf8") > GIT_BRANCH_RAW_OUTPUT_LIMIT_BYTES) {
      throw new TypeError("Unable to parse branches: ref output exceeded the safety limit.");
    }
    for (const record of scopeOutput.split("\n")) {
      if (record !== "") output += `${record}\n`;
    }
  }
  return output;
}

export async function listBranches(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
  filters: ListBranchesToolInput = {},
): Promise<ListBranchesDetails> {
  validateBranchFilters(filters);
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };
  const output = await readFilteredBranchRefs(pi, rootCtx, filters, signal);
  const parsed = parseBranchRefs(output);
  const inventory = await collectWorktreeInventory(pi, rootCtx, signal);
  const rawRecords = output.split("\n");
  for (const [index, branch] of parsed.branches.entries()) {
    if (branch.kind !== "local") continue;
    const rawName = rawRecords[index].split(NUL_SEPARATOR, 1)[0].slice("refs/heads/".length);
    for (const entry of inventory.entries) {
      if (entry.record.branch === rawName) {
        branch.worktreePaths.push(safeWorktreeValue(entry.record.rawPath, GIT_WORKTREE_PATH_LIMIT_CHARS));
      }
    }
  }
  return { action: "list_branches", repoRoot: safeGitContextValue(repoRoot), ...parsed };
}

export async function listWorktrees(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<ListWorktreesDetails> {
  const inventory = await collectWorktreeInventory(pi, ctx, signal);
  const worktrees: WorktreeEntry[] = [];
  const returnedCount = Math.min(inventory.entries.length, GIT_WORKTREE_ENTRY_LIMIT);
  for (let index = 0; index < returnedCount; index += 1) {
    const entry = inventory.entries[index];
    worktrees.push(
      worktreeEntry(entry.record, entry.index, entry.canonicalPath === inventory.canonicalCurrentPath),
    );
  }

  return {
    action: "list_worktrees",
    repoRoot: safeWorktreeValue(inventory.repoRoot, GIT_WORKTREE_PATH_LIMIT_CHARS),
    worktrees,
    omitted: inventory.entries.length - returnedCount,
  };
}

export async function inspectLocalBranchWorktreeOccupancy(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  signal?: AbortSignal,
): Promise<LocalBranchWorktreeOccupancy> {
  validateBranchNameInput(branchName);
  requireLosslessWorktreeIdentity(branchName, "branch");
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const args = ["worktree", "list", "--porcelain", "-z"];
  const result = await runGit(pi, { cwd: repoRoot }, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  const records = parseWorktreeRecords(result.stdout);
  let matchingWorktreeCount = 0;
  for (const record of records) {
    if (record.branch === branchName) matchingWorktreeCount += 1;
  }
  return {
    branchName,
    completeInventoryInspected: true,
    occupied: matchingWorktreeCount > 0,
    matchingWorktreeCount,
  };
}

function validateCreateWorktreeMode(branchMode: unknown): asserts branchMode is CreateWorktreeMode {
  if (branchMode !== "new" && branchMode !== "existing") {
    throw new Error("branchMode must be either 'new' or 'existing'.");
  }
}

async function getCurrentHeadCommit(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<string> {
  const args = ["rev-parse", "--verify", "HEAD^{commit}"];
  const result = await runGit(pi, ctx, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  const head = trimOutput(result.stdout);
  if (result.code !== 0 || !/^[0-9a-f]{40,64}$/iu.test(head)) {
    throw new Error("Current HEAD must resolve to a valid commit before creating a worktree.");
  }
  return head;
}

function requireSourceWorktreeEntry(
  inventory: WorktreeInventory,
  source: CurrentBranchInfo,
  sourceHead: string,
): WorktreeInventoryEntry {
  const matches = inventory.entries.filter(
    (entry) => entry.canonicalPath === inventory.canonicalCurrentPath,
  );
  if (matches.length !== 1) {
    throw new Error("Unable to verify the source worktree in the current repository inventory.");
  }

  const sourceEntry = matches[0];
  const record = sourceEntry.record;
  const branchMatches = source.detached
    ? record.detached && record.branch === null
    : !record.detached && record.branch === source.currentBranch;
  if (
    record.bare ||
    record.head?.toLowerCase() !== sourceHead.toLowerCase() ||
    !branchMatches
  ) {
    throw new Error("Unable to verify the source branch and HEAD against the worktree inventory.");
  }
  return sourceEntry;
}

function branchIsCheckedOut(inventory: WorktreeInventory, branchName: string): boolean {
  return inventory.entries.some((entry) => entry.record.branch === branchName);
}

function requireCreatedWorktreeEntry(
  inventory: WorktreeInventory,
  canonicalPath: string,
  branchName: string,
  expectedHead: string,
): VerifiedLinkedWorktreeEntry {
  const matches = inventory.entries.filter((entry) => entry.canonicalPath === canonicalPath);
  if (matches.length !== 1) {
    throw new Error("The created destination was not registered exactly once in the worktree inventory.");
  }

  const matched = matches[0];
  const record = matched.record;
  const current = canonicalPath === inventory.canonicalCurrentPath;
  if (
    matched.index === 0 ||
    current ||
    record.head?.toLowerCase() !== expectedHead.toLowerCase() ||
    record.branch !== branchName ||
    record.detached ||
    record.bare ||
    record.locked ||
    record.prunable
  ) {
    throw new Error("The created worktree did not match the requested path, local branch, and HEAD.");
  }

  return {
    path: canonicalPath,
    head: record.head,
    branch: branchName,
    detached: false,
    bare: false,
    locked: false,
    lockReason: null,
    prunable: false,
    pruneReason: null,
    main: false,
    current: false,
  };
}

async function inspectWorktreeState(
  pi: Pick<ExtensionAPI, "exec">,
  canonicalPath: string,
  signal?: AbortSignal,
): Promise<WorkingTreeDetails> {
  const args = ["status", "--porcelain=v1", "-z", "--untracked-files=normal"];
  const result = await runGit(pi, { cwd: canonicalPath }, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  return parseWorkingTreeStatus(result.stdout).workingTree;
}

async function inspectCreatedWorktree(
  pi: Pick<ExtensionAPI, "exec">,
  canonicalPath: string,
  signal?: AbortSignal,
): Promise<WorkingTreeDetails> {
  const workingTree = await inspectWorktreeState(pi, canonicalPath, signal);
  if (workingTree.state !== "clean") {
    throw new Error("The created worktree was not clean after checkout.");
  }
  return workingTree;
}

function worktreeCreationFailure(
  error: unknown,
  canonicalPath: string,
  branchName: string,
): Error {
  const rawReason = error instanceof Error ? error.message : String(error);
  const reason = safeOutput(rawReason, [canonicalPath, branchName]);
  const reasonText = reason ? ` Reason: ${reason}` : "";
  return new Error(
    `Worktree creation at ${safeWorktreePathLabel(canonicalPath)} did not complete with verified postconditions.${reasonText} ` +
    "The repository and destination should be inspected; no automatic cleanup was attempted.",
  );
}

export async function resolveWorktreeBaseCommit(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  baseRef: string,
  signal?: AbortSignal,
): Promise<string> {
  // baseRef is a read-only start point: it is resolved to a commit before mutation and
  // is never checked out, reset, or otherwise modified.
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(baseRef)) {
    const result = await runGit(pi, ctx, ["rev-parse", "--verify", `${baseRef}^{commit}`], {
      signal,
      timeout: GIT_STATUS_TIMEOUT_MS,
      allowFailure: true,
    });
    const commit = trimOutput(result.stdout);
    if (result.code !== 0 || !/^[0-9a-f]{40,64}$/iu.test(commit)) {
      throw new Error(`baseRef ${safeWorktreeBranchLabel(baseRef)} does not resolve to an existing commit.`);
    }
    return commit;
  }

  await validateBranchName(pi, ctx, baseRef, signal);
  if (await localBranchExists(pi, ctx, baseRef, signal)) {
    return getLocalBranchCommit(pi, ctx, baseRef, signal);
  }
  if (await remoteTrackingRefExists(pi, ctx, baseRef, signal)) {
    return getRemoteTrackingRefCommit(pi, ctx, baseRef, signal);
  }
  throw new Error(
    `baseRef ${safeWorktreeBranchLabel(baseRef)} does not name an existing local branch, remote-tracking ref, or full commit.`,
  );
}

export async function createWorktree(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  worktreePath: unknown,
  branchName: string,
  branchMode: CreateWorktreeMode,
  signal?: AbortSignal,
  baseRef?: string,
): Promise<CreateWorktreeDetails> {
  validateCreateWorktreeMode(branchMode);
  if (baseRef !== undefined) {
    if (branchMode !== "new") {
      throw new Error("baseRef is only supported with branchMode 'new'; an existing local branch keeps its own commit.");
    }
    validateBranchNameInput(baseRef, "baseRef");
  }
  const requestedWorktreePath = validateWorktreePathInput(worktreePath);
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };

  return withRepositoryMutationQueue(repoRoot, async () => {
    const source = await getCurrentBranch(pi, rootCtx, signal);
    const sourceHead = await getCurrentHeadCommit(pi, rootCtx, signal);
    const prepared = await prepareWorktreeCreation(pi, rootCtx, requestedWorktreePath, signal);
    if (prepared.inventory.repoRoot !== repoRoot) {
      throw new Error("The current repository changed while preparing worktree creation.");
    }
    const handoffCwd = requireLosslessWorktreeIdentity(prepared.canonicalPath, "cwd");
    validateBranchNameInput(branchName);
    const handoffBranch = requireLosslessWorktreeIdentity(branchName, "branch");
    requireSourceWorktreeEntry(prepared.inventory, source, sourceHead);

    await validateBranchName(pi, rootCtx, branchName, signal);
    const branchExisted = await localBranchExists(pi, rootCtx, branchName, signal);
    if (branchMode === "new" && branchExisted) {
      throw new Error(`Local branch ${safeWorktreeBranchLabel(branchName)} already exists.`);
    }
    if (branchMode === "existing" && !branchExisted) {
      throw new Error(`Local branch ${safeWorktreeBranchLabel(branchName)} does not exist.`);
    }
    if (branchMode === "existing" && branchIsCheckedOut(prepared.inventory, branchName)) {
      throw new Error(`Local branch ${safeWorktreeBranchLabel(branchName)} is already checked out in a worktree.`);
    }

    const baseCommit = baseRef === undefined
      ? null
      : await resolveWorktreeBaseCommit(pi, rootCtx, baseRef, signal);
    const expectedHead = branchMode === "new"
      ? baseCommit ?? sourceHead
      : await getLocalBranchCommit(pi, rootCtx, branchName, signal);
    const args = branchMode === "new"
      ? ["worktree", "add", "-b", branchName, prepared.canonicalPath, baseCommit ?? "HEAD"]
      : ["worktree", "add", prepared.canonicalPath, branchName];

    try {
      await runGit(pi, rootCtx, args, {
        signal,
        timeout: GIT_WORKTREE_MUTATION_TIMEOUT_MS,
      });
      const afterInventory = await collectWorktreeInventory(pi, rootCtx, signal);
      if (
        afterInventory.repoRoot !== repoRoot ||
        afterInventory.canonicalCurrentPath !== prepared.inventory.canonicalCurrentPath
      ) {
        throw new Error("The source repository changed while verifying worktree creation.");
      }
      requireSourceWorktreeEntry(afterInventory, source, sourceHead);
      const worktree = requireCreatedWorktreeEntry(
        afterInventory,
        prepared.canonicalPath,
        branchName,
        expectedHead,
      );
      const workingTree = await inspectCreatedWorktree(pi, prepared.canonicalPath, signal);
      const displayCanonicalPath = safeWorktreeValue(handoffCwd, GIT_WORKTREE_PATH_LIMIT_CHARS);
      const displayBranchName = safeWorktreeValue(handoffBranch, GIT_CONTEXT_VALUE_LIMIT_CHARS);
      const summary = safeWorktreeValue(
        `Worktree ready at ${displayCanonicalPath} on branch ${displayBranchName} at ${worktree.head}.`,
        GIT_WORKTREE_SUMMARY_LIMIT_CHARS,
      );

      return {
        action: "create_worktree",
        repoRoot: safeWorktreeValue(repoRoot, GIT_WORKTREE_PATH_LIMIT_CHARS),
        request: {
          worktreePath: safeWorktreeValue(requestedWorktreePath, GIT_WORKTREE_PATH_LIMIT_CHARS),
          branchName: handoffBranch,
          branchMode,
          ...(baseRef === undefined
            ? {}
            : { baseRef: safeWorktreeValue(baseRef, GIT_CONTEXT_VALUE_LIMIT_CHARS) }),
        },
        verified: {
          before: {
            sourcePath: safeWorktreeValue(
              prepared.inventory.canonicalCurrentPath,
              GIT_WORKTREE_PATH_LIMIT_CHARS,
            ),
            sourceBranch: source.currentBranch === null
              ? null
              : safeWorktreeValue(source.currentBranch, GIT_CONTEXT_VALUE_LIMIT_CHARS),
            sourceDetached: source.detached,
            sourceHead,
            canonicalWorktreePath: handoffCwd,
            branchExisted,
            destinationRegistered: false,
          },
          after: {
            worktreePresent: true,
            worktree,
            workingTree,
          },
        },
        handoff: {
          cwd: handoffCwd,
          branch: handoffBranch,
          head: worktree.head,
          ready: true,
          summary,
        },
      };
    } catch (error) {
      throw worktreeCreationFailure(error, prepared.canonicalPath, branchName);
    }
  });
}

function requireRemovableWorktreeEntry(
  resolved: ResolvedWorktreeRemovalTarget,
): VerifiedLinkedWorktreeEntry {
  const record = resolved.entry.record;
  if (resolved.entry.index === 0) throw new Error("The main worktree cannot be removed.");
  if (resolved.current) throw new Error("The current worktree cannot be removed.");
  if (record.bare) throw new Error("A bare worktree entry cannot be removed.");
  if (record.locked) throw new Error("A locked worktree cannot be removed.");
  if (record.prunable) throw new Error("A prunable or missing worktree cannot be removed.");
  if (record.detached || record.branch === null) {
    throw new Error("A detached worktree cannot be removed by this operation.");
  }
  if (record.head === null) throw new Error("The target worktree HEAD could not be verified.");

  return {
    path: resolved.canonicalPath,
    head: record.head,
    branch: record.branch,
    detached: false,
    bare: false,
    locked: false,
    lockReason: null,
    prunable: false,
    pruneReason: null,
    main: false,
    current: false,
  };
}

async function requirePresentWorktreeDirectory(canonicalPath: string): Promise<void> {
  let targetStats;
  try {
    targetStats = await stat(canonicalPath);
  } catch {
    throw new Error(`Worktree ${safeWorktreePathLabel(canonicalPath)} is missing and cannot be removed.`);
  }
  if (!targetStats.isDirectory()) {
    throw new Error(`Worktree ${safeWorktreePathLabel(canonicalPath)} is not a directory.`);
  }

  let resolvedPath: string;
  try {
    resolvedPath = await realpath(canonicalPath);
  } catch {
    throw new Error(`Worktree ${safeWorktreePathLabel(canonicalPath)} could not be resolved.`);
  }
  if (resolvedPath !== canonicalPath) {
    throw new Error("The target worktree path changed while preparing removal.");
  }
}

interface WorktreeRemovalStatus {
  workingTree: WorkingTreeDetails;
  ignoredPaths: string[];
  changedPaths: string[];
}

function compareIgnoredPaths(left: string, right: string): number {
  return left.localeCompare(right);
}

function parseWorktreeRemovalStatus(output: string): WorktreeRemovalStatus {
  if (Buffer.byteLength(output, "utf8") > GIT_WORKTREE_RAW_OUTPUT_LIMIT_BYTES) {
    throw new Error("Unable to inspect ignored worktree entries: git status output exceeded the safety limit.");
  }

  const records = output.split(NUL_SEPARATOR);
  const ignoredPaths = new Set<string>();
  const changedPaths: string[] = [];
  let skipNextRecord = false;
  for (const [index, record] of records.entries()) {
    if (skipNextRecord) {
      skipNextRecord = false;
      continue;
    }
    if (record.length === 0) continue;

    const parsed = parsePorcelainChange(records, index);
    skipNextRecord = parsed.nextIndex > index;
    if (parsed.status === "!!") ignoredPaths.add(parsed.path.split("/")[0]);
    else changedPaths.push(parsed.path);
  }

  return {
    workingTree: parseWorkingTreeStatus(output).workingTree,
    ignoredPaths: [...ignoredPaths].sort(compareIgnoredPaths),
    changedPaths: [...changedPaths].sort(compareIgnoredPaths),
  };
}

async function inspectRemovableWorktree(
  pi: Pick<ExtensionAPI, "exec">,
  canonicalPath: string,
  signal?: AbortSignal,
  allowIgnored = false,
  allowDirty = false,
): Promise<WorktreeRemovalStatus> {
  const workingTree = await inspectWorktreeState(pi, canonicalPath, signal);
  if (workingTree.state !== "clean" && !allowDirty) {
    throw new Error(
      "The target worktree has staged, unstaged, untracked, or unmerged changes; clean it before removal, or pass discardChanges: true when the user explicitly authorized discarding them.",
    );
  }

  const ignoredResult = await runGit(pi, { cwd: canonicalPath }, GIT_WORKTREE_REMOVAL_IGNORED_STATUS_ARGS, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  const removalStatus = parseWorktreeRemovalStatus(ignoredResult.stdout);
  if (removalStatus.workingTree.state !== "clean" && !allowDirty) {
    throw new Error("The target worktree has staged, unstaged, untracked, or unmerged changes; clean it before removal.");
  }
  if (!allowIgnored && removalStatus.ignoredPaths.length > 0) {
    throw new Error(
      "The target worktree contains ignored files or directories; remove or preserve them outside the checkout before removal.",
    );
  }
  return removalStatus;
}

function assertWorktreeRemoved(
  inventory: WorktreeInventory,
  canonicalPath: string,
): void {
  if (inventory.entries.some((entry) => entry.canonicalPath === canonicalPath)) {
    throw new Error("The target remained registered after git worktree remove.");
  }
}

function worktreeRemovalFailure(
  error: unknown,
  canonicalPath: string,
  branchName: string,
): Error {
  const rawReason = error instanceof Error ? error.message : String(error);
  const reason = safeOutput(rawReason, [canonicalPath, branchName]);
  const reasonText = reason ? ` Reason: ${reason}` : "";
  return new Error(
    `Worktree removal at ${safeWorktreePathLabel(canonicalPath)} did not complete with verified postconditions.${reasonText} ` +
    "The repository and target should be inspected; no force or branch deletion was attempted.",
  );
}

export async function removeWorktree(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  worktreePath: unknown,
  signal?: AbortSignal,
  deleteIgnored = false,
  discardChanges = false,
): Promise<RemoveWorktreeDetails> {
  const requestedWorktreePath = validateWorktreePathInput(worktreePath);
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };

  return withRepositoryMutationQueue(
    repoRoot,
    removeWorktreeWithinQueue.bind(
      undefined,
      pi,
      rootCtx,
      requestedWorktreePath,
      signal,
      deleteIgnored,
      undefined,
      discardChanges,
    ),
  );
}

// Caller must hold the repository mutation queue. Ignored residue and discarded
// changes each require explicit authorization.
export async function removeWorktreeWithinQueue(
  pi: Pick<ExtensionAPI, "exec">,
  rootCtx: GitCommandContext,
  requestedWorktreePath: string,
  signal?: AbortSignal,
  allowIgnored = false,
  expectedIdentity?: { branch: string; head: string },
  allowDirty = false,
): Promise<RemoveWorktreeDetails & { deletedIgnoredPaths: string[] }> {
    const repoRoot = rootCtx.cwd;
    const resolved = await resolveWorktreeRemovalTarget(
      pi,
      rootCtx,
      requestedWorktreePath,
      signal,
    );
    if (resolved.repoRoot !== repoRoot) {
      throw new Error("The current repository changed while preparing worktree removal.");
    }

    const worktree = requireRemovableWorktreeEntry(resolved);
    if (expectedIdentity && (worktree.branch !== expectedIdentity.branch || worktree.head !== expectedIdentity.head)) {
      throw new Error("The selected worktree branch or HEAD moved after the landing ancestry proof.");
    }
    const branchName = resolved.entry.record.branch;
    const head = resolved.entry.record.head;
    if (branchName === null || head === null) {
      throw new Error("The target branch and HEAD could not be captured before removal.");
    }
    const verifiedCanonicalPath = requireLosslessWorktreeIdentity(resolved.canonicalPath, "cwd");
    const retainedBranch = requireLosslessWorktreeIdentity(branchName, "branch");
    await requirePresentWorktreeDirectory(verifiedCanonicalPath);
    const { workingTree, ignoredPaths, changedPaths } = await inspectRemovableWorktree(
      pi,
      verifiedCanonicalPath,
      signal,
      allowIgnored,
      allowDirty,
    );
    const branchHeadBefore = await getLocalBranchCommit(pi, rootCtx, retainedBranch, signal);
    if (branchHeadBefore.toLowerCase() !== head.toLowerCase()) {
      throw new Error("The target local branch did not match the worktree HEAD before removal.");
    }

    // --force only when the user authorized discarding changes; a locked worktree
    // is rejected before this and would need a second --force anyway.
    const args = changedPaths.length > 0
      ? ["worktree", "remove", "--force", verifiedCanonicalPath]
      : ["worktree", "remove", verifiedCanonicalPath];
    try {
      await runGit(pi, rootCtx, args, {
        signal,
        timeout: GIT_WORKTREE_MUTATION_TIMEOUT_MS,
      });
      const afterInventory = await collectWorktreeInventory(pi, rootCtx, signal);
      if (
        afterInventory.repoRoot !== repoRoot ||
        afterInventory.canonicalCurrentPath !== resolved.inventory.canonicalCurrentPath
      ) {
        throw new Error("The source repository changed while verifying worktree removal.");
      }
      assertWorktreeRemoved(afterInventory, verifiedCanonicalPath);
      const branchHeadAfter = await getLocalBranchCommit(pi, rootCtx, retainedBranch, signal);
      if (branchHeadAfter.toLowerCase() !== head.toLowerCase()) {
        throw new Error("The retained local branch moved after worktree removal.");
      }

      const displayCanonicalPath = safeWorktreeValue(verifiedCanonicalPath, GIT_WORKTREE_PATH_LIMIT_CHARS);
      const displayBranchName = safeWorktreeValue(retainedBranch, GIT_CONTEXT_VALUE_LIMIT_CHARS);
      const summary = safeWorktreeValue(
        `Worktree directory ${displayCanonicalPath} was removed; local branch ${displayBranchName} was retained at ${head}.`,
        GIT_WORKTREE_SUMMARY_LIMIT_CHARS,
      );
      return {
        action: "remove_worktree",
        deletedIgnoredPaths: ignoredPaths.map((path) => redactSecrets(path)),
        discardedPaths: changedPaths.map((path) => redactSecrets(path)),
        repoRoot: safeWorktreeValue(repoRoot, GIT_WORKTREE_PATH_LIMIT_CHARS),
        request: {
          worktreePath: safeWorktreeValue(requestedWorktreePath, GIT_WORKTREE_PATH_LIMIT_CHARS),
          ...(allowIgnored ? { deleteIgnored: true } : {}),
          ...(allowDirty ? { discardChanges: true } : {}),
        },
        verified: {
          before: {
            worktree,
            workingTree,
          },
          after: {
            worktreePresent: false,
            branchRetained: true,
            branch: retainedBranch,
            head,
          },
        },
        handoff: {
          cwd: null,
          branch: retainedBranch,
          head,
          ready: false,
          summary,
        },
      };
    } catch (error) {
      throw worktreeRemovalFailure(error, resolved.canonicalPath, branchName);
    }
}

function isRenameOrCopyStatus(status: string): boolean {
  return status.startsWith("R") || status.startsWith("C") || status.endsWith("R") || status.endsWith("C");
}

function parsePorcelainRecord(record: string): { status: string; path: string } {
  if (record.length < 4 || record[2] !== " ") {
    throw new TypeError("Unable to parse working-tree state: malformed git status record.");
  }

  const status = record.slice(0, 2);
  const path = record.slice(3);
  if (!GIT_STATUS_CODE_PATTERN.test(status) || status === "  " || path.length === 0) {
    throw new TypeError("Unable to parse working-tree state: malformed git status record.");
  }
  return { status, path };
}

function appendUnstagedChange(
  entries: GitFileChange[],
  change: GitFileChange,
  omitted: number,
): number {
  if (entries.length < GIT_CONTEXT_CHANGE_LIMIT) {
    entries.push(change);
    return omitted;
  }
  return omitted + 1;
}

interface ParsedPorcelainChange {
  status: string;
  path: string;
  originalPath?: string;
  nextIndex: number;
}

interface WorkingTreeChangeCounts {
  staged: number;
  unstaged: number;
  untracked: number;
  includeInUnstagedChanges: boolean;
}

function parsePorcelainChange(records: string[], index: number): ParsedPorcelainChange {
  const parsed = parsePorcelainRecord(records[index]);
  if (!isRenameOrCopyStatus(parsed.status)) return { ...parsed, nextIndex: index };

  const originalPath = records[index + 1];
  if (originalPath === undefined || originalPath.length === 0) {
    throw new TypeError("Unable to parse working-tree state: rename or copy source path is missing.");
  }
  return { ...parsed, originalPath, nextIndex: index + 1 };
}

function workingTreeChangeCounts(status: string): WorkingTreeChangeCounts {
  const isUntracked = status === "??";
  const isUnmerged = UNMERGED_GIT_STATUSES.has(status);
  const hasStagedChange = !isUntracked && !isUnmerged && !status.startsWith(" ");
  const hasUnstagedChange = !isUntracked && (isUnmerged || !status.endsWith(" "));

  return {
    staged: Number(hasStagedChange),
    unstaged: Number(hasUnstagedChange),
    untracked: Number(isUntracked),
    includeInUnstagedChanges: isUntracked || hasUnstagedChange,
  };
}

function gitFileChange(parsed: ParsedPorcelainChange): GitFileChange {
  return {
    status: parsed.status,
    path: safeGitContextValue(parsed.path),
    ...(parsed.originalPath === undefined
      ? {}
      : { originalPath: safeGitContextValue(parsed.originalPath) }),
  };
}

export function parseWorkingTreeStatus(output: string): WorkingTreeStatus {
  const records = output.split(NUL_SEPARATOR);
  const entries: GitFileChange[] = [];
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let omitted = 0;
  let dirty = false;
  let skipNextRecord = false;

  for (const [index, record] of records.entries()) {
    if (skipNextRecord) {
      skipNextRecord = false;
      continue;
    }
    if (record.length === 0) continue;

    const parsed = parsePorcelainChange(records, index);
    skipNextRecord = parsed.nextIndex > index;
    if (parsed.status === "!!") continue;
    dirty = true;

    const counts = workingTreeChangeCounts(parsed.status);
    staged += counts.staged;
    unstaged += counts.unstaged;
    untracked += counts.untracked;
    if (!counts.includeInUnstagedChanges) continue;

    omitted = appendUnstagedChange(entries, gitFileChange(parsed), omitted);
  }

  return {
    workingTree: {
      state: dirty ? "dirty" : "clean",
      staged,
      unstaged,
      untracked,
    },
    unstagedChanges: { entries, omitted },
  };
}

export async function getWorkingTreeStatus(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<WorkingTreeStatus> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const args = ["status", "--porcelain=v1", "-z", "--untracked-files=normal"];
  const result = await runGit(pi, { cwd: repoRoot }, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  return parseWorkingTreeStatus(result.stdout);
}

function stripGitLogRecordTerminator(record: string): string {
  if (record.endsWith("\r\n")) return record.slice(0, -2);
  if (record.endsWith("\n")) return record.slice(0, -1);
  return record;
}

function parseRecentCommitRecord(record: string): RecentCommit {
  const firstSeparator = record.indexOf(GIT_LOG_FIELD_SEPARATOR);
  const secondSeparator = record.indexOf(GIT_LOG_FIELD_SEPARATOR, firstSeparator + 1);
  const thirdSeparator = record.indexOf(GIT_LOG_FIELD_SEPARATOR, secondSeparator + 1);
  if (firstSeparator < 1 || secondSeparator <= firstSeparator + 1 || thirdSeparator <= secondSeparator + 1) {
    throw new TypeError("Unable to parse recent commits: malformed git log output.");
  }

  const hash = record.slice(0, firstSeparator);
  const shortHash = record.slice(firstSeparator + 1, secondSeparator);
  const date = record.slice(secondSeparator + 1, thirdSeparator);
  const subject = record.slice(thirdSeparator + 1);
  if (
    !/^[0-9a-f]{40,64}$/iu.test(hash) ||
    !/^[0-9a-f]{4,64}$/iu.test(shortHash) ||
    !hash.toLowerCase().startsWith(shortHash.toLowerCase()) ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(date)
  ) {
    throw new TypeError("Unable to parse recent commits: malformed git log output.");
  }

  return {
    hash,
    shortHash,
    date,
    subject: safeGitContextValue(subject),
  };
}

export function parseRecentCommits(output: string): RecentCommit[] {
  const records = output.split(NUL_SEPARATOR);
  const commits: RecentCommit[] = [];
  for (const rawRecord of records) {
    if (rawRecord.length === 0) continue;
    const record = stripGitLogRecordTerminator(rawRecord);
    if (record.length === 0) continue;
    commits.push(parseRecentCommitRecord(record));
    if (commits.length === GIT_CONTEXT_RECENT_COMMIT_LIMIT) break;
  }
  return commits;
}

export async function getRecentCommits(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<RecentCommit[]> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };
  const args = [
    "log",
    "-n",
    String(GIT_CONTEXT_RECENT_COMMIT_LIMIT),
    "--date=short",
    `--format=${GIT_LOG_FORMAT}`,
    "HEAD",
  ];
  const result = await runGit(pi, rootCtx, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (result.code === 0) return parseRecentCommits(result.stdout);
  if (signal?.aborted) throw new Error(formatGitFailure(args, result));

  const verifyHead = await runGit(pi, rootCtx, ["rev-parse", "--verify", "HEAD"], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (verifyHead.code !== 0) return [];
  throw new Error(formatGitFailure(args, result));
}

function truncatePullRequestCommitSubject(value: string): string {
  if (value.length <= PULL_REQUEST_AUTOFILL_SUBJECT_LIMIT_CHARS) return value;

  let end = PULL_REQUEST_AUTOFILL_SUBJECT_LIMIT_CHARS - 1;
  const lastCodePoint = value.codePointAt(end - 1);
  if (lastCodePoint !== undefined && lastCodePoint > 0xffff) end -= 1;
  return `${value.slice(0, end).trimEnd()}…`;
}

function safePullRequestCommitSubject(value: string, tokens: readonly string[]): string {
  const normalized = redactSecrets(value, tokens)
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return truncatePullRequestCommitSubject(normalized);
}

async function getOriginDefaultBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<string | null> {
  const args = ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"];
  const result = await runGit(pi, ctx, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (result.code !== 0) return null;

  const remoteBranch = trimOutput(result.stdout);
  const prefix = "origin/";
  if (!remoteBranch.startsWith(prefix)) return null;

  const branch = remoteBranch.slice(prefix.length);
  try {
    validateBranchNameInput(branch, "Default base branch");
  } catch {
    return null;
  }
  return branch;
}

export async function inferPullRequestBaseBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  headBranch: string,
  signal?: AbortSignal,
): Promise<string> {
  validateBranchNameInput(headBranch, "headBranch");
  const originDefault = await getOriginDefaultBranch(pi, ctx, signal);
  if (originDefault) {
    if (originDefault === headBranch) {
      throw new Error("Unable to infer baseBranch because the current branch is the origin default branch.");
    }
    if (await localBranchExists(pi, ctx, originDefault, signal)) return originDefault;
  }

  for (const candidate of ["main", "master", "trunk", "develop"]) {
    if (candidate !== headBranch && await localBranchExists(pi, ctx, candidate, signal)) return candidate;
  }

  throw new Error(
    "Unable to infer baseBranch from origin/HEAD or a local main, master, trunk, or develop branch; provide baseBranch explicitly.",
  );
}

export async function getPullRequestCommitSubjects(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  headBranch: string,
  baseBranch: string,
  signal?: AbortSignal,
  tokens: readonly string[] = [],
): Promise<string[]> {
  validateBranchNameInput(headBranch, "headBranch");
  validateBranchNameInput(baseBranch, "baseBranch");
  const revisionRange = `refs/heads/${baseBranch}..refs/heads/${headBranch}`;
  const args = [
    "log",
    `--max-count=${PULL_REQUEST_AUTOFILL_COMMIT_LIMIT}`,
    "--format=%s",
    revisionRange,
    "--",
  ];
  const result = await runGit(pi, ctx, args, { signal, timeout: GIT_STATUS_TIMEOUT_MS, tokens });
  return result.stdout
    .split(/\r?\n/u)
    .map((subject) => safePullRequestCommitSubject(subject, tokens))
    .filter(Boolean);
}

export async function getAheadBehindCount(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
  comparison = "HEAD...@{u}",
): Promise<AheadBehindCount> {
  const result = await runGit(pi, ctx, ["rev-list", "--left-right", "--count", comparison], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  const [aheadText, behindText] = trimOutput(result.stdout).split(/\s+/u);
  const ahead = Number(aheadText);
  const behind = Number(behindText);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) {
    throw new TypeError(`Unable to parse ahead/behind counts from git output: ${safeOutput(result.stdout)}`);
  }
  return { ahead, behind };
}

export function validateBranchNameInput(branchName: unknown, label = "Branch name"): asserts branchName is string {
  if (typeof branchName !== "string") throw new TypeError(`${label} must be a string.`);
  if (branchName.length === 0) throw new Error(`${label} is required.`);
  if (branchName.trim().length === 0) throw new Error(`${label} cannot be blank.`);
  if (branchName !== branchName.trim()) throw new Error(`${label} cannot start or end with whitespace.`);
  if (branchName.startsWith("-")) throw new Error(`${label} cannot start with '-'.`);
  if (/[\u0000-\u001f\u007f]/u.test(branchName)) {
    throw new Error(`${label} cannot contain NUL, newline, or control characters.`);
  }
  if (/\s/u.test(branchName)) throw new Error(`${label} cannot contain whitespace.`);
  // git check-ref-format --branch expands @{-N} to another branch's name, so the name
  // acted on would differ from the one validated and reported. No ref name may hold "@{".
  if (branchName.includes("@{")) throw new Error(`${label} cannot contain '@{'.`);
}

export async function validateBranchName(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  signal?: AbortSignal,
): Promise<void> {
  validateBranchNameInput(branchName);
  const args = ["check-ref-format", "--branch", branchName];
  const result = await runGit(pi, ctx, args, { signal, timeout: GIT_STATUS_TIMEOUT_MS, allowFailure: true });
  if (result.code !== 0) {
    throw new Error(`Invalid branch name '${safeGitContextValue(branchName)}': ${safeOutput(result.stderr || result.stdout) || "git rejected the ref"}`);
  }
}

export async function localBranchExists(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await runGit(pi, ctx, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  return result.code === 0;
}

function requireLosslessLocalRef(branchName: string, prefix = "refs/heads/"): string {
  requireLosslessWorktreeIdentity(branchName, "branch");
  const fullRef = `${prefix}${branchName}`;
  if (!isLosslessGitMetadata(fullRef, GIT_CONTEXT_VALUE_LIMIT_CHARS)) {
    throw new Error(
      "The full local branch ref cannot be returned safely and losslessly. " +
      `Use a branch name short enough to keep the full ref within ${GIT_CONTEXT_VALUE_LIMIT_CHARS} characters.`,
    );
  }
  return fullRef;
}

interface ExactLocalRefListing {
  exactObjectId: string | null;
  exactRefFound: boolean;
}

function parseExactLocalRefListing(
  branchName: string,
  fullRef: string,
  output: string,
): ExactLocalRefListing {
  const row = stripSingleLineTerminator(output);
  if (!row) return { exactObjectId: null, exactRefFound: false };

  const fields = row.split(NUL_SEPARATOR);
  if (fields.length !== 2 || !fields[0] || !fields[1]) {
    throw new Error(
      `Unable to inspect local branch ${safeWorktreeBranchLabel(branchName)}: ` +
      "Git returned a malformed exact-ref listing.",
    );
  }
  const [observedRef, objectId] = fields;
  if (observedRef !== fullRef) {
    if (observedRef.startsWith(`${fullRef}/`)) {
      return { exactObjectId: null, exactRefFound: false };
    }
    throw new Error(
      `Unable to inspect local branch ${safeWorktreeBranchLabel(branchName)}: ` +
      "Git returned a different ref identity for the requested exact local branch.",
    );
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(objectId)) {
    throw new Error(
      `Unable to inspect local branch ${safeWorktreeBranchLabel(branchName)}: ` +
      "Git returned a malformed full object identity.",
    );
  }
  return { exactObjectId: objectId, exactRefFound: true };
}

async function rejectSymbolicLocalBranchRef(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  fullRef: string,
  signal?: AbortSignal,
): Promise<void> {
  const symbolicRefArgs = ["symbolic-ref", "--quiet", fullRef];
  const symbolicRef = await runGit(pi, ctx, symbolicRefArgs, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (symbolicRef.code === 0) {
    if (fullRef.startsWith("refs/remotes/")) {
      throw new Error(
        `Remote-tracking ref ${safeWorktreeBranchLabel(branchName)} is symbolic; ` +
        "a direct ref is required, because a write through it would move another ref.",
      );
    }
    throw new Error(
      `Local branch ${safeWorktreeBranchLabel(branchName)} is symbolic; ` +
      "retirement requires a verified direct local branch ref.",
    );
  }
  if (symbolicRef.code !== 1 || symbolicRef.stdout.length > 0 || symbolicRef.stderr.length > 0) {
    throw new Error(formatGitFailure(symbolicRefArgs, symbolicRef));
  }
}

export async function inspectDirectLocalBranchRef(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  signal?: AbortSignal,
): Promise<DirectLocalBranchRefInspection> {
  return inspectDirectBranchRef(pi, ctx, branchName, "refs/heads/", signal);
}

export async function inspectDirectRemoteTrackingRef(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  refName: string,
  signal?: AbortSignal,
): Promise<DirectLocalBranchRefInspection> {
  return inspectDirectBranchRef(pi, ctx, refName, "refs/remotes/", signal);
}

async function inspectDirectBranchRef(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  prefix: string,
  signal?: AbortSignal,
): Promise<DirectLocalBranchRefInspection> {
  validateBranchNameInput(branchName);
  const fullRef = requireLosslessLocalRef(branchName, prefix);
  const listArgs = [
    "for-each-ref",
    "--count=1",
    "--sort=refname",
    "--format=%(refname)%00%(objectname)",
    fullRef,
  ];
  const listing = await runGit(pi, ctx, listArgs, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  const parsed = parseExactLocalRefListing(branchName, fullRef, listing.stdout);
  await rejectSymbolicLocalBranchRef(pi, ctx, branchName, fullRef, signal);
  if (!parsed.exactRefFound || parsed.exactObjectId === null) {
    return { status: "absent", branchName, fullRef };
  }
  return {
    status: "present",
    branchName,
    fullRef,
    objectId: parsed.exactObjectId,
  };
}

async function getVerifiedRefCommit(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  revision: string,
  describedRef: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await runGit(pi, ctx, ["rev-parse", "--verify", `${revision}^{commit}`], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
  });
  const commit = trimOutput(result.stdout);
  if (!/^[0-9a-f]{40,64}$/iu.test(commit)) {
    throw new Error(`Unable to resolve ${describedRef} to a commit: ${safeOutput(result.stdout) || "empty output"}`);
  }
  return commit;
}

export async function getMergeHeadCommit(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<string> {
  const result = await runGit(pi, ctx, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"], {
    signal, timeout: GIT_STATUS_TIMEOUT_MS,
  });
  const path = stripSingleLineTerminator(result.stdout);
  if (!isAbsolute(path) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path)) {
    throw new Error("Unable to inspect MERGE_HEAD: Git returned an invalid state path.");
  }
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.size > 65) {
    throw new Error("MERGE_HEAD must contain exactly one commit; multi-head merges are not supported.");
  }
  const contents = await readFile(path, { encoding: "utf8", signal });
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n?$/iu.test(contents)) {
    throw new Error("MERGE_HEAD must contain exactly one valid commit identity.");
  }
  const commit = await getVerifiedRefCommit(pi, ctx, "MERGE_HEAD", "MERGE_HEAD", signal);
  if (commit.toLowerCase() !== contents.trimEnd().toLowerCase()) {
    throw new Error("MERGE_HEAD changed during inspection; inspect the merge before retrying.");
  }
  return commit;
}

export async function getLocalBranchCommit(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  signal?: AbortSignal,
): Promise<string> {
  validateBranchNameInput(branchName);
  return getVerifiedRefCommit(pi, ctx, `refs/heads/${branchName}`, `local branch '${safeGitContextValue(branchName)}'`, signal);
}

export async function remoteTrackingRefExists(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  refName: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await runGit(pi, ctx, ["show-ref", "--verify", "--quiet", `refs/remotes/${refName}`], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  return result.code === 0;
}

export async function getRemoteTrackingRefCommit(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  refName: string,
  signal?: AbortSignal,
): Promise<string> {
  validateBranchNameInput(refName, "Remote-tracking ref");
  return getVerifiedRefCommit(pi, ctx, `refs/remotes/${refName}`, `remote-tracking ref '${safeGitContextValue(refName)}'`, signal);
}

export async function requireExistingLocalBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  label: "Source" | "Target",
  signal?: AbortSignal,
): Promise<void> {
  if (await localBranchExists(pi, ctx, branchName, signal)) return;
  throw new Error(`${label} local branch '${safeGitContextValue(branchName)}' does not exist.`);
}

export async function isCommitAncestor(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  ancestorCommit: string,
  descendantCommit: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/iu.test(ancestorCommit) || !/^[0-9a-f]{40,64}$/iu.test(descendantCommit)) {
    throw new Error("Ancestry verification requires two valid full commit identities.");
  }

  const args = ["merge-base", "--is-ancestor", ancestorCommit, descendantCommit];
  const result = await runGit(pi, ctx, args, {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (result.code !== 0 && result.code !== 1) throw new Error(formatGitFailure(args, result));
  return result.code === 0;
}

async function resolveAncestryRefCommit(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  refName: string,
  label: "Source" | "Target",
  signal?: AbortSignal,
): Promise<string> {
  // Read-only comparison endpoints: local branches keep precedence, remote-tracking refs
  // (for example origin/main) are accepted as read baselines and are never mutated.
  if (await localBranchExists(pi, ctx, refName, signal)) {
    return getLocalBranchCommit(pi, ctx, refName, signal);
  }
  if (await remoteTrackingRefExists(pi, ctx, refName, signal)) {
    return getRemoteTrackingRefCommit(pi, ctx, refName, signal);
  }
  throw new Error(`${label} local branch or remote-tracking ref '${safeGitContextValue(refName)}' does not exist.`);
}

export async function getLocalBranchAncestry(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  query: BranchStatusAncestryQuery,
  signal?: AbortSignal,
): Promise<BranchAncestryDetails> {
  validateBranchNameInput(query.sourceBranch, "Source branch");
  validateBranchNameInput(query.targetBranch, "Target branch");
  await validateBranchName(pi, ctx, query.sourceBranch, signal);
  await validateBranchName(pi, ctx, query.targetBranch, signal);

  const sourceHead = await resolveAncestryRefCommit(pi, ctx, query.sourceBranch, "Source", signal);
  const targetHead = await resolveAncestryRefCommit(pi, ctx, query.targetBranch, "Target", signal);
  const isAncestor = await isCommitAncestor(pi, ctx, sourceHead, targetHead, signal);

  return {
    sourceBranch: query.sourceBranch,
    targetBranch: query.targetBranch,
    sourceHead,
    targetHead,
    isAncestor,
  };
}

export async function createLocalBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  signal?: AbortSignal,
  baseRef?: string,
): Promise<CreateBranchDetails> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };

  return withRepositoryMutationQueue(repoRoot, async () => {
    const previousBranch = await requireCurrentBranch(pi, rootCtx, signal);
    await validateBranchName(pi, rootCtx, branchName, signal);

    if (await localBranchExists(pi, rootCtx, branchName, signal)) {
      throw new Error(`Local branch '${redactSecrets(branchName)}' already exists.`);
    }

    let base: string | undefined;
    if (baseRef !== undefined) {
      validateBranchNameInput(baseRef, "baseRef");
      if ((await getGitOperationState(pi, rootCtx, signal)).active.length) throw new Error("An in-progress Git operation must be completed or aborted first.");
      await requireNoTrackedChanges(pi, rootCtx, "create_branch", signal);
      base = await resolveWorktreeBaseCommit(pi, rootCtx, baseRef, signal);
    }
    await runGit(pi, rootCtx, ["switch", ...(base ? ["--no-overwrite-ignore"] : []), "-c", branchName, ...(base ? [base] : [])], {
      signal,
      timeout: GIT_MUTATION_TIMEOUT_MS,
    });
    const head = await getVerifiedRefCommit(pi, rootCtx, "HEAD", "HEAD", signal);
    if (base && (head !== base || (await getCurrentBranch(pi, rootCtx, signal)).currentBranch !== branchName)) throw new Error("Branch creation postconditions are uncertain; inspect git_status before continuing.");

    return { repoRoot, previousBranch: safeDetail(previousBranch), newBranch: safeDetail(branchName), head };
  });
}

export async function changeExistingLocalBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  branchName: string,
  signal?: AbortSignal,
): Promise<ChangeBranchDetails> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };

  return withRepositoryMutationQueue(repoRoot, async () => {
    await validateBranchName(pi, rootCtx, branchName, signal);

    if (!(await localBranchExists(pi, rootCtx, branchName, signal))) {
      throw new Error(`Local branch '${redactSecrets(branchName)}' does not exist.`);
    }

    const previous = await getCurrentBranch(pi, rootCtx, signal);
    if (!previous.detached && previous.currentBranch === branchName) {
      throw new Error(`Already on branch '${redactSecrets(branchName)}'.`);
    }

    await requireNoTrackedChanges(pi, rootCtx, "change_branch", signal);

    await runGit(pi, rootCtx, ["switch", branchName], {
      signal,
      timeout: GIT_MUTATION_TIMEOUT_MS,
    });

    const current = await getCurrentBranch(pi, rootCtx, signal);
    if (current.detached || current.currentBranch !== branchName) {
      throw new Error(`git switch did not end on branch '${redactSecrets(branchName)}'.`);
    }
    const head = await getVerifiedRefCommit(pi, rootCtx, "HEAD", "HEAD", signal);

    return {
      repoRoot,
      previousBranch: safeNullableDetail(previous.currentBranch),
      previousDetached: previous.detached,
      currentBranch: safeDetail(current.currentBranch),
      hasChangesBeforeSwitch: false,
      head,
    };
  });
}

interface FetchedTrackingRef {
  refspec: string;
  output: string;
  previousHead: string | null;
  head: string;
  rewritten: boolean;
}

// The old tip is still contained in the new one after a fast-forward. When containment
// cannot be proven (the old commit is unreadable), the update is reported as a rewrite.
async function trackingRefWasRewritten(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  previousHead: string | null,
  head: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (previousHead === null || previousHead === head) return false;
  try {
    return !(await isCommitAncestor(pi, ctx, previousHead, head, signal));
  } catch (error) {
    if (signal?.aborted) throw error;
    return true;
  }
}

/**
 * Fetches one remote branch into its remote-tracking ref. The refspec is forced: a
 * remote-tracking ref mirrors the remote, so a rewritten (force-pushed) branch replaces it,
 * as fetch_remote does, and the receipt reports the rewrite. A symbolic destination is refused
 * first: a fetch writes through it, and a forced one would move the ref it points at.
 * Local branch refs are never a destination here.
 */
async function fetchIntoTrackingRef(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  remote: string,
  remoteRef: string,
  trackingName: string,
  signal?: AbortSignal,
): Promise<FetchedTrackingRef> {
  const destination = await inspectDirectRemoteTrackingRef(pi, ctx, trackingName, signal);
  const previousHead = destination.status === "present" ? destination.objectId.toLowerCase() : null;
  const refspec = `+${remoteRef}:refs/remotes/${trackingName}`;
  const result = await runGit(
    pi,
    ctx,
    ["fetch", "--no-tags", "--no-recurse-submodules", remote, refspec],
    {
      signal,
      timeout: GIT_FETCH_TIMEOUT_MS,
    },
  );
  const head = (await getRemoteTrackingRefCommit(pi, ctx, trackingName, signal)).toLowerCase();
  return {
    refspec,
    output: safeOutput(result.stdout || result.stderr),
    previousHead,
    head,
    rewritten: await trackingRefWasRewritten(pi, ctx, previousHead, head, signal),
  };
}

export async function fetchCurrentBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<FetchBranchDetails> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };

  return withRepositoryMutationQueue(repoRoot, async () => {
    const currentBranch = await requireCurrentBranch(pi, rootCtx, signal);
    const target = await resolveConfiguredUpstreamTarget(pi, rootCtx, currentBranch, "fetch", signal);
    if (!target) {
      throw new Error(`Unable to fetch current branch '${safeDetail(currentBranch)}': no upstream is configured.`);
    }

    const trackingRef = remoteTrackingRef(target.upstream, target.remote);
    // @{u} resolves through a symbolic tracking ref. When it names another ref than the default
    // mapping of the configured upstream, that default ref must not be the alias that led there.
    const defaultTracking = `${target.remote}/${target.remoteRef.slice("refs/heads/".length)}`;
    if (defaultTracking !== target.upstream) await inspectDirectRemoteTrackingRef(pi, rootCtx, defaultTracking, signal);
    const fetched = await fetchIntoTrackingRef(pi, rootCtx, target.remote, target.remoteRef, target.upstream, signal);

    return {
      repoRoot,
      currentBranch: safeDetail(currentBranch),
      upstream: safeDetail(target.upstream),
      remote: safeDetail(target.remote),
      remoteRef: safeDetail(target.remoteRef),
      remoteTrackingRef: safeDetail(trackingRef),
      refspec: safeDetail(fetched.refspec),
      output: fetched.output,
      previousHead: fetched.previousHead,
      head: fetched.head,
      rewritten: fetched.rewritten,
    };
  });
}

function validateRequestedRemoteName(remote: string): void {
  if (!remote || /[\u0000-\u001f\u007f]/u.test(remote) || /\s/u.test(remote)) {
    throw new Error("Unable to fetch: remote cannot be blank or contain whitespace or control characters.");
  }
  if (remote === ".") throw new Error("Unable to fetch: remote must name a configured Git remote, not '.'.");
  if (remote.startsWith("-")) throw new Error("Unable to fetch: remote cannot start with '-'.");
  if (remote.includes(":") || remote.includes("@")) {
    throw new Error("Unable to fetch: remote cannot be a URL or user-prefixed target.");
  }
}

async function requireConfiguredRemote(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  remote: string,
  signal?: AbortSignal,
): Promise<void> {
  const result = await runGit(pi, ctx, ["remote", "get-url", remote], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (result.code !== 0) {
    throw new Error(`Unable to fetch: remote '${safeGitContextValue(remote)}' is not a configured Git remote.`);
  }
}

export async function fetchRemoteBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  remote: string,
  branch: string,
  signal?: AbortSignal,
): Promise<FetchRemoteBranchDetails> {
  validateRequestedRemoteName(remote);
  validateBranchNameInput(branch, "branch");
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };

  return withRepositoryMutationQueue(
    repoRoot,
    fetchRemoteBranchWithinQueue.bind(undefined, pi, rootCtx, remote, branch, signal),
  );
}

// Caller must hold the repository mutation queue.
export async function fetchRemoteBranchWithinQueue(
  pi: Pick<ExtensionAPI, "exec">,
  rootCtx: GitCommandContext,
  remote: string,
  branch: string,
  signal?: AbortSignal,
): Promise<FetchRemoteBranchDetails> {
    const repoRoot = rootCtx.cwd;
    validateRequestedRemoteName(remote);
    await validateBranchName(pi, rootCtx, branch, signal);
    await requireConfiguredRemote(pi, rootCtx, remote, signal);

    const remoteRef = `refs/heads/${branch}`;
    const trackingRef = `refs/remotes/${remote}/${branch}`;
    const fetched = await fetchIntoTrackingRef(pi, rootCtx, remote, remoteRef, `${remote}/${branch}`, signal);

    return {
      repoRoot,
      remote: safeDetail(remote),
      branch: safeDetail(branch),
      remoteRef: safeDetail(remoteRef),
      remoteTrackingRef: safeDetail(trackingRef),
      refspec: safeDetail(fetched.refspec),
      output: fetched.output,
      previousHead: fetched.previousHead,
      head: fetched.head,
      rewritten: fetched.rewritten,
    };
}

export async function pullCurrentBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<PullBranchDetails> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };

  return withRepositoryMutationQueue(repoRoot, async () => {
    const currentBranch = await requireCurrentBranch(pi, rootCtx, signal);
    await requireNoTrackedChanges(pi, rootCtx, "pull_branch", signal);

    const target = await resolveConfiguredUpstreamTarget(pi, rootCtx, currentBranch, "pull", signal);
    if (!target) {
      throw new Error(`Unable to pull current branch '${safeDetail(currentBranch)}': no upstream is configured.`);
    }

    const result = await runGit(pi, rootCtx, ["pull", "--ff-only", "--no-rebase", "--no-autostash", target.remote, target.remoteRef], {
      signal,
      timeout: GIT_PULL_TIMEOUT_MS,
    });
    const head = await getVerifiedRefCommit(pi, rootCtx, "HEAD", "HEAD", signal);

    return {
      repoRoot,
      currentBranch: safeDetail(currentBranch),
      upstream: safeDetail(target.upstream),
      remote: safeDetail(target.remote),
      remoteRef: safeDetail(target.remoteRef),
      output: safeOutput(result.stdout || result.stderr),
      head,
    };
  });
}

async function abortFailedRebase(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  failureMessage: string,
): Promise<never> {
  const abortArgs = ["rebase", "--abort"];
  let abortResult: GitExecResult;
  try {
    abortResult = await runGit(pi, ctx, abortArgs, {
      timeout: GIT_MUTATION_TIMEOUT_MS,
      allowFailure: true,
    });
  } catch (error) {
    const reason = safeOutput(error instanceof Error ? error.message : String(error)) || "git rebase --abort failed";
    throw new Error(`${failureMessage}. Automatic rebase cleanup failed: ${reason}. Inspect the repository before continuing.`);
  }

  if (abortResult.code === 0) {
    throw new Error(`${failureMessage}. Rebase was aborted and the current branch was restored.`);
  }

  const reason = safeOutput(abortResult.stderr || abortResult.stdout) || `exit code ${abortResult.code}`;
  throw new Error(`${failureMessage}. Automatic git rebase --abort did not complete: ${reason}. Inspect the repository before continuing.`);
}

export async function rebaseCurrentBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<RebaseBranchDetails> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };

  return withRepositoryMutationQueue(repoRoot, async () => {
    const currentBranch = await requireCurrentBranch(pi, rootCtx, signal);
    await requireNoTrackedChanges(pi, rootCtx, "rebase_branch", signal);

    const target = await resolveConfiguredUpstreamTarget(pi, rootCtx, currentBranch, "rebase", signal);
    if (!target) {
      throw new Error(`Unable to rebase current branch '${safeDetail(currentBranch)}': no upstream is configured.`);
    }

    const args = ["rebase", "--no-autostash", "--no-update-refs", target.upstream];
    let result: GitExecResult;
    try {
      result = await runGit(pi, rootCtx, args, {
        signal,
        timeout: GIT_REBASE_TIMEOUT_MS,
        allowFailure: true,
      });
    } catch (error) {
      const failureMessage = safeOutput(error instanceof Error ? error.message : String(error)) || "git rebase failed";
      return abortFailedRebase(pi, rootCtx, failureMessage);
    }

    if (result.code !== 0) {
      return abortFailedRebase(pi, rootCtx, formatGitFailure(args, result));
    }

    return {
      repoRoot,
      currentBranch: safeDetail(currentBranch),
      upstream: safeDetail(target.upstream),
      remote: safeDetail(target.remote),
      remoteRef: safeDetail(target.remoteRef),
      output: safeOutput(result.stdout || result.stderr),
    };
  });
}

interface PushedRemoteHead {
  head: string | null;
  source: PushBranchDetails["remoteHeadSource"];
}

/**
 * A clone whose fetch refspec does not map the pushed branch (git clone --single-branch,
 * which --depth implies) keeps no remote-tracking ref for it. The push already succeeded,
 * so the receipt asks the remote instead of failing; an unanswered question leaves it null.
 */
async function readPushedRemoteHead(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  target: PushTarget,
  remoteTrackingRef: string,
  signal?: AbortSignal,
): Promise<PushedRemoteHead> {
  try {
    return { head: await getRemoteTrackingRefCommit(pi, ctx, remoteTrackingRef, signal), source: "remote-tracking-ref" };
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  let listed: GitExecResult;
  try {
    listed = await runGit(pi, ctx, ["ls-remote", "--refs", "--", target.remote, target.remoteRef], {
      signal,
      timeout: GIT_FETCH_TIMEOUT_MS,
      allowFailure: true,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return { head: null, source: "unverified" };
  }
  for (const line of listed.code === 0 ? listed.stdout.split("\n") : []) {
    const [objectId, ref] = line.split("\t");
    if (ref === target.remoteRef && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(objectId)) {
      return { head: objectId.toLowerCase(), source: "ls-remote" };
    }
  }
  return { head: null, source: "unverified" };
}

export async function pushCurrentBranch(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<PushBranchDetails> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const rootCtx = { cwd: repoRoot };

  return withRepositoryMutationQueue(repoRoot, async () => {
    const currentBranch = await requireCurrentBranch(pi, rootCtx, signal);
    const target = await resolvePushTarget(pi, rootCtx, currentBranch, signal);
    const result = await runGit(pi, rootCtx, target.args, {
      signal,
      timeout: GIT_PUSH_TIMEOUT_MS,
    });
    // The push updated the remote-tracking ref of the pushed branch; reading it
    // back is the remote-visible HEAD the receipt proves, without another fetch.
    const remoteTrackingRef = `${target.remote}/${target.remoteRef.replace(/^refs\/heads\//u, "")}`;
    const head = await getVerifiedRefCommit(pi, rootCtx, "HEAD", "HEAD", signal);
    const remote = await readPushedRemoteHead(pi, rootCtx, target, remoteTrackingRef, signal);

    return {
      repoRoot,
      currentBranch: safeDetail(currentBranch),
      upstream: safeNullableDetail(target.upstream),
      mode: target.mode,
      remote: safeDetail(target.remote),
      remoteRef: safeDetail(target.remoteRef),
      refspec: safeDetail(target.refspec),
      output: safeOutput(result.stdout || result.stderr),
      head,
      remoteTrackingRef: safeDetail(remoteTrackingRef),
      remoteHead: remote.head,
      remoteHeadSource: remote.source,
    };
  });
}

export async function getOriginUrl(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<string | null> {
  const result = await runGit(pi, ctx, ["remote", "get-url", "origin"], {
    signal,
    timeout: GIT_STATUS_TIMEOUT_MS,
    allowFailure: true,
  });
  if (result.code !== 0) return null;

  const url = trimOutput(result.stdout);
  return url || null;
}

export async function getBranchStatus(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: GitCommandContext,
  signal?: AbortSignal,
): Promise<BranchStatusDetails> {
  const repoRoot = await getGitRoot(pi, ctx, signal);
  const current = await getCurrentBranch(pi, ctx, signal);
  const upstream = current.detached ? null : await getUpstreamBranch(pi, ctx, signal);
  const hasChanges = await hasWorkingTreeChanges(pi, ctx, signal);
  const warnings: string[] = [];
  let counts: AheadBehindCount = { ahead: null, behind: null };
  if (upstream) {
    try {
      counts = await getAheadBehindCount(pi, ctx, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      const message = safeOutput(error instanceof Error ? error.message : String(error)) || "git rev-list failed";
      warnings.push(`ahead/behind unavailable: ${message}`);
    }
  }

  return {
    repoRoot,
    currentBranch: safeNullableDetail(current.currentBranch),
    detached: current.detached,
    upstream: safeNullableDetail(upstream),
    hasChanges,
    ahead: counts.ahead,
    behind: counts.behind,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
