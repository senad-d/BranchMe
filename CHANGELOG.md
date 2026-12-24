# Changelog

## 0.4.3 - Unreleased

- `commit_changes` passes changed paths to Git as literal pathspecs. Before, a changed file named `*` committed every change and skipped the secret check for the rest, and `app/[slug]/page.ts` also committed `app/s/page.ts`, although `paths` is documented as an exact allowlist.
- `commit_changes` refuses to commit while a merge, rebase, cherry-pick or revert is in progress or unmerged paths remain. Before, a commit during a kept merge recorded the conflict markers as resolved and concluded the merge without `conclude_merge`'s checks.
- `commit_changes` treats `.env.local` and other `.env.*.local` files as secret paths. Other `.env.*` variants such as `.env.example` stay allowed by path.
- `conclude_merge` refuses an unmerged path without conflict markers while its working file is still the version Git left: the surviving file when one side deleted it, or our side when Git merged it as binary. Delete the file, replace it, or name its exact path in the new `keepUnmarked` list to keep it. Before, such a conflict was staged and committed without anyone choosing a side.
- `push_branch` no longer fails after a successful push in a clone that keeps no remote-tracking ref for the branch (`git clone --single-branch`, which `--depth` implies). The receipt reads the head from the remote with `git ls-remote`; `remoteHeadSource` says where it came from, and `remoteHead` is `null` when the remote could not be asked.
- `fetch_branch`, `track_branch`, `update_from_base` and `land_branch` force the update of the remote-tracking ref they fetch, as `fetch_remote` already did. Before, a force-pushed remote branch was rejected as non-fast-forward and got the guidance for a rejected push. The fetch result now carries `previousHead`, `head` and `rewritten`, and `update_from_base` reports a rewritten base in `details.base` and in its text. Local branches are still only fast-forwarded: a target sync that `land_branch` cannot fast-forward gets its own `Blocked:`/`Resolve:` lines.
- `fetch_branch` refuses a symbolic remote-tracking destination before fetching, like the other fetch tools, and its upstream form refuses an upstream that resolves through a symbolic tracking ref.
- Branch, remote and base names that contain `@{` are refused. Before, `create_branch("@{-1}")` created a branch with the previous branch's name and reported `@{-1}`.
- `land_branch` refused before any cleanup reports the structured verdict `error`, not `partial_success`. With a pull request number it now says when the merged PR head was never fetched into this clone, where it used to report local commits the PR lacks.
- A relative-path `origin` such as `backups/repo.git` is no longer read as the GitHub repository `backups/repo`. The `owner/repo` shorthand is accepted from `GITHUB_REPOSITORY` only.
- `merge_pull_request` names each readiness fact that blocks the merge (`mergeable`, `mergeState`, `reviewDecision`, `checks`), and the explicit-base `rebase_branch` text carries the warning that the rewritten branch cannot be force-pushed.
- `pull_request` and `reply_pull_request_feedback` refuse text that contains the active token or a high-confidence secret before any request, as `edit_pull_request` already did.
- `pull_request_feedback` shows GitHub's author association after each author (`@alice [MEMBER]`) and labels bodies, annotations and log tails as untrusted text.
- `src/constants.ts` exports `BRANCHME_READ_ONLY_TOOL_NAMES` and `BRANCHME_NETWORK_TOOL_NAMES` for hosts that decide token access or read-only launches per agent.
- `BRANCHME_DOTENV_TOKEN=false` in the process environment turns off the repository `.env` token fallback. BranchMe then takes a GitHub token from the process environment only: the automatic related-PR lookup makes no request, GitHub tools refuse with guidance, and network Git gets no token helper. A host that gives a token only to some sessions can set it for the rest. The switch is never read from `.env`, and the fallback stays on by default.
- `SECURITY.md` no longer says `integrate_branch` refuses untracked files; it has not since 0.3.18.

## 0.4.2 - Unreleased

- `git_diff` returns larger pages and reports `nextLine` so callers can continue reading with `startLine`.
- `pull_request_feedback` shows complete bodies when they fit and lets callers retrieve an individual thread, review, or comment by ID.

## [0.4.1] - 2026-12-16

- The package now includes a testing guide that lists each verified check, its command, and what it covers.

## 0.4.0 - Unreleased

- BranchMe tools now expose structured JSON results for programmatic callers, including a `result` verdict of `success`, `partial_success`, or `error`. Existing text output is unchanged.

## 0.3.21 - Unreleased

