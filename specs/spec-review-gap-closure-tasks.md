# Review gap closure tasks

Review of BranchMe 0.4.2 for security issues, logic gaps, usage and practicality, with pi-mission as the main consumer. Every finding below was reproduced against the unmodified source in a temporary real Git repository before a task was written for it.

## How pi-mission uses BranchMe

- Implementer agents (backend, frontend, devops, tester, ux, writer) hold the read tools plus `stage_changes`, `restore_paths`, `conclude_merge` and `commit_changes`.
- Reader agents (reviewer, security, linter, researcher, investigator, fixer) hold read tools only.
- The `git` agent holds most mutation tools. It acts on the `Blocked:` and `Resolve:` lines of a refusal.
- Mission's code-driven runner (`src/bridge/flight.ts`) stops a script when a tool's structured `result` is not `success`.
- Mission runs delivery Git itself and mirrors two BranchMe tool lists by hand (`src/github/tools.ts`, `src/shared/read-only-tools.ts`).

## Findings

| Code | Area | Finding | Task |
| --- | --- | --- | --- |
| F1 | Security | `commit_changes` passes changed paths to Git as glob pathspecs. A file named `*` commits every change and skips the secret check for the rest. `app/[slug]/page.txt` also commits `app/s/page.txt`. | 1 |
| F2 | Logic | `commit_changes` during a kept merge stages unmerged paths and commits conflict markers as a merge commit. | 2 |
| F3 | Logic | `conclude_merge` stages and commits conflicts that have no markers (one side deleted the file, or binary), so nobody chose a side. pi-mission's own conclude code already refuses these. | 3 |
| F4 | Logic | `push_branch` throws after a successful push when the clone has no remote-tracking ref for the branch (single-branch clone). Every retry repeats. | 4 |
| F5 | Usage | A targeted fetch of a force-pushed remote branch is rejected, and the guidance sends the agent to pull and push. | 5, 18 |
| F6 | Logic | `@{-1}` passes branch-name validation. `create_branch` then creates the previous branch's name and reports `@{-1}`. | 6 |
| F7 | Security | `.env.local` and other `.env.*.local` files are not known secret paths, so a commit without `paths` can include them. | 7 |
| F8 | Logic | A `land_branch` refused before any cleanup reports `partial_success`. | 8 |
| F9 | Security | A relative-path `origin` such as `backups/repo.git` is read as the GitHub repository `backups/repo`. | 9 |
| F10 | Usage | `merge_pull_request` refuses with one generic sentence, whatever blocks the merge. | 10 |
| F11 | Usage | The explicit-base `rebase_branch` warning that the result cannot be pushed is only in `details`, which the model does not read. | 10 |
| F12 | Practicality | pi-mission mirrors BranchMe's network and read-only tool lists by hand. A renamed tool silently loses its token. | 11 |
| F13 | Security | `pull_request` and `reply_pull_request_feedback` publish text without the credential check `edit_pull_request` applies. | 12 |
| F14 | Docs | `SECURITY.md` says `integrate_branch` refuses untracked files. The code and README say it does not. | 13 |
| F15 | Security | `pull_request_feedback` returns comment bodies from any GitHub user with no trust signal. pi-mission's own queries read `authorAssociation`. | 14 |
| F16 | Usage | `land_branch` with a PR number says the local branch has extra commits when the real cause is a merged PR head this clone never fetched. | 15 |
| F17 | Practicality | The runtime smoke check still expected the `git_diff` and `pull_request_feedback` schemas from before 0.4.2, so `npm run validate` and the release gate failed on unmodified `main`. Found while validating. | 17 |

## Tasks

### 1. Exact pathspecs in commit_changes

- [x] Pass changed paths to `git add`, `git rm --cached` and the context diff as literal pathspecs.

#### Why
`paths` is documented as an exact allowlist and the unsafe-file check only covers listed paths. Glob characters in a file name widen both.

#### How
Prefix the three Git calls with `--literal-pathspecs`, as `stage_changes` and `conclude_merge` already do.

#### Where
`src/git-commit.ts`, `src/git-commit-context.ts`, `test/git-commit.test.mjs`, `test/commit-tools.test.mjs`, `test/git-commit-context.test.mjs`.

