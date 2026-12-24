import assert from "node:assert/strict";
import test from "node:test";

import { Check } from "typebox/value";

import { branchMeExtension } from "../src/extension.ts";
import { branchMeVerdict, STRUCTURED_RESULT_SCHEMA, withStructuredResult } from "../src/structured-result.ts";

test("branchMeVerdict names the outcomes that return without the requested change", () => {
  assert.equal(branchMeVerdict({ action: "git_status", status: "clean" }), "success");
  assert.equal(branchMeVerdict({ status: "fast_forward" }), "success");
  assert.equal(branchMeVerdict({ status: "conflict_kept" }), "partial_success");
  assert.equal(branchMeVerdict({ status: "conflict" }), "error");
  assert.equal(branchMeVerdict({ action: "commit", committed: { commitHash: "abc" } }), "success");
  assert.equal(branchMeVerdict({ action: "commit" }), "error");
  assert.equal(branchMeVerdict({ action: "gather" }), "success");
  assert.equal(branchMeVerdict({ worktree: { outcome: "removed" }, branch: { outcome: "refused" } }), "partial_success");
  assert.equal(branchMeVerdict({ targetSync: { mode: "failed" } }), "partial_success");
  assert.equal(branchMeVerdict(undefined), "success");
});

test("branchMeVerdict reports a landing refused before any cleanup as an error", () => {
  const untouched = { worktree: { outcome: "refused" }, checkout: { outcome: "refused" }, branch: { outcome: "refused" }, targetSync: { mode: "not-run" } };
  for (const refusedStep of ["cwd", "fetch", "ancestry"]) {
    const steps = [{ step: "repository", outcome: "resolved" }, { step: refusedStep, outcome: "refused" }, { step: "worktree", outcome: "not-run" }];
    assert.equal(branchMeVerdict({ ...untouched, steps }), "error", refusedStep);
  }
  const cleanupRefused = [{ step: "ancestry", outcome: "verified" }, { step: "worktree", outcome: "refused" }, { step: "branch", outcome: "refused" }, { step: "targetSync", outcome: "pull-ff" }];
  assert.equal(branchMeVerdict({ worktree: { outcome: "refused" }, branch: { outcome: "refused" }, targetSync: { mode: "pull-ff" }, steps: cleanupRefused }), "partial_success");
  assert.equal(branchMeVerdict({ worktree: { outcome: "removed" }, branch: { outcome: "deleted" }, targetSync: { mode: "noop" }, steps: [{ step: "ancestry", outcome: "verified" }] }), "success");
  assert.equal(branchMeVerdict({ steps: "ancestry refused" }), "success");
});

test("withStructuredResult publishes JSON details with the verdict and keeps the result as it was", async () => {
  const nested = { a: 1, dropped: undefined, list: [undefined, Number.NaN] };
  const tool = {
    name: "t",
    async execute(_id, params) {
      return { content: [{ type: "text", text: "kept" }], details: { status: params.status, dropped: undefined, nested } };
    },
  };
  const wrapped = withStructuredResult(tool, branchMeVerdict);
  const result = await wrapped.execute("id", { status: "conflict_kept" });
  assert.equal(result.content[0].text, "kept");
  assert.equal(result.details.status, "conflict_kept");
  assert.equal(result.details.nested, nested);
  assert.deepEqual(nested.list, [undefined, Number.NaN]);
  assert.deepEqual(result.structuredContent, { status: "conflict_kept", nested: { a: 1, list: [null, null] }, result: "partial_success" });
  assert.ok(Check(STRUCTURED_RESULT_SCHEMA, result.structuredContent));
  assert.equal(wrapped.outputSchema, STRUCTURED_RESULT_SCHEMA);
  assert.equal(wrapped.name, "t");
});

test("non-object JSON details produce a verdict-only structured result", async () => {
  for (const details of [undefined, [], { toJSON: () => undefined }, { toJSON: () => "not an object" }]) {
    const wrapped = withStructuredResult({ execute: () => ({ details }) }, branchMeVerdict);
    const result = await wrapped.execute();
    assert.equal(result.details, details);
    assert.deepEqual(result.structuredContent, { result: "success" });
  }
});

test("every BranchMe tool declares the structured result", () => {
  const tools = [];
  const pi = new Proxy({}, {
    get(_target, property) {
      if (property === "registerTool") return (tool) => tools.push(tool);
      if (property === "events") return { on() {}, emit() {} };
      return () => undefined;
    },
  });
  branchMeExtension(pi);
  assert.ok(tools.length > 30);
  for (const tool of tools) assert.equal(tool.outputSchema, STRUCTURED_RESULT_SCHEMA, `${tool.name} has no outputSchema`);
});
