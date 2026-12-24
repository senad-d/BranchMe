# BranchMe Structure Guide

BranchMe is a TypeScript Pi extension package for Git repository initialization, current-repository branch, verified branch-integration and retirement, linked-worktree, push, and GitHub pull request workflows.

## Source layout

```text
src/
├── extension.ts                  # extension entry point; registers command, tools, and context hook
├── constants.ts                  # names, read-only/network tool lists, and Git, context, timeout, API, and output bounds
├── types.ts                      # serializable tool details and helper result types
├── git-context.ts                # shared collector/formatter and before_agent_start prompt hook
├── commands/
│   └── branchme-command.ts       # /branchme status/help command; informational only
├── tools/
│   ├── branchme-tools.ts         # main registration, including branch discovery
│   ├── workflow-tools.ts         # tracking, base update, and PR status registration
│   ├── inspection-tools.ts       # history, blob, and conflict-stage inspection
│   ├── mutation-tools.ts         # guarded remote/index/restore/revert operations
│   ├── github-lifecycle-tools.ts # checks, explicit metadata edits, guarded host merge
│   ├── commit-tools.ts           # commit_changes gather and commit registration
│   └── worktree-routing.ts       # verified selectors and outer mutation coordination
├── blocker-guidance.ts           # known tool blockers and actionable recovery guidance
├── git-transport.ts              # absolute network Git executable, child-env credentials, cancellation
├── git.ts                        # shared argv-style Git primitives and per-repo mutation queue
├── git-discovery.ts              # bounded remote cache refresh, optional pruning, symbolic-ref safety
├── git-diff.ts                   # explicit read-only diff modes, captured refs, literal filters, bounded display
├── git-status.ts                 # paginated per-file status, logical index/snapshot and file expectations
├── git-read.ts                   # shared bounded read-only execution, validation, previews and cursors
├── git-history.ts                # pinned history and captured commit/blob inspection
├── git-conflicts.ts              # unmerged index-stage inspection and absent-version reporting
├── git-remotes.ts                # bounded remote inventory and expected-config add/upstream writes
├── git-index.ts                  # guarded exact-path staging/unstaging and expectation checks
├── git-restore.ts                # previewed, explicitly authorized tracked working-file restoration
├── git-revert.ts                 # no-commit inverse preparation and verified owned recovery/cleanup
├── git-rebase.ts                 # captured explicit-base rebase and verified restoration
├── git-workflow.ts               # narrow fetch, tracking checkout, and feature-base update
├── git-integration.ts            # integration preflight, merge, cleanup, and verification state machine
├── git-retirement.ts             # leased local-ref retirement and postcondition state machine
├── git-landing.ts                # queued post-merge cleanup, explicit cwd routing, per-step receipts
├── git-commit-context.ts         # bounded redacted commit context and unsafe-file detection
├── git-commit.ts                 # subject validation, unsafe-file checks, exact-path commit creation
├── commit-prompt.ts              # model-sized commit drafting prompt
├── commit-draft.ts               # active-model drafting with retry and repair
├── commit-workflow.ts            # draft-and-commit flow, unsafe-file approval, result details
├── truncation.ts                 # text truncation and safe display paths
├── github.ts                     # GitHub repo resolution, env/.env tokens, branch preflight, REST calls, redaction
├── github-api.ts                 # bounded authenticated requests for new lifecycle surfaces
├── github-checks.ts              # all-state checks, pagination and available host readiness
├── github-lifecycle.ts           # explicit metadata editing and leased host merge/reconciliation
├── github-feedback.ts            # review threads, failure details and replies/labels
└── ui/
    └── branchme-panel.ts         # compact /branchme status panel renderer
```

## Module boundaries