- Added `tree` output to `git_show`: the commit's root tree ID, the count of tracked entries and the recursive `mode type object<TAB>path` listing, optionally narrowed by `path`. An agent can now inventory a commit without a shell.

## 0.3.20 - Unreleased

- Ignore a stale `AUTO_MERGE` tree when detecting active Git operations: a leftover tree without `MERGE_HEAD` no longer falsely blocks workflows. Retain active-operation detection for merge, rebase, cherry-pick, revert, and sequencer markers, with regression coverage.

## 0.3.19 - Unreleased

- Added read-only `list_pull_requests`: the repository's 100 most recently updated open pull requests with number, title, head and base branch, draft flag and labels (the rest counted), in one GraphQL query. An agent asked what is open on a project can now answer without a PR number or branch.

## 0.3.18 - Unreleased

- Made the real-Git commit lock-retry regression deterministic by releasing the fixture lock after staging encounters it, rather than on a fixed timer.
- `integrate_branch` refuses only staged, unstaged or unmerged tracked changes in the control worktree, like `update_from_base`. Before, one untracked file refused every local merge, and no BranchMe tool can move a file.

## 0.3.17 - Unreleased

- `revert_changes` refuses only ignored files at the paths the reverted commit touches, which Git could overwrite. Before, any ignored file in the checkout (`.env`, `.pi/`, `node_modules`) refused the revert, and in a repository with installed dependencies the whole-checkout listing passed the 4 MiB read cap first ("Local Git inspection exceeded the 4 MiB safety limit"), so the tool could not run in a working project.

## 0.3.16 - Unreleased

- Added `commit_changes`, ported from CommitMe with the same behavior: `action: "gather"` returns read-only bounded commit context; `action: "commit"` commits an explicit subject or drafts one with the active model; `paths`, `steeringPrompt`, `confirm`, and unsafe-file approval work as before. The tool uses BranchMe's Git runner, lock retry, redacted Git errors, 30-second mutation timeout, worktree routing, tool mutation coordinator, and blocker guidance. Commits now stage and commit from the repository root, fixing CommitMe's failure when Pi runs in a subdirectory. The `/commitme` command is not included. Uninstall `@senad-d/commitme` to avoid two commit tools.
- Resolved Sonar findings in Git inspection, guarded index/restoration/revert operations, remote configuration, and GitHub PR workflows: extracted focused helpers, parallelized independent bounded reads, retained bounded filesystem concurrency, made alphabetical sorting explicit, and simplified validation and error formatting. Preserved strict rejection of null diff modes and added mixed-case remote sorting regression coverage.

## 0.3.15 - Unreleased

- Simplified LLM-facing descriptions, snippets, and guidelines without renaming tools or changing schemas or execution. Descriptions omit repeated names and parameter manuals; schemas explain arguments, with optional rules for essential safety and sequencing. Prose shrank from 4,170 to 1,287 words (about 69%); this is a text measurement, not a model-token count. Added scope/safety and prose-budget regressions, removed mandatory name repetition and nonempty-guideline tests, and verified single-prefix rendering in real Pi smoke.
- Removed fixed tool-count assertions, prose-total tests, and duplicate name-only inventories in favor of canonical names and exact registration/documentation/schema coverage. Agents never need to estimate an output length; `git_diff({})` uses shared defaults and reports comparison, scope, bounded filter previews, and completeness before the diff body. Added actionable local errors, neutral Git-timeout guidance, corrected guarded-switch metadata for `land_branch`, and a real Pi model-loop smoke for default diff inspection.
- Completed the shell-free workflow expansion: bounded `git_log`/`git_show`, `git_conflicts` index-stage inspection, consistent same-repository worktree routing and cross-worktree tool mutation coordination, explicit branch/rebase bases, `list_remotes`/`add_remote`/`set_upstream`, guarded `stage_changes`/`unstage_changes`, previewed `restore_paths`, and verified no-commit `revert_changes`. Ordinary commits and CommitMe remain independent. Guarded file/index operations use fresh expectations and conservative unsupported-index boundaries; explicit-base rebases/reverts protect ignored local-only residue by refusing it.
- Added `pull_request_checks`, explicit PR metadata editing, and guarded host `merge_pull_request`: complete state distinctions, expected-head leases, enabled merge methods, host-readiness checks, read-only reconciliation of uncertain writes, and no bypass/auto-cleanup/remote deletion. Expanded isolated Git/GitHub/schema/runtime tests and documented all safety boundaries in `docs/SHELL_FREE_WORKFLOWS.md`.
- Added independent read-only `git_status` for complete paginated staged/unstaged/untracked/conflicted/renamed/deleted file discovery, literal filters, verified worktree targeting, current operations, logical index and snapshot expectations, and optional filtered-file content fingerprints without exposing contents. Stale continuation and collection-time changes fail; unsafe displayed paths are explicitly non-reusable. Automatic context and CommitMe remain unchanged.
- Added read-only `git_diff`: unstaged/staged changes, captured ref comparisons with optional unique merge base, literal root-relative filters, linked-worktree targeting, and patch/stat/name-status output. Redacted/control-escaped display and details are capped at 1,000 lines / 32 KiB with explicit truncation. External diff/textconv, fsmonitor, optional locks, and lazy fetching are disabled; no diff artifact or automatic diff collection is added. Requires Git with `--no-lazy-fetch` support.
- `integrate_branch`, `conclude_merge` and `branch_status` accept optional `worktreePath`, so one git agent session can act on several worktrees of the same repository. It must be the absolute root of the primary checkout or a registered linked worktree with the same Git common directory; relative, missing, subdirectory, bare and foreign paths are refused. The tool then runs as if the session cwd were that worktree (control worktree, clean checks, `keepConflicts`, and the per-worktree mutation queue). A `conflict_kept` result now names its `worktreeRoot`.

