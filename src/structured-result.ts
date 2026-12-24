import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** A tool's own verdict on the call: Pi only marks a call failed when `execute` throws. */
export type ToolVerdict = "success" | "partial_success" | "error";

/**
 * Output schema of every tool: its details, plus `result`. A caller that runs tools from code
 * (Pi's `ctx.executeTool`, as a codemode script does) gets no `details`, only this.
 */
export const STRUCTURED_RESULT_SCHEMA = Type.Object(
  {
    result: Type.Union([Type.Literal("success"), Type.Literal("partial_success"), Type.Literal("error")]),
  },
  { additionalProperties: true },
);

type ToolLike = { execute: (...args: never[]) => Promise<{ details?: unknown }> | { details?: unknown } };

function isResultObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Project details onto a JSON object; a deep clone would retain non-JSON values such as `undefined`. */
function jsonObject(details: unknown): Record<string, unknown> {
  if (!isResultObject(details)) return {};
  const serialized = JSON.stringify(details);
  if (serialized === undefined) return {};
  const parsed: unknown = JSON.parse(serialized);
  return isResultObject(parsed) ? parsed : {};
}

/** The tool with its details published as the structured result, `result` added. */
export function withStructuredResult<T extends ToolLike>(tool: T, verdict: (details: unknown) => ToolVerdict): T {
  const execute = tool.execute as (...args: unknown[]) => Promise<{ details?: unknown }>;
  const structured = {
    ...tool,
    async execute(...args: unknown[]) {
      const result = await execute.apply(tool, args);
      return { ...result, structuredContent: { ...jsonObject(result.details), result: verdict(result.details) } };
    },
  };
  // Assigned, not spread: Pi versions before structured results do not type the field.
  return Object.assign(structured, { outputSchema: STRUCTURED_RESULT_SCHEMA }) as unknown as T;
}

/** `pi` whose `registerTool` publishes every tool's structured result. */
export function withStructuredResults(pi: ExtensionAPI, verdict: (details: unknown) => ToolVerdict): ExtensionAPI {
  function registerTool(tool: ToolLike): void {
    (pi.registerTool as (tool: unknown) => void)(withStructuredResult(tool, verdict));
  }
  return new Proxy(pi, {
    get(target, property, receiver) {
      return property === "registerTool" ? registerTool : Reflect.get(target, property, receiver);
    },
  });
}

function isRefusedLandingPreflight(step: unknown): boolean {
  const { step: name, outcome } = (step ?? {}) as { step?: unknown; outcome?: unknown };
  return outcome === "refused" && (name === "cwd" || name === "fetch" || name === "ancestry");
}

/**
 * BranchMe outcomes that are not a throw and not the requested change either. Everything else,
 * reads included, is a success.
 */
export function branchMeVerdict(details: unknown): ToolVerdict {
  const d = (details ?? {}) as {
    status?: unknown;
    action?: unknown;
    committed?: unknown;
    worktree?: { outcome?: unknown };
    checkout?: { outcome?: unknown };
    branch?: { outcome?: unknown };
    targetSync?: { mode?: unknown };
    steps?: unknown;
  };
  // integrate_branch, update_from_base: the merge is left in progress for conclude_merge.
  if (d.status === "conflict_kept") return "partial_success";
  // Conflicts with the merge aborted: nothing changed, and nothing was integrated.
  if (d.status === "conflict") return "error";
  // commit_changes was asked to commit and made none: cancelled, blocked or nothing to commit.
  if (d.action === "commit" && d.committed === undefined) return "error";
  // land_branch refused before any cleanup (unsafe cwd, failed fetch, no merge proof): nothing changed.
  if (Array.isArray(d.steps) && d.steps.some(isRefusedLandingPreflight)) return "error";
  // land_branch: a cleanup step was refused, or the target did not sync.
  const refused = [d.worktree?.outcome, d.checkout?.outcome, d.branch?.outcome].includes("refused");
  if (refused || d.targetSync?.mode === "failed") return "partial_success";
  return "success";
}