1. `src/extension.ts` stays small and registers the command, every tool in `BRANCHME_TOOL_NAMES`, and one `before_agent_start` context hook.
2. `src/git-context.ts` owns the shared read-only collector, escaped/bounded formatter, automatic system-prompt append, and the current-state output used by `branch_status`.
3. `src/commands/branchme-command.ts` parses `/branchme`, `/branchme help`, `--help`, and `-h`; it never performs git or GitHub mutations and avoids raw stdout in JSON mode.
4. `src/tools/branchme-tools.ts` owns strict TypeBox schemas, prompt metadata, bounded tool content, and safe structured details. `branch_status` delegates to the shared context collector and optional ancestry verifier; `integrate_branch` and `retire_branch` delegate to focused mutation state machines; worktree tools expose explicit inventory and verified handoff operations.
5. `src/git.ts` owns verified current-directory repository initialization plus reusable current-repository Git primitives: root and canonical common-Git-directory identity, strict direct local-ref inspection, branch/ref validation, local commit ancestry, operation-state and working-tree inspection, complete bounded worktree occupancy, branch/upstream workflows, worktree parsing/path validation/create/remove verification, and the process-local per-repository mutation queue.
6. `src/git-integration.ts` owns the integration preflight, one-window merge mutation, conflict-path capture, automatic abort or verified kept-conflict state, outcome classification, repository/ref/worktree/ancestry postcondition verification, the shared bounded conflict-path text, and `conclude_merge` (marker check, refusal of undecided conflicts without markers unless `keepUnmarked` names them, exact-path staging, `commit --no-edit`, two-parent verification, verified abort). It never fetches, pushes, resets, or switches branches.
7. `src/git-retirement.ts` owns strict runtime input validation, expected-`HEAD` and target-ancestry preflight, complete worktree-occupancy rejection, expected-old-value `update-ref` deletion, cancellation-safe final inspection, merged/forced-unmerged classification, and bounded uncertain errors. It never deletes remote or remote-tracking refs, removes worktrees, edits branch configuration, or performs reset rollback.
8. `src/github.ts` owns GitHub `owner/repo` parsing, repository boundary checks, `GITHUB_TOKEN`/`GH_TOKEN` and `BRANCHME_PR_AUTOFILL` process-env/hardened git-root `.env` resolution with the process-only `BRANCHME_DOTENV_TOKEN` switch for the `.env` token fallback, authenticated related/open/all PR lookup, PR lifecycle and merged-evidence validation, PR branch-name syntax validation, GitHub branch visibility/commit preflight, idempotent PR creation/reuse, bounded response validation, and redacted errors.
9. `src/redaction.ts` owns shared credential redaction for Git, GitHub, and prompt-bound metadata.
10. `src/types.ts` keeps serializable details shared by helpers, context, and tools.
11. `src/ui/branchme-panel.ts` renders a compact status panel and clips lines to terminal width.
12. `src/git-workflow.ts` owns tracking and base-update preflight, narrow fetching, and verified checkout/integration including the `keepConflicts` pass-through. `src/tools/workflow-tools.ts` registers those tools, `conclude_merge`, and explicit PR status.
13. `src/git-landing.ts` owns execution-only `land_branch` orchestration and receipt types. It resolves the primary checkout, routes every Git call with `-C`, and reuses queue-free targeted fetch/removal/retirement helpers under one primary-root mutation window. Remote ancestry or exact merged-PR evidence gates cleanup; final target sync independently reports exact ref observations. No startup work or persistent landing state is added.

14. `src/git-discovery.ts` owns configured-remote-wide branch-cache refresh and optional stale tracking-ref pruning with explicit internal mappings, atomic ref updates, bounded files-backend destination inspection (including dangling symrefs), and active-root/common-directory queues. It never checks out or changes local refs or upstream settings.
15. `src/git-transport.ts` wraps tool execution only: network Git uses fixed absolute system-install locations, disabled terminal prompts, and a host-scoped GitHub token helper through the child environment. Other commands delegate to Pi's exec; no process starts during registration.
16. `src/blocker-guidance.ts` appends `Blocked:`/`Resolve:` lines for known tool errors without changing cancellation, and supplies the same guidance for landing receipt refusals.

17. `src/git-diff.ts` owns explicit unstaged/staged/range inspection, optional unique merge base, captured commit identities, literal root-relative filters, same-repository worktree routing, and redaction/control escaping before 1,000-line / 32-KiB output limits. All its Git calls disable optional locks, lazy fetching, and fsmonitor; diffs disable external helpers/textconv and submodule working-tree scanning. It writes no artifact and never changes automatic context. Diff results include comparison/scope/completeness and bounded literal filter previews in model-visible text; truncation and recovery guidance precede the diff body. Agents never need an output-length input. Normal Git clean filters remain a separate trust boundary.