## 0.3.14 - Unreleased

- A Git mutation that fails because another git process holds `index.lock`, `HEAD.lock` or a ref lock is retried every 250 ms for up to 10 seconds, then fails with git's error plus "The lock was still held after waiting 10 s."; lock files are never removed, and cancellation interrupts the wait without another mutation attempt. Local Git reads (status and the other snapshot reads) time out after 30 seconds instead of 5, for slow or emulated git under parallel agents.

## 0.3.13 - Unreleased

- Added optional `integrate_branch.keepConflicts` (default `false`). When true, a conflicted local integration returns `conflict_kept` with the merge left in progress for `conclude_merge` to finish after resolution or abort; default conflict handling still aborts and verifies restoration. Updated schemas, prompt guidance, documentation, and real-Git regression coverage.

## 0.3.12 - Unreleased

- Added `pull_request_files` (read-only: a PR's first 100 changed files with change type and line counts, plus its labels) and `label_pull_request` (adds 1 to 5 existing repository labels to a PR; GitHub would create an unknown label, so it is refused first). An agent can now choose and set a PR's area label from what it changes.
- `pull_request_feedback` prints each comment's and review's URL, and review ids, so a follow-up issue can quote and link the exact comment.

## 0.3.11 - Unreleased

- `land_branch` with `pullRequestNumber` accepts a local source branch that is the merged PR head or one of its ancestors: a branch left behind because the PR received commits pushed from another checkout (for example a merge of the base) holds nothing the PR lacks, and is retired. A local branch with commits the PR head does not contain is still refused, now with its own message and Blocked/Resolve guidance; a PR head that is not available locally counts as not containing it.
- Blocked/Resolve guidance for the PR-evidence refusals of `land_branch`.

## 0.3.10 - Unreleased

- Added `reply_pull_request_feedback`: one reply in a review thread of a PR, optionally resolving it, or one PR conversation comment, on open, merged and closed PRs of the repository (forks included). The thread is verified to belong to the PR, and a conversation comment's number to be a pull request, before anything is posted. Agents that address PR feedback can now answer every comment on GitHub, so the reviewer, and the next automated check, see what was handled.
- `pull_request_feedback` returns what replying and deduplication need: review thread ids, conversation comment ids, the author and time of every comment and review, the token's own login (`viewer`) with its comments marked `(you)`, and the pull request's node id. Failing check runs list up to 20 failure and warning annotations (`path:line LEVEL: message`) before their log tail, the most precise pointer for lint and test failures.

## 0.3.9 - Unreleased

- Git network commands (`fetch`, `pull`, `push`, `ls-remote`) run with terminal prompts disabled: missing credentials fail at once with git's own message instead of waiting on an unanswerable prompt until the timeout reported only "killed". For `https://github.com` the `GITHUB_TOKEN`/`GH_TOKEN` BranchMe already uses for the API now also answers git's credential request (after the user's own helpers), through the child environment, never argv. A token alone is enough for push and pull.
- `change_branch`, `pull_branch`, `rebase_branch`, `track_branch` and `update_from_base` refuse only on staged, unstaged or unmerged tracked changes and name the paths; untracked files such as a local `.env` no longer block them (git still refuses an overwrite). `land_branch` target sync treats a checkout with only untracked files as clean.
- `land_branch` releases a merged source branch checked out in the primary checkout by switching that checkout to the target (new `checkout` receipt step) before retiring it. Its text names the sync result plainly (`main fast-forwarded 79cf046 -> cd4f9ef`) instead of the mode name.
- Every tool error with a known cause ends with `Blocked:` (why) and `Resolve:` (the next call to make) lines: credentials, unreachable remote, timeout, rejected or diverged push and pull, missing remote branch, overwritten files, tracked changes, branch occupancy, in-progress operations, detached HEAD, missing upstream, GitHub token and HTTP errors, and concurrent moves. Worktree-removal guidance distinguishes untracked changes from tracked-only checkout blockers.
- Resolved Sonar findings by extracting landing guidance formatting, emitting credential fields from the runtime token, and using fixed absolute system Git executables rather than `PATH` resolution. Added timeout/cancellation and PATH-hijacking regression coverage.
- Applied untracked-file tolerance through base-update verification and merge aborts, and protected ignored-file collisions when landing switches the primary checkout. Updated security and architecture documentation for the transport and checkout boundaries.

## 0.3.8 - Unreleased

- Resolved four Sonar maintainability findings: fetch the bounded failing-job logs concurrently and simplify feedback formatting by extracting nested template literals.

## 0.3.7 - Unreleased

- Added read-only `pull_request_feedback`: one GraphQL request returns a same-repository PR's unresolved, current review threads with their comments (resolved and outdated threads counted only), review summaries with a body or requested changes, the latest 50 conversation comments, and the head commit's failing checks; for up to three failing GitHub Actions jobs it adds the log lines leading to the last `##[error]`. Agents that address PR feedback no longer need `gh pr view`, `gh api` or `gh run view`.

## 0.3.6 - Unreleased

- Resolved Sonar maintainability findings by using a set for integration-branch membership and non-mutating sorting for changed worktree paths.

- `create_branch`, `change_branch`, `pull_branch` and `push_branch` receipts carry the resulting full HEAD (`head`); `push_branch` also names the remote-tracking ref it updated (`remoteTrackingRef`) and its commit after the push (`remoteHead`), and the text result says whether it matches the local HEAD. A caller no longer needs `branch_status` after these calls to learn or prove the HEAD.
## 0.3.5 - Released

- `push_branch` never pushes onto a differently named integration branch: when the current branch's upstream is `main`, `master`, `trunk`, `develop`, or the origin default branch under another name (a feature branch created from `origin/main` with tracking), it publishes to the same-named branch on that remote with `--set-upstream`, reports `mode: "publish"`, and keeps the previous upstream in `upstream`. Previously such a branch was pushed straight onto the integration branch. Other differently named upstreams keep their explicit `HEAD:<upstream-ref>` push.
- Added optional `remove_worktree.discardChanges` (default `false`, unchanged behavior). When `true`, the user's explicit authorization, a worktree with staged, unstaged, untracked, or unmerged changes is removed with `git worktree remove --force` and the result lists every discarded path in `discardedPaths`; without it a dirty worktree is still refused, now naming the option. Locked, detached, main, current, prunable, missing, and foreign worktrees stay rejected, and the local branch is retained.

## 0.3.4 - Released

- Added `fetch_remote` for tool-native discovery of unknown remote branch names: refresh one configured remote's branch cache (default `origin`) with optional, remote-tracking-only pruning (default false). Atomic explicit mappings disable configured refmaps, tags, tag pruning, submodules, and maintenance; symbolic destination checks include dangling loose refs, and unsupported non-files ref backends fail closed.
- Extended read-only `list_branches` with optional local/remote-tracking `kind` and bounded Git branch-list glob `patterns`, applied before output limits. Documented the sequential replacement for issue branch discovery via `git fetch origin --prune` and `git branch -r --list`.

- `update_from_base` now lists every conflicting path in its text result (bounded, with an omitted count) and states whether the merge was aborted or kept.
- Added optional `update_from_base.keepConflicts` (default `false`, unchanged behavior). When `true` and the merge conflicts, the merge is verified and left in progress (status `conflict_kept`, MERGE_HEAD equal to the captured base commit, HEAD unchanged, conflicted paths unmerged) instead of being aborted; if the conflict paths cannot be captured, the verified abort runs and the error says `keepConflicts` could not be honored.
- Added `conclude_merge` with `action: "conclude" | "abort"` for the in-progress merge on the current checkout. `conclude` checks unmerged working-tree paths and staged blobs for default/custom-sized conflict markers (including diff3, CRLF, and binary content, naming the paths), stages exactly the currently unmerged paths, checks the candidate index again with `git --literal-pathspecs add --`, commits with `git commit --no-edit`, and verifies MERGE_HEAD is gone and HEAD is an exact two-parent merge of the previous HEAD and MERGE_HEAD; unrelated unstaged changes stay unstaged. Git commits the full index, including previously staged entries, so unrelated edits must not be staged during a merge. Multi-head merges are refused before mutation; lost commit responses report uncertain postconditions requiring inspection. `abort` runs `git merge --abort` with the same restoration verification as the automatic abort. Both refuse when no merge is in progress.
- Allowed missing worktree parent directories, resolved through the nearest existing directory ancestor without writing during validation. Non-directory and dangling-symlink ancestors remain rejected; Git creates missing parents only after all preflight checks pass.
- Parallelized independent read-only worktree-path, Git-operation-marker, and upstream-configuration lookups while preserving result order and validation.
- Updated the Pi development packages to `1.0.2`, replacing vulnerable transitive `brace-expansion` and `undici` versions with `5.0.12` and `8.10.2`. Updated the Git-context smoke verifier to use host-resolved imports and Pi's transcript APIs instead of the old nested dependency layout.
- Added bounded `list_branches` discovery with local/remote-tracking identity, cached upstream ahead/behind counts, symbolic refs, and worktree occupancy.
- Added `track_branch` to fetch and verify a new local tracking checkout, and `update_from_base` to merge a freshly fetched base into the current feature without rewriting published history. Both require clean idle checkouts and narrow fetch scope.
- Added `pull_request_status` for validated same-repository open/closed/merged PR lifecycle and commit identities. PR creation now returns `created` or `existing`, preserves existing PR fields, and rechecks HTTP 422 creation races without repeating the POST.
- Added optional `land_branch.pullRequestNumber` for squash/rebase cleanup: exact merged head/base and merge-commit containment are verified against the configured GitHub remote while retaining local deletion leases and truthful graph ancestry.
- Corrected stale fetch, ancestry, worktree base-ref, tool-count, and merge-policy documentation; expanded strict schema, real-Git, mocked GitHub, and runtime smoke coverage.
- Hardened tracking/base-update/landing fetches against symbolic destinations, preserved upstream configuration checks when missing cached refs are restored, blocked unsafe initialization environments and inconclusive discovery, retained inspection guidance after initialization verification failures, and redacted PR cancellation errors before truncation.
- Aligned current and historical documentation with version `0.3.1`, the nineteen-tool inventory, GitHub token use across PR status/landing/creation, and the implemented workflow module layout.

- Added `init_repository` for verified initialization of pi's exact current directory as a non-bare Git repository with an optional initial branch (default `main`). It rejects reinitialization and nested repositories, accepts no path or repository-mode controls, creates no commit or project files, and verifies the in-place `.git` directory and unborn branch.
- Added `land_branch` for deterministic post-host-merge cleanup in one queued call: explicit cwd-independent Git routing from the primary repository root, targeted remote fetch and captured ancestry proof, force-free linked-worktree removal including ignored residue, expected-HEAD-leased local source deletion against the fetched remote target, and independent final target sync (`fetch-refspec`, `pull-ff`, `skipped-dirty`, or `noop`).
- Landing refuses an unmerged source or a cwd inside the removal target, never switches branches or prunes, preserves dirty checkouts and remote branches, and supports absent-branch/worktree retries. Structured per-step receipts report redacted diagnostics, deleted ignored top-level paths, actual before/after refs, and ahead/behind counts; failed or unattempted sync is never reported as a fast-forward.
- Added bare-origin real-Git landing regression tests for the parked-main/dirty-primary incident, clean and dirty target checkouts, unmerged and dirty-worktree refusals, cwd safety, idempotence, lease races, false-success command reporting, divergence, configuration-driven pruning, and redaction.

- Allowed `branch_status` ancestry endpoints to be remote-tracking refs such as `origin/main` in addition to exact local branches; local branches take precedence and remote-tracking refs stay read-only comparison targets.
- Added optional `remote`/`branch` parameters to `fetch_branch` for a targeted fetch of one exact remote branch into its remote-tracking ref (default remote `origin`; `remote` requires `branch`) without touching local branches, the working tree, or the current branch's upstream configuration; the no-argument behavior is unchanged.
- Added an optional read-only `baseRef` parameter to `create_worktree` for `branchMode: "new"`, starting the new branch from an exact local branch, remote-tracking ref, or full commit regardless of the current checkout's branch, dirt, or staleness; the default from-`HEAD` behavior is unchanged.
- Implemented the `branchme` informational slash command with help aliases.
- Registered twenty-one strict BranchMe tools, including `fetch_remote`, `list_branches`, `track_branch`, `update_from_base`, `conclude_merge`, and `pull_request_status`, alongside: `init_repository`, `branch_status`, `change_branch`, `fetch_branch`, `pull_branch`, `rebase_branch`, `integrate_branch`, `retire_branch`, `land_branch`, `create_branch`, `push_branch`, `pull_request`, `list_worktrees`, `create_worktree`, and `remove_worktree`; generic `continue_merge`/`abort_merge` tools are intentionally absent.
- Added argv-style git helpers for repository status, branch validation/creation/switching, clean-worktree preflight, upstream detection, configured-upstream fetch, fast-forward-only current-branch pull, current-branch rebase with automatic abort on failure, verified local branch integration, current-branch push/publish, and bounded NUL-delimited worktree discovery.
- Added `integrate_branch` for exact local source-to-target integration from a clean already-current target control worktree. It rejects branch-specific target merge options that could alter the fixed policy and supports already-integrated, fast-forward, verified normal merge-commit, and automatically aborted/restored conflict outcomes with before/after ref and ancestry proofs, while exposing no fetch, push, reset, merge-message, or continuation controls.
- Added `retire_branch` for explicit deletion of one exact unoccupied local branch ref after full expected-`HEAD` matching and captured target-ancestry verification. It uses `git update-ref --no-deref -d` with an expected-old-value lease, requires explicit force authorization for unmerged history, leaves branch configuration and remote/remote-tracking refs untouched, and reports uncertain postconditions for manual inspection without reset rollback.
- Added optional targeted `branch_status.ancestry` verification for captured local source/target commits without changing automatic Git context.
- Added verified linked-worktree creation for a new branch from current `HEAD` or an unoccupied existing local branch, returning a structured ready handoff with the exact canonical absolute cwd and local branch for a caller-managed separate agent session.
- Added force-free removal for exact, verified, clean linked worktrees while preserving and re-verifying the local branch at its captured commit; main, current, dirty, detached, locked, prunable/missing, bare, and foreign worktrees are rejected. Ignored residue is protected by default and can be deleted only with explicit `deleteIgnored: true`, with redacted top-level paths returned in `deletedIgnoredPaths`.
- Added canonical absolute-path and lossless-identity validation before worktree mutations, including existing-destination, nested-worktree, common-Git-directory, repository-membership, redaction, escaping, and truncation boundaries. BranchMe does not copy ignored/untracked files or start/switch Pi sessions.
- Added GitHub repository resolution, environment-token and local `.env` token fallback handling, REST pull request creation, response validation, and token redaction.
- Added opt-in `BRANCHME_PR_AUTOFILL` support for omitted PR fields, including current/default branch inference, bounded, Markdown-safe, and token-redacted title/body generation from commit subjects, and a non-draft default.
- Allowed autonomous and delegated agents to invoke `pull_request` from user, system, or developer prompts, `AGENTS.md`, skills, automation, and subagent workflows without separate end-user confirmation.
- Added bounded automatic Git context before each agent run with branch/upstream state, working-tree counts and unstaged paths, authenticated related-open-PR lookup, and recent commits.
- Expanded `branch_status` into a shared, explicit, read-only context refresh for state that may change during a run.
- Added unit tests with mocked `pi.exec` and `fetch` for Git context collection and prompt safety, git, branch-integration, branch-retirement, and worktree helpers, GitHub helpers, command behavior, strict tool schemas, prompt metadata, and extension registration, plus isolated temporary-repository worktree, merge, and leased local-ref retirement lifecycle coverage.
- Updated public documentation for automatic and targeted ancestry context, authenticated lookup and prompt-insertion security boundaries, specialized Git-subagent worktree handoff, verified branch integration and retirement, Git extension-point risk including `reference-transaction` hooks, conflict and uncertain-outcome workflows, package structure, and validation commands.
