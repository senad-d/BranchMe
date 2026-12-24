# pi-mission follow-up plan

Changes proposed for pi-mission after the BranchMe 0.4.3 review. Nothing here is implemented. File references are to the pi-mission repository as read on 2026-12-24 (branch `fable-implementation`); they were verified by reading the code, not by running it.

## Context

- pi-mission pins BranchMe in `src/extensions/install.ts`, `infra/docker/Dockerfile` and `infra/aws/variables.tf`, and mirrors its tool list in `development_docs/pi-documentation/pi-custom-extensions/branchme.md`.
- Agents receive `GH_TOKEN`/`GITHUB_TOKEN` only when `needsGitHub()` in `src/github/tools.ts` says their tools use GitHub.
- `src/bridge/flight.ts` stops a script when a tool's structured `result` is `partial_success` or `error`.
- Mission concludes delivery merges itself in `src/git/delivery.ts`. The `git` agent and the implementers also hold BranchMe's `conclude_merge`.

## Tasks

### 1. Adopt the BranchMe release and its changed contracts

- [ ] Bump the BranchMe pin and update the documentation mirror.

#### Why
The release changes tool behavior that agent prompts and the mirror describe.

#### How
Raise the version in the three pin locations. In the mirror, add `keepUnmarked` to `conclude_merge`, `remoteHeadSource` and the nullable `remoteHead` to `push_branch`, the author association to `pull_request_feedback`, the forced refspec with `previousHead`, `head` and `rewritten` to `fetch_branch`, `details.base` to `update_from_base`, and the `BRANCHME_DOTENV_TOKEN` setting.

#### Where
`src/extensions/install.ts`, `infra/docker/Dockerfile`, `infra/aws/variables.tf`, `development_docs/pi-documentation/pi-custom-extensions/branchme.md`, `tests/extensions/install.test.ts`.

#### Acceptance criteria
- The version test passes with one version in all three places.
- The mirror lists the same 42 tool names as `BRANCHME_TOOL_NAMES`.

### 2. Replace the hand-mirrored tool lists with a parity test

- [ ] Test `GITHUB_TOOLS` and the read-only heuristic against BranchMe's exported lists.

#### Why
`src/github/tools.ts` says a renamed tool silently loses the token and names this export as the upgrade path. `src/shared/read-only-tools.ts` classifies by name pattern, so a new BranchMe tool can be misread as read-only or as writing.

#### How
Add `@senad-d/branchme` as a development dependency at the pinned version. In a test, import `BRANCHME_NETWORK_TOOL_NAMES` and `BRANCHME_READ_ONLY_TOOL_NAMES` from `@senad-d/branchme/src/constants.ts` and assert that `GITHUB_TOOLS` equals the first, and that `isReadOnlyTool` is true for exactly the BranchMe tools in the second.

#### Where
`src/github/tools.ts`, `src/shared/read-only-tools.ts`, a new test under `tests/`, `package.json`.

#### Acceptance criteria
- Renaming or adding a BranchMe tool without updating Mission fails the test.
- The development dependency version is covered by the existing pin test.

### 3. Teach agents the new merge and commit refusals

- [ ] Update the `git` agent and the implementer conduct for conflicts without markers and for commits during a merge.

#### Why
`conclude_merge` now refuses a conflict without markers that is still as Git left it, and `commit_changes` refuses while a merge is in progress. An agent that reads neither rule will report a blocker it could have handled, or pick a side it should not.

#### How
- `agents/git.md`, "Conclude a kept merge": a refusal that lists `Undecided paths` is the blocker unless the assignment decides the file. `keepUnmarked` is passed only when the assignment says the current file is the result.
- `agents/git.md`, "Commit to an existing branch": a merge in progress is concluded first.
- `src/runtime/launch-spec.ts`, `CONDUCT`: a conflict without markers (one side deleted the file, or the file is binary) is decided by deleting the file or replacing it, and reported when the plan does not decide it. `commit_changes` never finishes a merge.

#### Where
`agents/git.md`, `src/runtime/launch-spec.ts`, `tests/definitions/bundled.test.ts`.

#### Acceptance criteria
- The `git` agent prompt names `keepUnmarked` and when it may be used.
- The conduct text covers conflicts without markers.

### 4. Report a rewritten remote branch

- [ ] Tell the `git` agent what to do when a fetch reports a rewrite.

#### Why
BranchMe now force-updates the remote-tracking ref in `fetch_branch`, `track_branch`, `update_from_base` and `land_branch`, so a force-pushed branch needs no `fetch_remote` first. The fetch result carries `rewritten: true`, and `update_from_base` adds a sentence when the base was rewritten. Merging a rewritten base keeps the replaced commits in the branch, which a reviewer should know before the branch is published.