18. `src/git-status.ts` owns explicit per-file porcelain v2 parsing, stage/worktree/conflict/rename states, logical index fingerprints, operation reporting, root-relative filters, same-repository selectors, and stat-bound continuation. Git reads disable optional locks, lazy fetch, pagers, and fsmonitor. Two observations detect collection-time changes; cursors bind the checkout/filter/snapshot. Raw reads are capped at 4 MiB and pages at 50 entries / 24 KiB. Explicit path filters request bounded content/mode fingerprints without returning file contents. Unsafe/redacted/abbreviated paths are explicitly non-reusable. No automatic context change or mutation is added.

19. `src/git-read.ts` provides bounded read-only Git execution, captured commit resolution, literal path/ref validation, sanitized previews, blob reads, and opaque query-bound continuation. `src/git-history.ts` and `src/git-conflicts.ts` implement history/object/index-stage inspection. `src/tools/inspection-tools.ts` registers these focused tools.

20. Commit support uses the shared Git helpers, constants, types, worktree routing, and tool mutation coordinator. `commit_changes` runs inside the tool mutation coordinator. `src/git-commit-context.ts` gathers bounded, redacted commit context and detects secret, generated, binary, and unreadable files. `src/git-commit.ts` validates subjects, checks unsafe files, refuses during an in-progress operation or with unmerged paths, and stages and commits exact changed paths as literal pathspecs. `src/commit-prompt.ts` sizes the drafting prompt to the active model. `src/commit-draft.ts` drafts with the active model, with one retry or repair. `src/commit-workflow.ts` owns the shared draft-and-commit flow, unsafe-file approval, and result details. `src/truncation.ts` owns text truncation and control-character-safe display paths. `src/tools/commit-tools.ts` registers `commit_changes`.
20. `src/git-remotes.ts` inspects remote configuration and implements expected-config, common-directory-queued add/upstream changes. `src/git-index.ts` owns guarded exact-path index changes and reusable simple-index/expectation validation. `src/git-restore.ts` previews and explicitly applies tracked working-file restoration; `src/git-revert.ts` prepares no-commit inverses with owned operation cleanup. `src/git-rebase.ts` adds captured explicit-base rebase and verified recovery; existing no-base behavior remains in `src/git.ts`.
21. `src/tools/worktree-routing.ts` adds selectors to branch-dependent tools and serializes mutating tool calls through an outer process-wide coordinator, before existing helper root/common-directory queues. It never changes Pi's cwd. Direct helper callers retain their helper-level queue contracts; external writers remain outside these queues.
22. `src/github-api.ts` owns new bounded authenticated requests using existing repository/token resolution. `src/github-checks.ts` reads all check states and available host readiness; `src/github-lifecycle.ts` handles explicit metadata editing and expected-head host merge with read-only uncertain-outcome reconciliation. `src/tools/github-lifecycle-tools.ts` and `src/tools/mutation-tools.ts` register the new operations without adding startup work.

See [shell-free workflows](SHELL_FREE_WORKFLOWS.md) for exact schemas, limitations, privacy, and authorization boundaries.

## Pi extension conventions

