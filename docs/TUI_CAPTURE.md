# BranchMe TUI Capture

This file is a deterministic text capture of BranchMe user-facing TUI/help surfaces.
Use it as a visual baseline when improving layout, wording, spacing, or responsive behavior.
Trailing spaces are shown as `·` so formatting checks can keep the repository whitespace-clean.

Generated and verified by `test/tui-capture.test.mjs`.
Update intentionally with:

```text
UPDATE_TUI_CAPTURE=1 node --test test/tui-capture.test.mjs
```

## /branchme help

```text
# BranchMe

Git repository initialization and current-repository workflow tools for Pi.

Commands only show info; BranchMe tools perform actions.

## Workflow

0. `init_repository` — initialize the current directory when it is not already inside a Git repository.
1. `branch_status` — inspect repo and branch state.
2. `change_branch` — switch to a clean existing local branch.
3. `fetch_branch` — fetch its configured upstream remote (or an explicit `remote`/`branch`) without changing local files.
4. `pull_branch` — fast-forward from upstream, or `rebase_branch` — rebase local commits onto upstream.
5. `create_branch` — create a new branch from the updated `HEAD`.
6. `commit_changes` — create a local Conventional Commit.
7. `push_branch` — push the current branch.
8. `pull_request` — open a PR after `push_branch` completes and GitHub sees the branches.

## Discovery and PR lifecycle

- `git_status` — enumerate staged/unstaged/untracked/conflicted paths across bounded pages; repeat filters/worktreePath with next as after until complete. Stale continuation requires a restart; reuse only reusablePath paths. Explicit filters request bounded file fingerprints, never content.
- `git_diff` — read unstaged (default), staged, or ref-range diffs; supports merge-base comparisons, literal root-relative paths, and patch/stat/name-status output. Redacted display is capped at 2,000 lines / 48 KiB per page; never stages or writes files/refs. Requires Git with `--no-lazy-fetch` support.
- `git_log` / `git_show` — inspect older commits and historical blobs without checkout; history continuation pins commits and merge comparisons need an explicit parent.
- `git_conflicts` — read available base/ours/theirs index stages without resolving; missing stages are normal, and ours/theirs depend on the operation.
- `list_remotes` / `add_remote` / `set_upstream` — inspect remote destinations, add an unused credential-free remote, or configure branch tracking with expected configuration fingerprints; no hidden fetch.
- `stage_changes` / `unstage_changes` — exact approved paths and fresh HEAD/index expectations; preserve working files and never commit.
- `commit_changes` — `action: "gather"` returns read-only commit context; `action: "commit"` commits an explicit or drafted subject, `paths` limits the commit, and it never pushes.
- `restore_paths` — preview first, then apply only with explicit discard authorization and fresh per-file fingerprints; protects untracked files and logical index entries.
- `revert_changes` — prepare one non-merge commit inverse without committing; conflicts attempt verified abort/restoration, successful owned operation state is quit without discarding the inverse.
- `list_branches` — discover local/cached remote refs, upstream counts, and occupancy; optional `kind` and Git glob `patterns` filter before limits.
- `fetch_remote` — refresh all branch refs for one configured remote (default origin); optional `prune: true` deletes only its stale cached branch refs. Wait before `list_branches`.
- Issue discovery: `fetch_remote({ remote: "origin", prune: true })`, then `list_branches({ kind: "remote-tracking", patterns: ["origin/feat/23", "origin/feat/23-*"] })`.
- `fetch_remote` preserves local branches, tags, files, and upstream settings; requires the files ref backend and refuses unsafe symbolic destinations.
- `track_branch` — fetch an existing remote branch and verify a new clean local tracking checkout.
- `update_from_base` — fetch and merge an explicit base into the current clean feature, preserving published history and upstream; a conflict is aborted unless `keepConflicts: true` leaves it in progress.
- `conclude_merge` — `action: "conclude"` commits the kept merge once every conflict marker is removed; `action: "abort"` restores the branch.
- `pull_request_checks` — inspect all run/status states and available host readiness for an exact head; partial/unknown/pending/no-check states never imply approval.
- `edit_pull_request` — change explicit title/body/draft fields of an open PR, preserving omitted fields.
- `merge_pull_request` — explicitly authorized ready host merge with expected-head lease and selected method; no bypass, cleanup, or remote branch deletion.
- `pull_request_status` — inspect a PR by number, or the latest PR for a head branch; not a CI/review verdict.
- `pull_request_feedback` — read a PR's unresolved review comments and failing checks with log tails.
- `reply_pull_request_feedback` — reply to a PR review thread (optionally resolving it) or post a PR comment.
- `pull_request_files` — list a PR's changed files and current labels.
- `list_pull_requests` — list the repository's open PRs with branches, draft flag and labels.
- `label_pull_request` — add existing repository labels to a PR.
- `pull_request` — reuses an exact matching open PR without changing its title, body, or draft state.
- `land_branch` — after host merge, clean up from the primary checkout; use `pullRequestNumber` for squash/rebase evidence.

## Branch integration

- `integrate_branch` — integrate an exact local source into an exact local target; the clean control worktree must already have the target checked out.
- It never fetches or pushes; a conflict is automatically aborted after paths are captured and restoration is verified, unless `keepConflicts: true` leaves it in progress for `conclude_merge`.
- BranchMe does not resolve semantic conflicts; handle them in a separate developer workflow.

## Branch retirement

- `remove_worktree` and `retire_branch` are separate: removal retains the branch; retirement later deletes only the exact local branch ref.
- `retire_branch` requires the exact local branch, its full expected `HEAD`, and an exact local target for ancestry verification.
- Any registered worktree occupancy rejects retirement; remove an occupying linked worktree separately first.
- Merged retirement uses `force: false`; unmerged retirement requires explicit authorization with `force: true` and may make commits unreachable.
- It never directly deletes a remote or remote-tracking branch.

## Worktree handoff

- `list_worktrees` — inspect the main and linked worktrees in the current repository.
- `create_worktree` — create a linked worktree and return a ready handoff with an absolute `handoff.cwd`.
- A separate orchestrator starts the next Pi session or subagent in `handoff.cwd`.
- `remove_worktree` — remove a verified clean linked worktree while retaining its local branch; `deleteIgnored: true` explicitly deletes ignored residue.
- BranchMe does not change cwd, start Pi, or copy `.env`; `remove_worktree` never removes its retained branch automatically.

## Requirements

- Keep `git` available. Existing-repository tools run inside a Git repo; `init_repository` targets only the exact current non-repository directory.
- For PRs: GitHub `origin` and `GITHUB_TOKEN` or `GH_TOKEN` (environment or `.env`).
- Optional: set `BRANCHME_PR_AUTOFILL=true` in the environment or `.env` to generate omitted PR fields.
- `fetch_branch` without `branch`, `pull_branch`, and default `rebase_branch` require a configured upstream; explicit rebase baseRef does not.
- `create_branch` and `rebase_branch` accept captured baseRef values; fetch separately and prefer update_from_base for published features.
- Branch-dependent tools accept a verified same-repository worktreePath without changing Pi's cwd; mutating tool calls are serialized across worktrees in this process.
- `pull_branch` and `rebase_branch` require a clean working tree.
- `rebase_branch` rewrites local commits only when explicitly requested and auto-aborts on failure.
- BranchMe never force-pushes. Ordinary commits happen only through `commit_changes`. Guarded index/restore/revert tools and the existing Git-generated merge commits remain explicit actions.
```