#### Acceptance criteria
- A commit with `paths: ["*"]` contains only the file named `*`.
- A commit with `paths: ["app/[slug]/page.txt"]` does not contain `app/s/page.txt`.
- Existing commit tests pass with the first-argument checks updated.

### 2. commit_changes refuses during an operation

- [x] Refuse `action: "commit"` while a merge, rebase, cherry-pick or revert is in progress, or while unmerged paths remain.

#### Why
`conclude_merge` is documented as the only merge-continuation surface. `commit_changes` bypasses its marker checks.

#### How
Check `getGitOperationState` and `git diff --diff-filter=U` before staging, in `createCommit` and before drafting. Word the error so the existing `Blocked:`/`Resolve:` rule points at `conclude_merge`.

#### Where
`src/git-commit.ts`, `src/tools/commit-tools.ts`, `src/commit-workflow.ts`, tests.

#### Acceptance criteria
- During a kept merge the commit is refused, nothing is staged and `MERGE_HEAD` remains.
- The refusal carries `Resolve:` naming `conclude_merge`.
- `gather` still works during a merge.

### 3. conclude_merge refuses undecided conflicts without markers

- [x] Refuse to conclude when an unmerged path has no markers and still holds the version Git left, unless its exact path is acknowledged in `keepUnmarked`.

#### Why
Git writes no markers when one side deleted the file or the file cannot be merged as text. Staging it silently picks a side.

#### How
After the marker checks, read the stages of each unmerged path (`ls-files -u`) and hash the working file as Git would store it (`hash-object`). A path is undecided when that hash equals the surviving side (one side missing), or equals ours while theirs differs and Git merged it as binary (binary content or a `merge` attribute of unset or `binary`). `keepUnmarked` accepts only paths that are undecided now.

#### Where
`src/git-integration.ts`, `src/types.ts`, `src/tools/workflow-tools.ts`, `src/blocker-guidance.ts`, tests, README, SECURITY, STRUCTURE.

#### Acceptance criteria
- Modify/delete and binary conflicts are refused with their paths listed.
- Deleting the file, changing it, or listing it in `keepUnmarked` lets the merge conclude.
- A `keepUnmarked` path that is not undecided is refused.
- A text conflict resolved to exactly our side still concludes without acknowledgment.

### 4. push_branch receipt without a remote-tracking ref

- [x] Read the remote head with `git ls-remote` when the clone keeps no tracking ref for the pushed branch.

#### Why
The push succeeded. Reporting failure makes agents retry or stop.

#### How
Use the tracking ref when it exists. Otherwise ask the remote. If that also fails, return the receipt with `remoteHead: null`.

#### Where
`src/git.ts`, `src/types.ts`, `src/tools/branchme-tools.ts`, tests.

#### Acceptance criteria
- In a single-branch clone `push_branch` returns the pushed head with `remoteHeadSource: "ls-remote"`.
- Clones with a tracking ref behave as before.

### 5. Guidance for a rejected fetch

- [x] Give a fetch rejected as non-fast-forward its own blocker rule.

#### Why
The generic rule describes a rejected push and loops.

#### How
Match a failed `git fetch` with `[rejected]` or `non-fast-forward` before the generic rule. Since task 18 only a fetch into a local branch can be rejected (the target sync of `land_branch`), so the rule names the diverged local target. It first pointed at `fetch_remote` for a rejected tracking-ref fetch; task 18 removed that case.

#### Where
`src/blocker-guidance.ts`, `test/blocker-guidance.test.mjs`, `test/land-branch.test.mjs`.

#### Acceptance criteria
- A rejected target sync gets the diverged-target guidance. A rejected push keeps its own guidance, also for a branch named `fetch-...`.

### 6. Reject @{ in branch names

- [x] Refuse any branch, remote or base name that contains `@{`.

#### Why
`git check-ref-format --branch` expands `@{-N}`, so the name acted on differs from the name validated and reported.

#### How
One check in `validateBranchNameInput`.

#### Where
`src/git.ts`, `test/git.test.mjs`.

#### Acceptance criteria
- `create_branch("@{-1}")` is refused before any Git call.