- No long-lived processes, watchers, timers, sockets, or background jobs start in the extension factory.
- A single `before_agent_start` handler synchronously collects a fresh snapshot for each agent run and appends it to the existing system prompt; failures degrade to bounded unavailable context rather than blocking startup.
- Slash commands are informational; tools perform repository initialization, branch, integration, retirement, worktree, push, and PR actions. Commands never initialize repositories, create/remove worktrees, merge or retire branches, change cwd, or start Pi sessions. There is no context command.
- Every tool uses a strict TypeBox object schema with `additionalProperties: false`; `init_repository` accepts only optional `initialBranch`; `integrate_branch` requires exactly `sourceBranch` and `targetBranch` with optional boolean `keepConflicts` and optional `worktreePath`; `retire_branch` requires exactly `branchName`, full commit `expectedHead`, distinct `targetBranch`, and boolean `force`; `update_from_base` accepts optional boolean `keepConflicts`; `conclude_merge` requires `action` (`conclude` or `abort`) with optional `keepUnmarked` and `worktreePath`; `branch_status` accepts optional `ancestry` and `worktreePath` (an absolute root of another worktree of the same repository, resolved by `resolveRepositoryWorktreeCwd`); worktree creation requires `worktreePath`, `branchName`, and `branchMode` with optional new-mode `baseRef`, listing is empty, and removal requires `worktreePath` with optional boolean `deleteIgnored`.
- Tools use short action/effect descriptions without tool-name prefixes; argument details belong in schemas. `promptSnippet` is a brief discovery hint without Pi's automatic name prefix. `promptGuidelines` may be empty; essential safety/workflow rules name their tool because Pi renders them ungrouped. Tests guard scope, safety, and a prose-size budget; runtime smoke verifies single-prefix rendering.
- Git commands use argv arrays with cwd, signal, and timeout; network calls use the transport wrapper's absolute executable and child environment, while other commands use `pi.exec("git", args, { cwd, signal, timeout })`; `runGit` retries a command that failed on another process's `*.lock` every 250 ms for up to 10 s and never touches the lock; `init_repository` uses Pi's file-mutation queue for the new `.git` entry and queues on the canonical target directory, and repository mutations run from verified locations and same-repository mutation/PR windows are serialized per repository. Retirement uses one canonical-active-worktree-keyed queue window from preflight through final verification. The queue is process-local and does not lock a different active worktree, another Pi process, or an external Git process.
- Worktree results expose serializable requested and verified before/after state. Create returns `handoff: { cwd: <absolute>, branch, head, ready: true, summary }`; remove returns the retained branch/HEAD with `cwd: null` and `ready: false`.
- Tool details avoid token values, abort signals, runtime objects, and unbounded raw command/API output.
- Automatic and explicit context include branch/upstream/ahead-behind state, working-tree counts, up to 20 unstaged/untracked entries, related open PR state, and up to 5 recent commits. Explicit `branch_status` may additionally verify one strict local or remote-tracking source/target ancestry query; automatic context never does. Metadata values default to 512 characters and rendered context to 4,000 characters.
- Pi core packages, including `@earendil-works/pi-tui` for key/width utilities, remain in `peerDependencies` with `"*"`.

## Security-sensitive areas