## Panel: Tiny mode: clean branch with token

Width: 18

```text
BranchMe
branch: feature/c…
repo: senad-d/bra…
q quit
```

## Panel: Narrow mode: clean branch with token

Width: 40

```text
╭ BranchMe ──────────────────── Status ╮
│init or current repo • informational  │
│ ↑↓ section • q quit • /branchme help │
├──────────────────────────────────────┤
│ STATUS                               │
│  init_repository  -> new current dir…│
│  Current branch:    feature/current  │
│  GitHub repository: senad-d/branchme │
│  GitHub token:      present          │
│                                      │
│                                      │
│                                      │
│                                      │
├──────────────────────────────────────┤
│ 1/4 • status • init or current repos…│
╰──────────────────────────────────────╯
```

## Panel: Narrow mode: Lifecycle selected

Width: 40

```text
╭ BranchMe ───────────────── Lifecycle ╮
│init or current repo • informational  │
│ ↑↓ section • q quit • /branchme help │
├──────────────────────────────────────┤
│ LIFECYCLE                            │
│  integrate_branch -> exact local sou…│
│  control target   -> checked out + c…│
│  conflict         -> automatic verif…│
│  semantic intent  -> separate develo…│
│  remove_worktree  -> separate; branc…│
│  retire_branch    -> leased local re…│
│  retirement guard -> unoccupied + ta…│
│  remote effects   -> never delete re…│
├──────────────────────────────────────┤
│ 3/4 • lifecycle • integrate → remove…│
╰──────────────────────────────────────╯
```