### 7. Local dotenv files are secret paths

- [x] Treat `.env.local` and `.env.*.local` as known secret paths.

#### Why
They hold machine-local secrets by convention, and pi-mission copies `.env.local` into task worktrees by default.

#### How
Extend `isKnownSecretPath` and `isSensitivePath`. Other `.env.*` variants stay allowed by path.

#### Where
`src/git-commit-context.ts`, tests.

#### Acceptance criteria
- `.env.local` and `config/.env.development.local` are flagged. `.env.example` and `.env.production` are not.

### 8. Verdict for a refused landing

- [x] Report `error` when `land_branch` was refused before any cleanup step.

#### Why
Nothing changed, so `partial_success` is wrong for code-driven callers.

#### How
In `branchMeVerdict`, a `cwd`, `fetch` or `ancestry` step with outcome `refused` is `error`.

#### Where
`src/structured-result.ts`, `test/structured-result.test.mjs`.

#### Acceptance criteria
- A preflight refusal is `error`. A refusal of one cleanup step stays `partial_success`.

### 9. Remote URLs are not owner/repo shorthand

- [x] Parse `origin` and landing remote URLs without the `owner/repo` shorthand.

#### Why
The shorthand exists for `GITHUB_REPOSITORY`. Applied to a remote URL it turns a relative path into a GitHub repository.

#### How
Add `parseGitHubRemoteUrl` and use it for remote URLs.

#### Where
`src/github.ts`, `src/git-landing.ts`, `test/github.test.mjs`.

#### Acceptance criteria
- `backups/repo.git` as `origin` resolves no repository. `GITHUB_REPOSITORY=owner/repo` still works.

### 10. Actionable merge and rebase messages

- [x] Name what blocks `merge_pull_request`, and put the rebase publication warning in the tool text.

#### Why
An agent cannot act on a generic refusal or on text it does not receive.

#### How
List each blocking readiness fact in the error and add a blocker rule. Append `publicationWarning` to the `rebase_branch` text.

#### Where
`src/github-lifecycle.ts`, `src/blocker-guidance.ts`, `src/tools/branchme-tools.ts`, tests.

#### Acceptance criteria
- The refusal names `mergeable`, `mergeState`, `reviewDecision` or `checks` with their values.
- The explicit-base rebase text contains the warning.

### 11. Exported tool classifications

- [x] Export the read-only and network tool name lists.

#### Why
pi-mission needs them to decide which agents get a GitHub token and which launches are read-only.

#### How
Add `BRANCHME_READ_ONLY_TOOL_NAMES` and `BRANCHME_NETWORK_TOOL_NAMES` to `src/constants.ts`. Worktree routing uses the first.

#### Where
`src/constants.ts`, `src/tools/worktree-routing.ts`, `test/tools.test.mjs`.

#### Acceptance criteria
- Both lists contain only registered tool names, and routing treats exactly the read-only list as read-only.

### 12. Credential check on published PR text

- [x] Refuse a PR title, body or reply that contains the active token or a high-confidence secret.

#### Why
`edit_pull_request` already refuses credentials. Creation and replies publish to GitHub unchecked.

#### How
One helper in `src/github.ts`, using the active token and the commit secret patterns, called before the POST.

#### Where
`src/github.ts`, `src/github-feedback.ts`, tests.

#### Acceptance criteria
- A body with a GitHub token pattern is refused before any request. Placeholder values pass.

### 13. Correct SECURITY.md on untracked files

- [x] State that `integrate_branch` does not refuse untracked files.

#### Why
The document contradicts the code and README.

#### How
Edit the sentence.

#### Where
`SECURITY.md`.

#### Acceptance criteria
- `SECURITY.md`, README and the code agree.

### 14. Trust signal on PR feedback

- [x] Return GitHub's author association with every thread comment, review and conversation comment, and label the bodies as untrusted.

#### Why
Anyone can comment on a public pull request. The reader needs to know who is a repository insider.

#### How
Add `authorAssociation` to the GraphQL query, the details and the byline. Add one header line.

#### Where
`src/github-feedback.ts`, `src/types.ts`, `test/pr-feedback.test.mjs`.