- Automatic context and `branch_status` share bounded, read-only collection. They run no mutations and capture repository metadata only—never diffs or file contents.
- Repository-controlled paths, branch names, commit subjects, and PR fields are escaped, quoted, redacted, bounded, and labeled untrusted before system-prompt insertion.
- Related-PR lookup may issue an authenticated `GET /pulls` before every agent run and on explicit refresh. It has a 4-second timeout and 64 KiB response limit, and makes no unauthenticated fallback request.
- The start-of-run snapshot may be stale after a mutation in that same run; `branch_status` is the explicit read-only refresh. Its optional targeted ancestry proof accepts exact local branches or cached remote-tracking refs such as `origin/main` as read-only endpoints. Checks may be independent; when verifying an integration result or freshly fetched baseline, wait for `integrate_branch` or `fetch_branch` respectively rather than batching the dependent calls.
- `init_repository` canonicalizes pi's exact current directory, rejects filesystem root, existing `.git` entries, reinitialization, and nesting inside another repository, then runs `git init --no-template --initial-branch <name>`. It verifies the exact non-bare repository root, in-place `.git` directory, requested unborn branch, and absence of a commit. It accepts no path or repository-mode controls and performs no automatic cleanup after an uncertain failure.
- `change_branch` mutates local HEAD and working-tree files only through `git switch <branchName>` for existing local branches after a tracked-clean preflight. `change_branch`, `pull_branch`, default upstream `rebase_branch`, `track_branch`, and `update_from_base` name blocking tracked paths and permit untracked-only checkouts; explicit-base rebases require stricter clean state; standalone integration and worktree removal retain their stricter clean preflights.
- `fetch_remote` refreshes all heads for one configured remote into only its tracking namespace. Pruning is opt-in, and configured refmaps, tags, tag pruning, submodules, and maintenance are disabled. Conventional same-namespace HEAD aliases are protected by excluding the remote branch named HEAD; unsafe or dangling symbolic destinations are refused, and non-files ref backends fail closed. Active-root locking interoperates with existing same-checkout tools; a common-directory lock additionally serializes `fetch_remote` calls across linked trees. External Git processes can still race preflight.
- `fetch_branch` runs `git fetch --no-tags --no-recurse-submodules <remote> +<remote-ref>:<remote-tracking-ref>`; its explicit forced refspec updates only that tracking ref without changing local branches or working-tree files. `track_branch`, `update_from_base` and `land_branch` fetch through the same helper: a symbolic destination is refused first, and a rewritten remote branch replaces the cache and is reported (`rewritten`). Without arguments it requires a configured upstream; with an explicit `branch` (and optional configured `remote`, default `origin`) it refreshes only `refs/remotes/<remote>/<branch>` and never touches upstream configuration.
- `pull_branch` requires a clean worktree and configured upstream, then updates only the current branch with an explicit `git pull --ff-only --no-rebase --no-autostash <remote> <remote-ref>` command; divergence fails without a rebase or merge commit.
- `rebase_branch` defaults to configured upstream, or uses a captured explicit base without changing tracking. Explicit-base mode verifies failure restoration and refuses ignored residue; neither mode fetches or force-pushes.
- `integrate_branch` requires distinct existing local refs and a clean control worktree already on the target. It rejects non-empty target-branch `mergeOptions`, runs `git -c rerere.enabled=false merge --ff --no-edit --no-autostash --no-rerere-autoupdate --no-overwrite-ignore refs/heads/<sourceBranch>`, verifies before/after refs and ancestry, and classifies already-integrated, fast-forward, exact two-parent merge-commit, or conflict.
- Conflict status is emitted only after bounded lossless paths are captured, `git merge --abort` succeeds, and repository identity, exact refs, target checkout, absent operation state, and clean worktree restoration are verified. With `integrate_branch` or `update_from_base` `keepConflicts: true`, `conflict_kept` is emitted only after the paths are captured and MERGE_HEAD, unchanged HEAD, branch, repository identity, and single-merge operation state are verified; a failed capture falls back to the verified abort. Failed or uncertain postconditions throw; no reset rollback exists.
- `conclude_merge` operates only when MERGE_HEAD contains exactly one commit on a current direct local branch. `conclude` checks unmerged working-tree paths and staged changed blobs for default/custom-sized conflict markers (including diff3, CRLF, and binary content), refuses unmerged paths without markers that still hold the version Git left (the surviving file after a one-sided deletion, or our side of a binary merge) unless `keepUnmarked` names them, stages exactly the currently unmerged paths with `git --literal-pathspecs add --`, rechecks the candidate index to cover clean filters, commits the full index with `git commit --no-edit`, and verifies MERGE_HEAD is gone, HEAD moved on the same branch, and HEAD has exactly the previous HEAD and MERGE_HEAD as parents; unrelated unstaged changes stay unstaged. Already-staged entries are included in the commit; callers must not stage unrelated edits during a merge. Pre-mutation reads honor cancellation; after staging begins, bounded mutation/verification ignores cancellation. Lost commit responses report uncertain postconditions. `abort` reuses the integration abort and restoration verification.
- `retire_branch` requires one direct local ref, its exact full expected `HEAD`, one distinct direct local target, and a boolean force decision. It rejects complete-inventory worktree occupancy, proves ancestry against captured commits, and allows negative ancestry only with explicit `force: true` authorization.
- Retirement deletes only `refs/heads/<branchName>` with `git update-ref --no-deref -d <fullRef> <capturedHead>`. The expected-old-value lease prevents deleting a moved ref; final repository, target, retiring-ref, and occupancy checks run with bounded timeouts after the mutation attempt even if the caller cancels. Contradictory or inconclusive state throws an uncertain error with manual-inspection guidance and no rollback ref mutation.
- Local branch configuration, worktrees, remote refs, and remote-tracking refs remain untouched by retirement. Forced unmerged retirement may remove a commit's last local branch reference, and normal expiry/garbage collection can eventually make it unreachable.
- Git hooks, custom merge drivers, clean/smudge filters, signing policy, and `reference-transaction` hooks stay active where Git invokes them and may execute commands or network operations outside BranchMe's direct argv boundary.
- `create_branch` uses `git switch -c` at HEAD or a captured explicit base, with no hidden fetch/tracking change.
- `list_worktrees` reads a bounded `git worktree list --porcelain -z` inventory and remains explicit rather than expanding automatic active-worktree context.
- `create_worktree` requires an explicitly approved absolute destination, canonicalizes its nearest existing directory ancestor, rejects non-directory/dangling ancestors and existing or nested/common-Git-directory destinations, lets Git create missing parents after validation, and creates from current `HEAD`, from an explicit read-only `baseRef` (exact local branch, remote-tracking ref, or full commit resolved to a commit before mutation and never checked out or reset), or from an unoccupied existing local branch. It verifies canonical path, branch, `HEAD`, and cleanliness before returning a ready handoff.
- `remove_worktree` resolves an exact fresh current-repository inventory match, rejects main/current/dirty/detached/locked/prunable/missing/bare entries, and performs a bounded ignored-entry scan. Ignored residue is refused by default; optional `deleteIgnored: true` explicitly authorizes deleting it and reports redacted top-level paths. Removal remains force-free and confirms that the local branch remains at the same commit.
- `land_branch` fetches the exact remote target, requires source ancestry or exact merged GitHub evidence via `pullRequestNumber`, refuses a cwd inside the removal target, removes only a safe linked source/target checkout (including ignored residue), and lease-deletes only the source local ref against the fetched remote-tracking target. A merged source in the primary checkout is released with a tracked-clean, idle, ignored-file-protecting switch to the target and a separate `checkout` receipt. Target sync is last and uses a non-forced fetch refspec, a tracked-clean ff-only pull, tracked-dirty skip, or no-op. Failed/unattempted sync is explicit; receipts include actual before/after refs and top-level deleted ignored paths. Standalone removal/retirement defaults are unchanged.
- `push_branch` mutates remote refs only for the current branch and uses an explicit upstream remote/refspec instead of bare `git push` when an upstream exists. Its receipt reads the pushed head from the remote-tracking ref, or from the remote with `git ls-remote` when the clone keeps none for that branch.
- `commit_changes` passes changed paths as literal pathspecs, treats `.env.local` and `.env.*.local` as secret paths, and refuses to commit while a merge, rebase, cherry-pick or revert is in progress or unmerged paths remain.
- Branch, remote and base names that contain `@{` are refused before any Git call, so `@{-N}` cannot select another branch.
- Remote URLs resolve a GitHub repository only as github.com HTTPS or SSH URLs; the `owner/repo` shorthand is read from `GITHUB_REPOSITORY` alone.
- A pull request title or body and a feedback reply are refused before any request when they contain the active token or a high-confidence secret.
- `pull_request` requires resolved `headBranch` and `baseBranch` values to be distinct and exist locally, requires `headBranch` to match the GitHub-visible branch commit, queues behind already-started same-repository git mutation windows, makes GitHub REST API calls for the resolved current repository only, and rejects owner-prefixed or unsafe branch refs before the request. Omitted fields require configured autofill.
- `pull_request` reads `GITHUB_TOKEN` or `GH_TOKEN` from process environment first; only when neither process token is set does it read those token keys from a small regular `.env` file in the verified git root as a fallback, unless `BRANCHME_DOTENV_TOKEN=false` in the process environment turns that fallback off for every token consumer (tools, automatic context, Git transport). `BRANCHME_PR_AUTOFILL` uses the same process-first, `.env`-fallback precedence and defaults off.
- BranchMe does not force checkout/removal, move/prune/repair/lock/unlock worktrees, create detached/orphan worktrees, infer remote worktree branches, copy ignored/untracked files such as `.env`, delete ignored worktree residue through standalone `remove_worktree` without explicit `deleteIgnored: true` authorization, delete retained worktree branches during standalone removal, change Pi's cwd, or start Pi sessions. Outside `commit_changes`, it does not create user-authored commits or accept commit messages. It also does not stash, reset, force-push, arbitrarily edit project files, read unsupported `.env` keys, follow unsafe `.env` file types, depend on GitHub CLI, or collect telemetry. Explicit `integrate_branch`, `update_from_base`, and `conclude_merge` may let Git create a standard merge commit for divergent histories; `stage_changes`, `unstage_changes`, and `revert_changes` explicitly manage guarded index state, while `restore_paths` separately requires explicit discard authorization; `conclude_merge` still stages only formerly unmerged paths; only explicit leased `retire_branch` or merged-only `land_branch` may delete one exact local branch ref. Retirement has no bulk, inferred-target, remote, remote-tracking, rollback, or automatic worktree deletion. Git documents submodule worktree support as incomplete; BranchMe adds no force-based submodule cleanup.