## Panel: Wide mode: Status selected

Width: 80

```text
╭ BranchMe ──────────────────────────────────────────────────────────── Status ╮
│ ↑↓ section • q quit • /branchme help                                         │
├─────────────────────┬────────────────────────────────────────────────────────┤
│▶  Status            │ STATUS                                                 │
│   Workflow          │  init_repository  -> new current directory             │
│   Lifecycle         │  Current branch:    feature/current                    │
│   Worktrees         │  GitHub repository: senad-d/branchme                   │
│                     │  GitHub token:      present                            │
│                     │                                                        │
│                     │                                                        │
│                     │                                                        │
│                     │                                                        │
├─────────────────────┴────────────────────────────────────────────────────────┤
│ 1/4 • status • init or current repository • tools perform actions            │
╰──────────────────────────────────────────────────────────────────────────────╯
```

## Panel: Wide mode: Workflow selected

Width: 80

```text
╭ BranchMe ────────────────────────────────────────────────────────── Workflow ╮
│ ↑↓ section • q quit • /branchme help                                         │
├─────────────────────┬────────────────────────────────────────────────────────┤
│   Status            │ WORKFLOW                                               │
│▶  Workflow          │  branch_status    -> inspect                           │
│   Lifecycle         │  change_branch    -> existing local                    │
│   Worktrees         │  fetch_branch     -> upstream remote                   │
│                     │  pull_branch      -> fast-forward                      │
│                     │  rebase_branch    -> onto upstream                     │
│                     │  create_branch    -> from HEAD                         │
│                     │  push_branch      -> current branch                    │
│                     │  pull_request     -> after push                        │
├─────────────────────┴────────────────────────────────────────────────────────┤
│ 2/4 • workflow • inspect → change → fetch/pull/rebase → create → push → PR   │
╰──────────────────────────────────────────────────────────────────────────────╯
```

## Panel: Wide mode: Lifecycle selected

Width: 80

```text
╭ BranchMe ───────────────────────────────────────────────────────── Lifecycle ╮
│ ↑↓ section • q quit • /branchme help                                         │
├─────────────────────┬────────────────────────────────────────────────────────┤
│   Status            │ LIFECYCLE                                              │
│   Workflow          │  integrate_branch -> exact local source -> target      │
│▶  Lifecycle         │  control target   -> checked out + clean               │
│   Worktrees         │  conflict         -> automatic verified abort          │
│                     │  semantic intent  -> separate developer workflow       │
│                     │  remove_worktree  -> separate; branch retained         │
│                     │  retire_branch    -> leased local ref deletion         │
│                     │  retirement guard -> unoccupied + target ancestry      │
│                     │  remote effects   -> never delete remote refs          │
├─────────────────────┴────────────────────────────────────────────────────────┤
│ 3/4 • lifecycle • integrate → remove worktree separately → retire local ref  │
╰──────────────────────────────────────────────────────────────────────────────╯
```

## Panel: Wide mode: Worktrees selected

Width: 80

```text
╭ BranchMe ───────────────────────────────────────────────────────── Worktrees ╮
│ ↑↓ section • q quit • /branchme help                                         │
├─────────────────────┬────────────────────────────────────────────────────────┤
│   Status            │ WORKTREES                                              │
│   Workflow          │  list_worktrees   -> inspect inventory                 │
│   Lifecycle         │  create_worktree  -> ready handoff.cwd                 │
│▶  Worktrees         │  remove_worktree  -> clean linked; branch retained     │
│                     │                                                        │
│                     │                                                        │
│                     │                                                        │
│                     │                                                        │
│                     │                                                        │
├─────────────────────┴────────────────────────────────────────────────────────┤
│ 4/4 • worktrees • create → handoff cwd → next session • remove retains branch│
╰──────────────────────────────────────────────────────────────────────────────╯
```