#### Acceptance criteria
- The text shows `@author [ASSOCIATION]` and the untrusted-data line.

### 15. Accurate refusal for an unfetched PR head

- [x] Distinguish a merged PR head that is missing locally from a local branch with extra commits.

#### Why
The current message tells the agent to deliver commits that do not exist.

#### How
Check whether the PR head commit exists locally before the containment refusal, and add a blocker rule.

#### Where
`src/git-landing.ts`, `src/blocker-guidance.ts`, `test/land-branch.test.mjs`.

#### Acceptance criteria
- A missing PR head produces its own refusal and guidance. The existing refusal is unchanged when the head is present.

### 16. Documentation and changelog

- [x] Update README, SECURITY, STRUCTURE and the changelog, and write the pi-mission follow-up plan.

#### Why
Tool contracts changed.

#### How
Edit the affected rows and paragraphs. Add `docs/PI_MISSION_FOLLOW_UP.md`. Set the package version to 0.4.3 without a tag: `test/preparation.test.mjs` requires the top changelog heading to match it, and 0.4.2 is already tagged.

#### Where
`README.md`, `SECURITY.md`, `docs/STRUCTURE.md`, `docs/SHELL_FREE_WORKFLOWS.md`, `docs/PROJECT_DEFINITION_BRIEF.md`, `CHANGELOG.md`, `AGENTS.md`, `docs/PI_MISSION_FOLLOW_UP.md`, `package.json`, `package-lock.json`.

#### Acceptance criteria
- `npm run validate` passes.

### 17. Runtime smoke expectations match the released schemas

- [x] Expect `startLine` on `git_diff`, `id` on `pull_request_feedback` and `keepUnmarked` on `conclude_merge`.

#### Why
The smoke check compares each tool's schema properties with a fixed list. Two lists were not updated in 0.4.2, so the release gate could not pass.

#### How
Update the three property lists.

#### Where
`scripts/smoke-pi-runtime.mjs`.

#### Acceptance criteria
- `npm run smoke:pi` passes.

### 18. Forced remote-tracking updates in targeted fetches

- [x] Force the remote-tracking ref update in `fetch_branch`, `track_branch`, `update_from_base` and `land_branch`, and refuse a symbolic destination in `fetch_branch`.

#### Why
Decision D1, taken by the owner on 2026-12-24: force them. A remote-tracking ref mirrors the remote, and `fetch_remote` already forces. Without it a force-pushed branch needed `fetch_remote` before any targeted tool worked.

#### How
One helper in `src/git.ts` runs every targeted tracking fetch with `+<remoteRef>:refs/remotes/<remote>/<branch>`. It refuses a symbolic destination first, because Git writes through one and a forced update would move the ref it points at (N1). It reads the ref before and after and reports `previousHead`, `head` and `rewritten`. `update_from_base` passes that on as `details.base` and names a rewritten base in its text. The upstream form of `fetch_branch` also refuses an upstream that `@{u}` resolved through a symbolic tracking ref. The fetch into a local branch in the `land_branch` target sync stays non-forced.

#### Where
`src/git.ts`, `src/git-workflow.ts`, `src/git-landing.ts`, `src/types.ts`, `src/tools/branchme-tools.ts`, `src/tools/workflow-tools.ts`, `src/blocker-guidance.ts`, `test/fetch-rewritten.test.mjs`, `test/git.test.mjs`, `test/tools.test.mjs`, `test/git-integration.test.mjs`, `test/land-branch.test.mjs`, README, SECURITY, STRUCTURE, changelog.

#### Acceptance criteria
- A force-pushed remote branch is fetched by all four tools without `fetch_remote`, and the result says it was rewritten.
- A fast-forward and a first fetch are not reported as rewrites.
- No local branch moves: `pull_branch` still refuses the diverged branch and the `land_branch` target sync still only fast-forwards.
- A symbolic remote-tracking destination is refused before any fetch.

### 19. Switch for the repository .env token fallback

- [x] Let the process environment turn off the `.env` token fallback.

#### Why
Finding N5, decided by the owner on 2026-12-24: add the switch. BranchMe reads `GITHUB_TOKEN`/`GH_TOKEN` from the repository `.env` for every session that loads it. pi-mission gives a token only to agents whose tools use GitHub and copies `.env` into task worktrees, so reader agents still made authenticated related-pull-request requests.