`list_branches` returns bounded display metadata, including cached upstream counts and occupancy; optional kind and Git branch-list patterns filter before raw/entry limits and display redaction. `{}` preserves the full cached inventory, and automatic context is unchanged. For unknown issue branches, run `fetch_remote` separately and wait before listing. `pull_request_status` reads exact-number or latest-head PR state, not CI/review requirements. `pull_request_feedback` (in `src/github-feedback.ts`) reads unresolved review threads, review summaries, conversation comments and failing checks with Actions log tails; every author carries GitHub's author association and the bodies are labeled untrusted. `pull_request` reuses matching open PRs without overwriting their metadata. PR-aware landing verifies repository/remote identity, exact merged head/base, and merge-commit containment before allowing non-ancestor local retirement; it retains the expected-HEAD lease and reports graph ancestry separately from host evidence.

## Documentation

- `docs/PROJECT_DEFINITION_BRIEF.md` preserves the approved project definition.
- `docs/STRUCTURE.md` describes the implemented source layout.
- `docs/SMOKE_TEST.md` records isolated validation/smoke-test findings.
- `docs/SHELL_FREE_WORKFLOWS.md` documents inspection, guarded index/file operations, worktree coordination, setup, and PR lifecycle safety contracts.
- `docs/TUI_CAPTURE.md` stores deterministic text captures of BranchMe TUI/help surfaces for visual regression review.
- `docs/PI_MISSION_FOLLOW_UP.md` lists pi-mission changes proposed after the 0.4.3 review; none is implemented.