## Panel: Very wide terminal: panel width capped

Width: 112

```text
╭ BranchMe ──────────────────────────────────────────────────────────────────────────── Status ╮
│ ↑↓ section • q quit • /branchme help                                                         │
├──────────────────────┬───────────────────────────────────────────────────────────────────────┤
│▶  Status             │ STATUS                                                                │
│   Workflow           │  init_repository  -> new current directory                            │
│   Lifecycle          │  Current branch:    main                                              │
│   Worktrees          │  GitHub repository: senad-d/BranchMe                                  │
│                      │  GitHub token:      not set                                           │
│                      │                                                                       │
│                      │                                                                       │
│                      │                                                                       │
│                      │                                                                       │
├──────────────────────┴───────────────────────────────────────────────────────────────────────┤
│ 1/4 • status • init or current repository • tools perform actions                            │
╰──────────────────────────────────────────────────────────────────────────────────────────────╯
```

## Panel: Fallback values: detached HEAD without repository or token

Width: 50

```text
╭ BranchMe ────────────────────────────── Status ╮
│init or current repo • informational            │
│ ↑↓ section • q quit • /branchme help           │
├────────────────────────────────────────────────┤
│ STATUS                                         │
│  init_repository  -> new current directory     │
│  Current branch:    detached HEAD              │
│  GitHub repository: not resolved               │
│  GitHub token:      not set                    │
│                                                │
│                                                │
│                                                │
│                                                │
├────────────────────────────────────────────────┤
│ 1/4 • warning • Unable to resolve a GitHub rep…│
╰────────────────────────────────────────────────╯
```

## Panel: Repository warning: boundary mismatch

Width: 80

```text
╭ BranchMe ──────────────────────────────────────────────────────────── Status ╮
│ ↑↓ section • q quit • /branchme help                                         │
├─────────────────────┬────────────────────────────────────────────────────────┤
│▶  Status            │ STATUS                                                 │
│   Workflow          │  init_repository  -> new current directory             │
│   Lifecycle         │  Current branch:    main                               │
│   Worktrees         │  GitHub repository: warning: Repository boundary misma…│
│                     │  GitHub token:      present                            │
│                     │                                                        │
│                     │                                                        │
│                     │                                                        │
│                     │                                                        │
├─────────────────────┴────────────────────────────────────────────────────────┤
│ 1/4 • warning • Repository boundary mismatch: local origin resolves to senad…│
╰──────────────────────────────────────────────────────────────────────────────╯
```

## Panel: Token warning: fallback error

Width: 72

```text
╭ BranchMe ──────────────────────────────────────────────────── Status ╮
│ ↑↓ section • q quit • /branchme help                                 │
├───────────────────┬──────────────────────────────────────────────────┤
│▶  Status          │ STATUS                                           │
│   Workflow        │  init_repository  -> new current directory       │
│   Lifecycle       │  Current branch:    main                         │
│   Worktrees       │  GitHub repository: senad-d/branchme             │
│                   │  GitHub token:      warning: Unable to read .env…│
│                   │                                                  │
│                   │                                                  │
│                   │                                                  │
│                   │                                                  │
├───────────────────┴──────────────────────────────────────────────────┤
│ 1/4 • warning • Unable to read .env file for GitHub token fallback: …│
╰──────────────────────────────────────────────────────────────────────╯
```

## Panel: Long values: truncation

Width: 72

```text
╭ BranchMe ──────────────────────────────────────────────────── Status ╮
│ ↑↓ section • q quit • /branchme help                                 │
├───────────────────┬──────────────────────────────────────────────────┤
│▶  Status          │ STATUS                                           │
│   Workflow        │  init_repository  -> new current directory       │
│   Lifecycle       │  Current branch:    feature/super-long-branch-na…│
│   Worktrees       │  GitHub repository: very-long-owner-name/very-lo…│
│                   │  GitHub token:      present                      │
│                   │                                                  │
│                   │                                                  │
│                   │                                                  │
│                   │                                                  │
├───────────────────┴──────────────────────────────────────────────────┤
│ 1/4 • warning • This deliberately long status note is captured to de…│
╰──────────────────────────────────────────────────────────────────────╯
```
