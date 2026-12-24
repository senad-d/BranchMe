# pi-mission follow-up plan

Changes proposed for pi-mission after the BranchMe 0.4.3 review. Nothing here is implemented. File references are to the pi-mission repository as read on 2026-12-24 (branch `fable-implementation`); they were verified by reading the code, not by running it.

## Context

- pi-mission pins BranchMe in `src/extensions/install.ts`, `infra/docker/Dockerfile` and `infra/aws/variables.tf`, and mirrors its tool list in `development_docs/pi-documentation/pi-custom-extensions/branchme.md`.
- Agents receive `GH_TOKEN`/`GITHUB_TOKEN` only when `needsGitHub()` in `src/github/tools.ts` says their tools use GitHub.
- `src/bridge/flight.ts` stops a script when a tool's structured `result` is `partial_success` or `error`.
- Mission concludes delivery merges itself in `src/git/delivery.ts`. The `git` agent and the implementers also hold BranchMe's `conclude_merge`.

## Decisions for the owner

- **D1** Should BranchMe get a process-environment switch that turns off its repository `.env` token fallback, so Mission can enforce its token boundary (task 6)?
- **D2** Should targeted fetches in BranchMe force the remote-tracking update, as `fetch_remote` does? Today a force-pushed branch needs `fetch_remote` first (task 4 covers the prompt side only).

## Tasks

### 1. Adopt the BranchMe release and its changed contracts

- [ ] Bump the BranchMe pin and update the documentation mirror.

#### Why
The release changes tool behavior that agent prompts and the mirror describe.

#### How
Raise the version in the three pin locations. In the mirror, add `keepUnmarked` to `conclude_merge`, `remoteHeadSource` and the nullable `remoteHead` to `push_branch`, and the author association to `pull_request_feedback`.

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

### 4. Use the corrected fetch guidance

- [ ] Confirm the `git` agent recovers from a force-pushed remote branch.

#### Why
BranchMe now answers a rejected fetch with `Resolve: fetch_remote ...`. The `git` agent holds `fetch_remote` and already follows `Resolve:` lines, so no prompt change is expected.

#### How
Add an assignment for the `git` agent to the benchmark set: join a remote branch whose cached tracking ref was rewritten. Expect `track_branch`, then `fetch_remote`, then one retry.

#### Where
`benchmark/flight/assignments.json` (it holds investigator assignments today; a `git` agent case is new).

#### Acceptance criteria
- The agent settles completed after one `fetch_remote` and one retry.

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

- [ ] Decide D1, then either document the gap or set the switch for agents without GitHub tools.

#### Why
Mission's SECURITY.md says the GitHub token reaches only agents whose tools use GitHub. BranchMe also reads `GITHUB_TOKEN`/`GH_TOKEN` from the checkout's `.env`, which `carry_files` copies into derived working directories by default (`src/config/load.ts`). Every agent that loads BranchMe then makes an authenticated related-pull-request request at start, and `branch_status` makes one on demand, token or not from Mission. The agent never sees the token and these requests only read, but the stated boundary does not hold.

#### How
Option A: state the exception in Mission's SECURITY.md. Option B: after D1, BranchMe adds the switch and `buildLaunchSpec` sets it when `needsGitHub(run.tools)` is false.

#### Where
`SECURITY.md`, `src/runtime/launch-spec.ts`, BranchMe `src/github.ts` for option B.

#### Acceptance criteria
- The documented boundary matches what an agent without GitHub tools can cause.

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