## Tests

```text
test/
├── command.test.mjs      # /branchme parsing, help, fallback, panel width
├── git-context.test.mjs  # collection, prompt hook, formatting, safety, and output bounds
├── git-diff.test.mjs     # real-Git modes, literal filters, worktree routing, safety, schemas, and output bounds
├── blocker-guidance.test.mjs # actionable blocker messages and cancellation preservation
├── git-transport.test.mjs # credential protocol, absolute Git resolution, non-interactive execution and cancellation
├── git.test.mjs          # branch/worktree parsing, validation, command construction, postconditions, failures
├── git-integration.test.mjs # isolated real-Git context, branch integration, and worktree lifecycle coverage
├── git-retirement.test.mjs # mocked retirement preflight, lease, postconditions, and failures
├── git-retirement-integration.test.mjs # isolated real-Git local-ref retirement lifecycle coverage
├── land-branch.test.mjs  # bare-origin post-merge cleanup, cwd safety, idempotence, and receipt regressions
├── conclude-merge-unmarked.test.mjs # undecided conflicts without markers and keepUnmarked
├── push-receipt.test.mjs # push receipt without a remote-tracking ref, and the refused @{-N} branch shorthand
├── fetch-rewritten.test.mjs # forced tracking fetches, rewrite reporting, and symbolic destinations
├── dotenv-token-switch.test.mjs # BRANCHME_DOTENV_TOKEN in tools, branch_status, and the automatic context
├── github.test.mjs       # GitHub parsing, token resolution, related-PR lookup, redaction
├── workflow.test.mjs     # discovery, verified remote tracking, base merges and conflicts
├── pr-workflow.test.mjs  # PR lifecycle validation, idempotence, races and schema
├── preparation.test.mjs  # package/docs/source metadata checks
├── schema-validation.test.mjs # strict TypeBox schema validation, including worktree and retirement fields
├── tools.test.mjs        # extension registration, prompt metadata, shared refresh, tool behavior
└── tui-capture.test.mjs  # generated text capture for TUI/help visual baselines
```

Validation commands:

```bash
npm run typecheck
npm run format:check
npm run test
npm run check:pack
npm run validate
npm run smoke:pi:packed # release gate for the installed npm artifact
pi --no-extensions -e .
```