#### How
`BRANCHME_DOTENV_TOKEN` with the boolean values `BRANCHME_PR_AUTOFILL` accepts, on by default, read from the process environment only. When it is off and the process has no token, `resolveGitHubToken` refuses without opening the file. Every token consumer goes through that function: GitHub tools, the automatic context, and the Git transport. A refusal gets its own `Blocked:`/`Resolve:` lines. `BRANCHME_PR_AUTOFILL` in `.env` is still read.

#### Where
`src/constants.ts`, `src/github.ts`, `src/blocker-guidance.ts`, `test/github.test.mjs`, `test/git-transport.test.mjs`, `test/dotenv-token-switch.test.mjs`, `test/blocker-guidance.test.mjs`, README, SECURITY, STRUCTURE, `.env.example`, changelog.

#### Acceptance criteria
- With the switch off and a token only in `.env`: the automatic context and `branch_status` make no GitHub request, a GitHub tool refuses with guidance, and Git's child environment holds no token.
- A process token still works with the switch off.
- The switch in `.env` itself has no effect, and an invalid value hands no file token to Git.

## Critical review of the plan

- **Task 3 adds a path list to `conclude_merge`**, which the documents ruled out. Kept, because a refusal with no way to accept the current file is a dead end for a shell-free agent. `keepUnmarked` cannot stage other paths: it only acknowledges paths that are unmerged and undecided at that moment.
- **Task 3, first draft flagged every file equal to our side.** That would refuse a text conflict deliberately resolved to ours. Narrowed to the cases where Git wrote no markers.
- **Task 2 also blocks a commit during a rebase or cherry-pick a person started.** Accepted: `stage_changes` already refuses then, and unmerged paths there carry markers too.
- **Task 5 first shipped as guidance only.** Forcing the tracking-ref update changes an argv contract documented in SECURITY.md, so it was left as decision D1. The owner chose to force; task 18 implements it.
- **Task 18 accepts rewritten history without a refusal.** That is what the decision asks for and what the `fetch_remote` detour already did. To keep it visible, every tracking fetch reports `rewritten`, and `update_from_base` says so in its text. A refusal on a rewritten base was considered and dropped: it would only work on a second call, which an agent that retries would trigger without reading.
- **Task 18 and symbolic refs.** A control test shows Git moving a local branch through a symbolic tracking ref with the forced refspec, so the destination check is part of the same change. A tracking namespace that is a filesystem symlink is not checked, as in `track_branch` and `update_from_base` before; it needs write access to `.git`.
- **Task 7 changes a tested rule.** Limited to names ending in `.local`. A project that tracks such a file can still commit it with the UI approval.
- **Task 12 false positives.** The broad redaction patterns match prose like `token: value`. Only the exact active token and the high-confidence patterns block.
- **Task 14 depends on a GraphQL field.** `authorAssociation` is on the `Comment` interface, which all three node types implement, and pi-mission queries it on two of them today. Not verified against the live API in this review.
- **Task 4 makes `remoteHead` nullable.** No consumer in BranchMe or pi-mission reads it as non-null.
- **Task 19 covers the token only.** A switch for every `.env` read was considered. It would also stop `BRANCHME_PR_AUTOFILL` from the file, which nobody asked for; a host that wants no `.env` read at all sets that variable in the process environment too. The `/branchme` panel and help text are unchanged: the panel reports the token as not set, and changing either would regenerate the terminal capture for no new information.

## Not implemented

N1 (symbolic destination in `fetch_branch`) and N5 (`.env` token fallback) were implemented later as tasks 18 and 19. D1 (forced refspec) is task 18.

- **N2** Network Git uses four fixed install locations. A Git installed elsewhere (Nix, MacPorts, a user-scope Windows install) makes every network tool fail. An explicit process-environment override would fix it.
- **N3** `retire_branch` checks worktree occupancy by checked-out branch. A branch that another worktree is rebasing or bisecting shows as detached and can be retired.
- **N4** `land_branch` could fetch `refs/pull/<n>/head` to prove containment when the PR head is missing locally.