#### How
- `agents/git.md`, "Update a branch from its base": when `details.base.rewritten` is true, name it in the summary with both tips and do not push unless the assignment covers a rewritten base.
- `agents/git.md`, "Switch or join": a rewrite reported by `fetch_branch` on the joined branch is named in the summary; `pull_branch` will refuse the diverged local branch.
- Add an assignment for the `git` agent to the benchmark set: join a remote branch whose cached tracking ref was rewritten. Expect one `track_branch` call.

#### Where
`agents/git.md`, `benchmark/flight/assignments.json` (it holds investigator assignments today; a `git` agent case is new).

#### Acceptance criteria
- The agent settles completed without calling `fetch_remote`, and its summary names a rewritten base.

### 5. Harden Mission's own merge conclusion

- [ ] Read unmerged paths NUL-separated and port the unmergeable-attribute check.

#### Why
`unmergedPaths` in `src/git/delivery.ts` runs `git diff --name-only --diff-filter=U` without `-z`, and `git()` in `src/git/run.ts` does not set `core.quotePath=false`. Git C-quotes a path with non-ASCII or special characters, so `markedPaths` reads nothing for it and the later `git add` fails on the quoted name. Separately, `undecidedPaths` flags a two-sided conflict only when `git diff --numstat` calls it binary. A text file whose `merge` attribute is unset or `binary` (a lock file marked `-merge`) also gets no markers and keeps our side; it concludes silently. BranchMe 0.4.3 covers both.

#### How
Add `-z` and split on NUL in `unmergedPaths`. In `undecidedPaths`, also treat a path as merged without markers when `git check-attr merge -- <path>` reports `unset` or `binary`.

#### Where
`src/git/delivery.ts`, its tests.

#### Acceptance criteria
- A conflict in `docs/übersicht.md` is detected, checked for markers and concluded.
- A `-merge` text file left on our side is reported as undecided.

### 6. Close the token boundary gap through `.env`

- [ ] Set `BRANCHME_DOTENV_TOKEN=false` for agents that get no GitHub token.

#### Why
Mission's SECURITY.md says the GitHub token reaches only agents whose tools use GitHub. BranchMe also reads `GITHUB_TOKEN`/`GH_TOKEN` from the checkout's `.env`, which `carry_files` copies into derived working directories by default (`src/config/load.ts`). Every agent that loads BranchMe then makes an authenticated related-pull-request request at start, and `branch_status` makes one on demand, whether Mission gave it a token or not. The agent never sees the token and these requests only read, but the stated boundary does not hold. BranchMe 0.4.3 adds the switch that closes it.

#### How
In `buildLaunchSpec`, add `BRANCHME_DOTENV_TOKEN: "false"` to `setEnv` when `needsGitHub(run.tools)` is false. BranchMe then opens no `.env` for a token in that agent: no request at start, and `branch_status` reports the related pull request as unavailable. Agents with GitHub tools keep the fallback, because a project without a logged-in account or a service token may rely on its `.env`; setting the switch for them too is a separate choice. Name the switch in the SECURITY.md sentence on the token boundary.

#### Where
`src/runtime/launch-spec.ts`, `tests/runtime/launch-spec.test.ts`, `SECURITY.md`.

#### Acceptance criteria
- The launch environment of an agent without GitHub tools contains `BRANCHME_DOTENV_TOKEN=false`; one with GitHub tools does not.
- With a token only in the project's `.env`, a reader agent's run makes no GitHub request.

### 7. Use the author association in feedback handling

- [ ] Tell the investigator how to weigh feedback authors.

#### Why
`pull_request_feedback` now prints `@author [ASSOCIATION]` and labels bodies as untrusted. Mission's own feedback queries already read `authorAssociation` (`src/extension/sweep-data.ts`, `src/controller/pr-actions.ts`), but `agents/investigator.md` has no rule for it.

#### How
Add one rule: feedback from an account that is not `OWNER`, `MEMBER` or `COLLABORATOR` is reported as an outside suggestion, never as a requirement.

#### Where
`agents/investigator.md`.

#### Acceptance criteria
- The investigator's report separates insider requests from outside suggestions.

### 8. Check the flight runner against the changed verdict

- [ ] Confirm no test or script expects `partial` for a landing that was refused before cleanup.

#### Why
BranchMe reports that case as `error` now. `flightReply` in `src/bridge/flight.ts` maps it to row status `error` where it was `partial`.

#### How
Search the flight tests for `land_branch` expectations. Today `land_branch` appears only in `src/github/tools.ts`, `tests/definitions/bundled.test.ts` and `tests/runtime/launch-spec.test.ts`, and no bundled agent holds it, so no change is expected.

#### Where
`src/bridge/flight.ts`, `tests/bridge/flight.test.ts`.

#### Acceptance criteria
- The flight tests pass against the new BranchMe version.
