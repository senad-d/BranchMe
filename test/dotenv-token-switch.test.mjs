import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { registerGitContextAwareness } from "../src/git-context.ts";
import { registerBranchMeTools } from "../src/tools/branchme-tools.ts";
import { checked, fixture } from "./helpers/git-fixture.mjs";

const FILE_TOKEN = "ghp_filetoken123";

// A real checkout whose origin is a GitHub URL and whose .env holds the only token.
async function repositoryWithDotEnvToken(t) {
  const f = await fixture(t);
  await checked(f.root, ["remote", "add", "origin", "https://github.com/senad-d/branchme.git"]);
  await writeFile(join(f.root, ".env"), `GITHUB_TOKEN=${FILE_TOKEN}\n`);
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, authorization: init.headers.Authorization });
    return new Response("[]", { status: 200 });
  };
  return { ...f, requests, fetchImpl };
}

function registeredTool(f, env, name) {
  const tools = [];
  registerBranchMeTools({ registerTool: (tool) => tools.push(tool), exec: f.pi.exec.bind(f.pi) }, { env, fetchImpl: f.fetchImpl });
  return tools.find((tool) => tool.name === name);
}

async function automaticContext(f, env) {
  const events = [];
  const pi = { exec: f.pi.exec.bind(f.pi), on: (name, handler) => events.push({ name, handler }) };
  registerGitContextAwareness(pi, { env, fetchImpl: f.fetchImpl });
  const { handler } = events.find((event) => event.name === "before_agent_start");
  const result = await handler(
    { type: "before_agent_start", prompt: "status", systemPrompt: "BASE", systemPromptOptions: {} },
    { cwd: f.root, signal: undefined },
  );
  return result.systemPrompt;
}

test("the automatic context makes no GitHub request from a .env token once the fallback is off", async (t) => {
  const f = await repositoryWithDotEnvToken(t);

  const prompt = await automaticContext(f, { BRANCHME_DOTENV_TOKEN: "false" });

  assert.match(prompt, /^BASE\n\n## Automatic Git Context/u);
  assert.match(prompt, /- Related PR: unavailable \("GitHub authentication is unavailable\."\)/u);
  assert.deepEqual(f.requests, []);
  assert.doesNotMatch(prompt, new RegExp(FILE_TOKEN, "u"));

  // Control: with the fallback on, the same hook sends the file token to GitHub.
  const withFallback = await automaticContext(f, {});
  assert.match(withFallback, /- Related PR: none/u);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].authorization, `Bearer ${FILE_TOKEN}`);
});

test("branch_status reports the related pull request as unavailable instead of using the .env token", async (t) => {
  const f = await repositoryWithDotEnvToken(t);

  const result = await registeredTool(f, { BRANCHME_DOTENV_TOKEN: "off" }, "branch_status").execute("call", {}, undefined, undefined, { cwd: f.root });

  assert.deepEqual(result.details.relatedPullRequest, { status: "unavailable", reason: "GitHub authentication is unavailable." });
  assert.deepEqual(f.requests, []);
});

test("a GitHub tool refuses with the process-environment guidance when the fallback is off", async (t) => {
  const f = await repositoryWithDotEnvToken(t);

  await assert.rejects(
    () => registeredTool(f, { BRANCHME_DOTENV_TOKEN: "false" }, "pull_request_status").execute("call", { number: 7 }, undefined, undefined, { cwd: f.root }),
    (error) => {
      assert.equal(error.message, [
        "GitHub token is required. Set GITHUB_TOKEN or GH_TOKEN in the process environment; the repository .env fallback is turned off by BRANCHME_DOTENV_TOKEN.",
        "Blocked: no GitHub token is in the process environment, and this session does not take one from the repository .env.",
        "Resolve: the session needs GITHUB_TOKEN or GH_TOKEN in its process environment before it starts; no tool call can add one, so report that the session has no GitHub access.",
      ].join("\n"));
      return true;
    },
  );
  assert.deepEqual(f.requests, []);

  // A process token still works with the fallback off, and the file token is not the one sent.
  await assert.rejects(
    () => registeredTool(f, { BRANCHME_DOTENV_TOKEN: "false", GH_TOKEN: "ghp_processtoken456" }, "pull_request_status").execute("call", { number: 7 }, undefined, undefined, { cwd: f.root }),
    /Pull request was not an object/u,
  );
  assert.deepEqual(f.requests.map((request) => request.authorization), ["Bearer ghp_processtoken456"]);
});
