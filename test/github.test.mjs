import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createGitHubPullRequest,
  ensureGitHubBranchExists,
  lookupRelatedPullRequest,
  parseGitHubRemoteUrl,
  parseGitHubRepository,
  resolveDotEnvTokenFallback,
  redactSecrets,
  resolveGitHubRepository,
  resolveGitHubToken,
  resolvePullRequestAutofill,
  validatePullRequestBranchRef,
} from "../src/github.ts";

function result(overrides = {}) {
  return { stdout: "", stderr: "", code: 0, killed: false, ...overrides };
}

function makePi(routes) {
  const calls = [];
  return {
    calls,
    async exec(command, args, options) {
      assert.equal(command, "git");
      assert.equal(options.cwd, "/repo");
      calls.push({ command, args: [...args], options });
      const route = routes[args.join("\0")];
      if (!route) throw new Error(`Unexpected git command: ${args.join(" ")}`);
      return result(route);
    },
  };
}

const ctx = { cwd: "/repo" };

test("parseGitHubRepository supports HTTPS, SSH, and owner/repo formats", () => {
  assert.deepEqual(parseGitHubRepository("https://github.com/senad-d/branchme.git"), {
    owner: "senad-d",
    repo: "branchme",
  });
  assert.deepEqual(parseGitHubRepository("https://github.com/senad-d/branchme.git/"), {
    owner: "senad-d",
    repo: "branchme",
  });
  assert.deepEqual(parseGitHubRepository("git@github.com:senad-d/branchme.git"), {
    owner: "senad-d",
    repo: "branchme",
  });
  assert.equal(parseGitHubRepository("git@github.com:senad-d"), null);
  assert.deepEqual(parseGitHubRepository("ssh://git@github.com/senad-d/branchme.git"), {
    owner: "senad-d",
    repo: "branchme",
  });
  assert.deepEqual(parseGitHubRepository("senad-d/branchme"), { owner: "senad-d", repo: "branchme" });
  assert.equal(parseGitHubRepository("senad-d/branchme/extra"), null);
  assert.equal(parseGitHubRepository("https://github.com/senad-d"), null);
  assert.equal(parseGitHubRepository("https://github.com/senad-d/branchme/extra"), null);
  assert.equal(parseGitHubRepository("https://github.com/senad-d//branchme"), null);
  assert.equal(parseGitHubRepository("https://example.com/senad-d/branchme.git"), null);
});

test("parseGitHubRemoteUrl accepts github.com remote URLs but never the owner/repo shorthand", () => {
  for (const url of ["https://github.com/senad-d/branchme.git", "git@github.com:senad-d/branchme.git", "ssh://git@github.com/senad-d/branchme.git"]) {
    assert.deepEqual(parseGitHubRemoteUrl(url), { owner: "senad-d", repo: "branchme" }, url);
  }
  // As a remote URL these are relative paths to a local repository, not GitHub repositories.
  for (const url of ["senad-d/branchme", "backups/repo.git", "../other/repo", "", "https://example.com/senad-d/branchme.git"]) {
    assert.equal(parseGitHubRemoteUrl(url), null, url);
  }
});

test("resolveGitHubRepository does not read a relative-path origin as a GitHub repository", async () => {
  const pi = makePi({
    ["rev-parse\0--show-toplevel"]: { stdout: "/repo\n" },
    ["remote\0get-url\0origin"]: { stdout: "backups/repo.git\n" },
  });

  await assert.rejects(() => resolveGitHubRepository(pi, ctx, undefined, {}), /Unable to resolve a GitHub repository/u);
  assert.deepEqual(
    await resolveGitHubRepository(pi, ctx, undefined, { GITHUB_REPOSITORY: "senad-d/branchme" }),
    { owner: "senad-d", repo: "branchme" },
  );
});

test("resolveGitHubRepository uses current repository and fails closed on mismatch", async () => {
  const pi = makePi({
    ["rev-parse\0--show-toplevel"]: { stdout: "/repo\n" },
    ["remote\0get-url\0origin"]: { stdout: "https://github.com/senad-d/branchme.git\n" },
  });
  const repository = await resolveGitHubRepository(pi, ctx, undefined, { GITHUB_REPOSITORY: "senad-d/branchme" });
  assert.deepEqual(repository, { owner: "senad-d", repo: "branchme" });

  await assert.rejects(
    () => resolveGitHubRepository(pi, ctx, undefined, { GITHUB_REPOSITORY: "other/repo" }),
    /boundary mismatch/i,
  );
});

test("resolveGitHubRepository falls back to GITHUB_REPOSITORY when origin is unavailable", async () => {
  const pi = makePi({
    ["rev-parse\0--show-toplevel"]: { stdout: "/repo\n" },
    ["remote\0get-url\0origin"]: { code: 1, stderr: "origin missing\n" },
  });
  const repository = await resolveGitHubRepository(pi, ctx, undefined, { GITHUB_REPOSITORY: "senad-d/branchme" });
  assert.deepEqual(repository, { owner: "senad-d", repo: "branchme" });
});

test("resolveGitHubRepository fails outside a git repository even with env fallback", async () => {
  const pi = makePi({
    ["rev-parse\0--show-toplevel"]: { code: 128, stderr: "fatal: not a git repository\n" },
  });

  await assert.rejects(
    () => resolveGitHubRepository(pi, ctx, undefined, { GITHUB_REPOSITORY: "senad-d/branchme" }),
    /not a git repository/i,
  );
});

test("resolveGitHubToken uses process environment and prefers GITHUB_TOKEN", async () => {
  assert.deepEqual(await resolveGitHubToken({ GITHUB_TOKEN: " github-token ", GH_TOKEN: "gh-token" }), {
    token: "github-token",
    source: "GITHUB_TOKEN",
  });
  assert.deepEqual(await resolveGitHubToken({ GH_TOKEN: " gh-token " }), { token: "gh-token", source: "GH_TOKEN" });
  await assert.rejects(() => resolveGitHubToken({}), /GITHUB_TOKEN or GH_TOKEN/);
});

test("resolveGitHubToken falls back to local .env tokens", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "branchme-env-"));
  try {
    await writeFile(
      join(cwd, ".env"),
      ["# token fallback", "NOT_A_TOKEN=ignored", "malformed token line", "GITHUB_TOKEN= github_pat_from_file # inline comment", "GH_TOKEN=ghp_secondary"].join(
        "\n",
      ),
      "utf8",
    );

    assert.deepEqual(await resolveGitHubToken({}, { cwd }), {
      token: "github_pat_from_file",
      source: "GITHUB_TOKEN (.env)",
    });
    assert.deepEqual(await resolveGitHubToken({ GH_TOKEN: " process-token " }, { cwd }), {
      token: "process-token",
      source: "GH_TOKEN",
    });

    await writeFile(join(cwd, ".env"), ["NOT_A_TOKEN=ignored", "export GH_TOKEN = \" ghp_quoted#token \""].join("\n"), "utf8");
    assert.deepEqual(await resolveGitHubToken({}, { cwd }), {
      token: "ghp_quoted#token",
      source: "GH_TOKEN (.env)",
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resolveGitHubToken rejects unsafe, oversized, and aborted .env fallback reads", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "branchme-env-hardening-"));
  try {
    await assert.rejects(() => resolveGitHubToken({}, { cwd }), /GITHUB_TOKEN or GH_TOKEN/);

    await mkdir(join(cwd, ".env"));
    await assert.rejects(() => resolveGitHubToken({}, { cwd }), /regular file/i);
    await rm(join(cwd, ".env"), { recursive: true, force: true });

    await writeFile(join(cwd, ".env"), `GITHUB_TOKEN=ghp_${"a".repeat(70 * 1024)}\n`, "utf8");
    await assert.rejects(() => resolveGitHubToken({}, { cwd }), /too large|byte limit/i);
    await rm(join(cwd, ".env"), { force: true });

    await writeFile(join(cwd, ".env"), "GITHUB_TOKEN=ghp_filetoken123\n", "utf8");
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => resolveGitHubToken({}, { cwd, signal: controller.signal }), /aborted/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

const DOTENV_FALLBACK_OFF = "GitHub token is required. Set GITHUB_TOKEN or GH_TOKEN in the process environment; the repository .env fallback is turned off by BRANCHME_DOTENV_TOKEN.";

test("BRANCHME_DOTENV_TOKEN turns off the repository .env token fallback without opening the file", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "branchme-env-switch-"));
  try {
    await writeFile(join(cwd, ".env"), "GITHUB_TOKEN=github_pat_from_file\nBRANCHME_PR_AUTOFILL=true\n", "utf8");
    for (const off of ["false", "0", "no", "off", " FALSE "]) {
      await assert.rejects(() => resolveGitHubToken({ BRANCHME_DOTENV_TOKEN: off }, { cwd }), (error) => {
        assert.equal(error.message, DOTENV_FALLBACK_OFF, off);
        return true;
      });
    }
    for (const on of ["true", "1", "yes", "on"]) {
      assert.equal((await resolveGitHubToken({ BRANCHME_DOTENV_TOKEN: on }, { cwd })).source, "GITHUB_TOKEN (.env)", on);
    }
    // A process token is still used: the switch concerns the file only.
    assert.deepEqual(await resolveGitHubToken({ BRANCHME_DOTENV_TOKEN: "false", GH_TOKEN: "process-token" }, { cwd }), {
      token: "process-token",
      source: "GH_TOKEN",
    });
    await assert.rejects(
      () => resolveGitHubToken({ BRANCHME_DOTENV_TOKEN: "sometimes" }, { cwd }),
      /BRANCHME_DOTENV_TOKEN must be one of true, false, 1, 0, yes, no, on, or off\./u,
    );
    // The non-secret setting in the same file is still read.
    assert.equal(await resolvePullRequestAutofill({ BRANCHME_DOTENV_TOKEN: "false" }, { cwd }), true);

    // With the fallback off the file is not inspected: an unusable .env no longer changes the answer.
    await rm(join(cwd, ".env"), { force: true });
    await mkdir(join(cwd, ".env"));
    await assert.rejects(() => resolveGitHubToken({}, { cwd }), /regular file/iu);
    await assert.rejects(() => resolveGitHubToken({ BRANCHME_DOTENV_TOKEN: "false" }, { cwd }), (error) => error.message === DOTENV_FALLBACK_OFF);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the .env fallback switch is read from the process environment only, never from the repository .env", async () => {
  assert.equal(resolveDotEnvTokenFallback({}), true);
  assert.equal(resolveDotEnvTokenFallback({ BRANCHME_DOTENV_TOKEN: "off" }), false);
  const cwd = await mkdtemp(join(tmpdir(), "branchme-env-switch-file-"));
  try {
    await writeFile(join(cwd, ".env"), "BRANCHME_DOTENV_TOKEN=false\nGH_TOKEN=ghp_filetoken123\n", "utf8");
    assert.deepEqual(await resolveGitHubToken({}, { cwd }), { token: "ghp_filetoken123", source: "GH_TOKEN (.env)" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("resolvePullRequestAutofill defaults off and supports process or local .env configuration", async () => {
  assert.equal(await resolvePullRequestAutofill({}), false);
  assert.equal(await resolvePullRequestAutofill({ BRANCHME_PR_AUTOFILL: "true" }), true);
  assert.equal(await resolvePullRequestAutofill({ BRANCHME_PR_AUTOFILL: "0" }), false);
  await assert.rejects(
    () => resolvePullRequestAutofill({ BRANCHME_PR_AUTOFILL: "sometimes" }),
    /BRANCHME_PR_AUTOFILL must be one of true, false/i,
  );

  const cwd = await mkdtemp(join(tmpdir(), "branchme-autofill-env-"));
  try {
    await writeFile(
      join(cwd, ".env"),
      "BRANCHME_PR_AUTOFILL=\"yes\" # enable omitted fields\nUNSUPPORTED_SETTING=true\n",
      "utf8",
    );
    assert.equal(await resolvePullRequestAutofill({}, { cwd }), true);
    assert.equal(await resolvePullRequestAutofill({ BRANCHME_PR_AUTOFILL: "off" }, { cwd }), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("redactSecrets removes tokens and token-like request data", () => {
  const token = "ghp_secret123";
  const redacted = redactSecrets(
    [
      `Authorization: Bearer ${token}`,
      `token=${token}`,
      `plain ${token}`,
      "clone https://user:ghp_urlsecret123@github.com/senad-d/branchme.git",
      "safe https://github.com/senad-d/branchme",
      "header Bearer bearer_token-123+/=",
      "classic ghp_classic_ABC123",
      "fine github_pat_fg_ABC123",
    ].join("; "),
    [token],
  );

  assert.doesNotMatch(redacted, /secret123|bearer_token|ghp_classic|github_pat_fg/u);
  assert.match(redacted, /https:\/\/\[REDACTED\]@github\.com\/senad-d\/branchme\.git/u);
  assert.match(redacted, /safe https:\/\/github\.com\/senad-d\/branchme/u);
  assert.match(redacted, /header Bearer \[REDACTED\]/u);
  assert.match(redacted, /\[REDACTED\]/u);
});

test("validatePullRequestBranchRef accepts local branch names and rejects cross-repository or unsafe refs", () => {
  assert.doesNotThrow(() => validatePullRequestBranchRef("feature/current", "headBranch"));
  assert.doesNotThrow(() => validatePullRequestBranchRef("release/v1.2", "baseBranch"));

  for (const value of [
    "other-owner:feature/current",
    "../feature",
    "feature/../main",
    "feature branch",
    "feature\nmain",
    "feature\\main",
    "feature~main",
    "feature@{upstream}",
    "refs/heads/feature",
    "feature.lock",
    "feature//main",
    "/feature",
    "feature.",
    "@",
  ]) {
    assert.throws(() => validatePullRequestBranchRef(value, "headBranch"), /headBranch/u);
  }
});

function relatedPullRequestRoutes(overrides = {}) {
  return {
    ["rev-parse\0--show-toplevel"]: { stdout: "/repo\n" },
    ["symbolic-ref\0--quiet\0--short\0HEAD"]: { stdout: "feature/current\n" },
    ["remote\0get-url\0origin"]: { stdout: "https://github.com/senad-d/branchme.git\n" },
    ...overrides,
  };
}

function relatedPullRequestPayload(overrides = {}) {
  return {
    number: 42,
    html_url: "https://github.com/senad-d/branchme/pull/42",
    title: "Add current branch support",
    state: "open",
    draft: false,
    head: {
      ref: "feature/current",
      repo: { full_name: "senad-d/branchme" },
    },
    base: { ref: "main" },
    ...overrides,
  };
}

function abortingFetch(_url, init) {
  return new Promise((_resolve, reject) => {
    const rejectForAbort = () => reject(new DOMException("request aborted ghp_secret123", "AbortError"));
    if (init.signal.aborted) {
      rejectForAbort();
      return;
    }
    init.signal.addEventListener("abort", rejectForAbort, { once: true });
  });
}

test("lookupRelatedPullRequest requests one open PR for the current repository branch", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return new Response(
      JSON.stringify([
        relatedPullRequestPayload({
          title: `line\n\u001b[31m github_pat_titlesecret123 ${"x".repeat(600)}`,
        }),
      ]),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const pi = makePi(relatedPullRequestRoutes());

  const result = await lookupRelatedPullRequest(pi, ctx, {
    env: { GITHUB_TOKEN: "ghp_secret123" },
    fetchImpl,
  });

  assert.equal(result.status, "found");
  assert.deepEqual(
    { ...result.pullRequest, title: undefined },
    {
      repository: { owner: "senad-d", repo: "branchme" },
      number: 42,
      url: "https://github.com/senad-d/branchme/pull/42",
      title: undefined,
      state: "open",
      draft: false,
      head: "feature/current",
      base: "main",
    },
  );
  assert.ok(result.pullRequest.title.length <= 512);
  assert.match(result.pullRequest.title, /\\u000a\\u001b/u);
  assert.doesNotMatch(result.pullRequest.title, /titlesecret|[\u0000-\u001f\u007f-\u009f]/u);
  assert.equal(
    requests[0].url,
    "https://api.github.com/repos/senad-d/branchme/pulls?state=open&head=senad-d%3Afeature%2Fcurrent&per_page=1",
  );
  assert.equal(requests[0].init.method, "GET");
  assert.equal(requests[0].init.body, undefined);
  assert.equal(requests[0].init.headers.Accept, "application/vnd.github+json");
  assert.equal(requests[0].init.headers.Authorization, "Bearer ghp_secret123");
  assert.equal(requests[0].init.headers["X-GitHub-Api-Version"], "2022-11-28");
  assert.equal(requests[0].init.signal instanceof AbortSignal, true);
  assert.deepEqual(
    pi.calls.map((call) => call.args),
    [
      ["rev-parse", "--show-toplevel"],
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      ["rev-parse", "--show-toplevel"],
      ["remote", "get-url", "origin"],
    ],
  );
});

test("lookupRelatedPullRequest returns none only for a successful empty array", async () => {
  const pi = makePi(relatedPullRequestRoutes());
  const result = await lookupRelatedPullRequest(pi, ctx, {
    env: { GH_TOKEN: "ghp_secret123" },
    fetchImpl: async () => new Response("[]", { status: 200 }),
  });

  assert.deepEqual(result, { status: "none" });
});

test("lookupRelatedPullRequest skips unauthenticated, detached, and non-GitHub requests", async () => {
  const cases = [
    ["missing token", relatedPullRequestRoutes(), {}, /authentication/i],
    [
      "detached HEAD",
      relatedPullRequestRoutes({
        ["symbolic-ref\0--quiet\0--short\0HEAD"]: { code: 1 },
        ["rev-parse\0--verify\0HEAD"]: { stdout: "a".repeat(40) },
      }),
      { GITHUB_TOKEN: "ghp_secret123" },
      /detached/i,
    ],
    [
      "non-GitHub origin",
      relatedPullRequestRoutes({
        ["remote\0get-url\0origin"]: { stdout: "https://example.com/senad-d/branchme.git\n" },
      }),
      { GITHUB_TOKEN: "ghp_secret123" },
      /could not be resolved/i,
    ],
  ];

  for (const [name, routes, env, reasonPattern] of cases) {
    let fetchCalls = 0;
    const result = await lookupRelatedPullRequest(makePi(routes), ctx, {
      env,
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("unauthenticated request should not occur");
      },
    });

    assert.equal(result.status, "unavailable", name);
    assert.match(result.reason, reasonPattern, name);
    assert.equal(fetchCalls, 0, name);
  }
});

test("lookupRelatedPullRequest uses the verified git-root .env token fallback", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "branchme-related-pr-"));
  try {
    await writeFile(join(repoRoot, ".env"), "GH_TOKEN=ghp_rootsecret123\n", "utf8");
    const calls = [];
    const pi = {
      async exec(command, args, options) {
        calls.push({ command, args, options });
        if (args[0] === "rev-parse") return result({ stdout: `${repoRoot}\n` });
        if (args[0] === "symbolic-ref") return result({ stdout: "feature/current\n" });
        if (args[0] === "remote") return result({ stdout: "https://github.com/senad-d/branchme.git\n" });
        throw new Error(`Unexpected git command: ${args.join(" ")}`);
      },
    };
    let authorization = "";

    const related = await lookupRelatedPullRequest(pi, { cwd: join(repoRoot, "subdir") }, {
      env: {},
      fetchImpl: async (_url, init) => {
        authorization = init.headers.Authorization;
        return new Response("[]", { status: 200 });
      },
    });

    assert.deepEqual(related, { status: "none" });
    assert.equal(authorization, "Bearer ghp_rootsecret123");
    assert.equal(calls.every((call) => call.command === "git"), true);
    assert.equal(calls.slice(1).every((call) => call.options.cwd === repoRoot), true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("lookupRelatedPullRequest makes no request when the .env fallback is off and the process has no token", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "branchme-related-pr-switch-"));
  try {
    await writeFile(join(repoRoot, ".env"), "GH_TOKEN=ghp_rootsecret123\n", "utf8");
    const pi = {
      async exec(_command, args) {
        if (args[0] === "rev-parse") return result({ stdout: `${repoRoot}\n` });
        if (args[0] === "symbolic-ref") return result({ stdout: "feature/current\n" });
        if (args[0] === "remote") return result({ stdout: "https://github.com/senad-d/branchme.git\n" });
        throw new Error(`Unexpected git command: ${args.join(" ")}`);
      },
    };
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push(init.headers.Authorization);
      return new Response("[]", { status: 200 });
    };

    const off = await lookupRelatedPullRequest(pi, { cwd: repoRoot }, { env: { BRANCHME_DOTENV_TOKEN: "false" }, fetchImpl });
    assert.deepEqual(off, { status: "unavailable", reason: "GitHub authentication is unavailable." });
    assert.deepEqual(requests, []);

    // Control: the same lookup uses the file token while the fallback is on.
    assert.deepEqual(await lookupRelatedPullRequest(pi, { cwd: repoRoot }, { env: {}, fetchImpl }), { status: "none" });
    assert.deepEqual(requests, ["Bearer ghp_rootsecret123"]);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("lookupRelatedPullRequest converts timeout and caller abort into safe unavailable results", async () => {
  const timedOut = await lookupRelatedPullRequest(makePi(relatedPullRequestRoutes()), ctx, {
    env: { GITHUB_TOKEN: "ghp_secret123" },
    fetchImpl: abortingFetch,
    timeoutMs: 10,
  });
  assert.equal(timedOut.status, "unavailable");
  assert.match(timedOut.reason, /timed out/i);
  assert.doesNotMatch(timedOut.reason, /secret123/i);

  const controller = new AbortController();
  controller.abort();
  const pi = makePi({});
  const cancelled = await lookupRelatedPullRequest(pi, ctx, {
    env: { GITHUB_TOKEN: "ghp_secret123" },
    fetchImpl: abortingFetch,
    signal: controller.signal,
  });
  assert.deepEqual(cancelled, {
    status: "unavailable",
    reason: "Related pull request lookup was cancelled.",
  });
  assert.equal(pi.calls.length, 0);
});

test("lookupRelatedPullRequest safely rejects HTTP, malformed, oversized, and mismatched responses", async () => {
  const oversized = JSON.stringify([relatedPullRequestPayload({ title: "x".repeat(70 * 1024) })]);
  const cases = [
    ["HTTP failure", async () => new Response("bad token ghp_secret123", { status: 500 }), /HTTP 500/i],
    ["malformed JSON", async () => new Response("[not-json", { status: 200 }), /invalid/i],
    ["non-array JSON", async () => new Response("{}", { status: 200 }), /invalid/i],
    ["oversized response", async () => new Response(oversized, { status: 200 }), /invalid/i],
    [
      "wrong head repository",
      async () =>
        new Response(
          JSON.stringify([
            relatedPullRequestPayload({
              head: { ref: "feature/current", repo: { full_name: "other/repo" } },
            }),
          ]),
          { status: 200 },
        ),
      /invalid/i,
    ],
    [
      "missing fields",
      async () => new Response(JSON.stringify([{ number: 42 }]), { status: 200 }),
      /invalid/i,
    ],
  ];

  for (const [name, fetchImpl, reasonPattern] of cases) {
    const related = await lookupRelatedPullRequest(makePi(relatedPullRequestRoutes()), ctx, {
      env: { GITHUB_TOKEN: "ghp_secret123" },
      fetchImpl,
    });
    assert.equal(related.status, "unavailable", name);
    assert.match(related.reason, reasonPattern, name);
    assert.doesNotMatch(related.reason, /secret123|bad token|not-json/i, name);
    assert.ok(related.reason.length < 200, name);
  }
});

test("ensureGitHubBranchExists checks encoded branch refs and returns push guidance on 404", async () => {
  const commitSha = "a".repeat(40);
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    const payload = requests.length === 1 ? { name: "feature/current", commit: { sha: commitSha } } : { message: "missing ghp_secret123" };
    return new Response(JSON.stringify(payload), {
      status: requests.length === 1 ? 200 : 404,
      headers: { "content-type": "application/json" },
    });
  };

  const details = await ensureGitHubBranchExists(
    { owner: "senad-d", repo: "branchme" },
    "feature/current",
    "headBranch",
    "ghp_secret123",
    { fetchImpl },
  );
  assert.deepEqual(details, { name: "feature/current", commitSha });
  assert.equal(requests[0].url, "https://api.github.com/repos/senad-d/branchme/branches/feature%2Fcurrent");
  assert.equal(requests[0].init.headers.Authorization, "Bearer ghp_secret123");

  await assert.rejects(
    () => ensureGitHubBranchExists({ owner: "senad-d", repo: "branchme" }, "feature/missing", "headBranch", "ghp_secret123", { fetchImpl }),
    (error) =>
      error instanceof Error &&
      /Run push_branch and wait for it to complete before calling pull_request/i.test(error.message) &&
      !/secret123/u.test(error.message),
  );
  assert.equal(requests[1].url, "https://api.github.com/repos/senad-d/branchme/branches/feature%2Fmissing");
});

function unreadableResponse(status) {
  return new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(new Error("read failed ghp_secret123"));
      },
    }),
    { status },
  );
}

test("ensureGitHubBranchExists reports malformed, truncated, and failed responses safely", async () => {
  const repository = { owner: "senad-d", repo: "branchme" };
  const branchName = "feature/current";
  const token = "ghp_secret123";
  const validSha = "a".repeat(40);
  const cases = [
    ["invalid json", async () => new Response("not json", { status: 200 }), /not valid JSON/i],
    ["invalid payload", async () => new Response(JSON.stringify({ name: branchName, commit: { sha: "bad" } }), { status: 200 }), /missing commit\.sha/i],
    ["truncated response", async () => new Response(JSON.stringify({ name: branchName, commit: { sha: validSha }, pad: "x".repeat(70 * 1024) }), { status: 200 }), /byte limit/i],
    ["http error", async () => new Response("bad token ghp_secret123", { status: 500 }), /HTTP 500/i],
    ["read failure", async () => unreadableResponse(200), /could not be read/i],
    ["error read failure", async () => unreadableResponse(500), /unable to read error response/i],
  ];

  for (const [name, fetchImpl, messagePattern] of cases) {
    await assert.rejects(
      () => ensureGitHubBranchExists(repository, branchName, "headBranch", token, { fetchImpl }),
      (error) => error instanceof Error && messagePattern.test(error.message) && !/secret123/u.test(error.message),
      `${name} should fail safely`,
    );
  }

  await assert.rejects(
    () =>
      ensureGitHubBranchExists(repository, branchName, "headBranch", token, {
        fetchImpl: async () => {
          throw new Error("network failed ghp_secret123");
        },
      }),
    (error) => error instanceof Error && /request failed/i.test(error.message) && !/secret123/u.test(error.message),
  );
});

test("createGitHubPullRequest rejects owner-prefixed head branches before fetch", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error("fetch should not be called");
  };

  await assert.rejects(
    () =>
      createGitHubPullRequest(
        { owner: "senad-d", repo: "branchme" },
        { headBranch: "other-owner:feature", baseBranch: "main", title: "Title", body: "", draft: false },
        "ghp_secret123",
        { fetchImpl },
      ),
    /owner-prefixed|cross-repository|:/i,
  );
  assert.equal(called, false);
});

test("createGitHubPullRequest validates direct input field types before fetch", async () => {
  const cases = [
    ["non-string title", { headBranch: "feature/current", baseBranch: "main", title: 42, body: "Body", draft: false }, /title must be a string/i],
    ["missing body", { headBranch: "feature/current", baseBranch: "main", title: "Title", draft: false }, /body must be a string/i],
    ["invalid body", { headBranch: "feature/current", baseBranch: "main", title: "Title", body: 42, draft: false }, /body must be a string/i],
    ["invalid draft", { headBranch: "feature/current", baseBranch: "main", title: "Title", body: "Body", draft: "false" }, /draft must be a boolean/i],
  ];

  for (const [name, input, messagePattern] of cases) {
    let called = false;
    const fetchImpl = async () => {
      called = true;
      throw new Error("fetch should not be called");
    };

    await assert.rejects(
      () => createGitHubPullRequest({ owner: "senad-d", repo: "branchme" }, input, "ghp_secret123", { fetchImpl }),
      (error) => error instanceof Error && messagePattern.test(error.message) && !/TypeError|secret123/u.test(error.message),
    );
    assert.equal(called, false, `${name} should fail before fetch`);
  }
});

test("createGitHubPullRequest validates repository owner and repo before fetch", async () => {
  const invalidRepositories = [
    [{ owner: "", repo: "branchme" }, /owner is required/i],
    [{ owner: "senad-d/extra", repo: "branchme" }, /owner must be a single path segment/i],
    [{ owner: "senad-d", repo: "branchme/extra" }, /repo must be a single path segment/i],
    [{ owner: "senad-d\\evil", repo: "branchme" }, /owner must be a single path segment/i],
    [{ owner: ".", repo: "branchme" }, /owner cannot be a dot segment/i],
    [{ owner: "senad-d", repo: ".." }, /repo cannot be a dot segment/i],
    [{ owner: "senad d", repo: "branchme" }, /owner cannot contain whitespace/i],
    [{ owner: "senad-d", repo: "branchme\nnext" }, /repo cannot contain control characters/i],
    [{ owner: "senad-d", repo: "branchme?query" }, /repo contains unsupported characters/i],
  ];

  for (const [repository, messagePattern] of invalidRepositories) {
    let called = false;
    const fetchImpl = async () => {
      called = true;
      throw new Error("fetch should not be called");
    };

    await assert.rejects(
      () =>
        createGitHubPullRequest(
          repository,
          { headBranch: "feature/current", baseBranch: "main", title: "Title", body: "", draft: false },
          "ghp_secret123",
          { fetchImpl },
        ),
      (error) => error instanceof Error && messagePattern.test(error.message) && !/secret123/u.test(error.message),
    );
    assert.equal(called, false, `${repository.owner}/${repository.repo} should fail before fetch`);
  }
});

test("createGitHubPullRequest refuses a title or body that carries a credential before any request", async () => {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    throw new Error("no request expected");
  };
  const activeToken = "ghp_secret123";
  const pull = { headBranch: "feature/current", baseBranch: "main", title: "Add BranchMe", body: "Body", draft: false };
  const leaks = [
    [{ ...pull, body: `Debug: ${activeToken}` }, /body appears to contain a credential/u],
    [{ ...pull, title: `Use ${activeToken}` }, /title appears to contain a credential/u],
    [{ ...pull, body: `AWS key AKIA${"ABCDEFGH12345678"}` }, /body appears to contain a credential/u],
    [{ ...pull, body: `github_pat_${"a1B2".repeat(10)}` }, /body appears to contain a credential/u],
  ];
  for (const [input, pattern] of leaks) {
    await assert.rejects(() => createGitHubPullRequest({ owner: "senad-d", repo: "branchme" }, input, activeToken, { fetchImpl }), pattern);
  }
  assert.deepEqual(requests, []);

  // Prose about tokens and placeholder values are not credentials.
  const accepted = async () => new Response(JSON.stringify({ number: 1, html_url: "https://github.com/senad-d/branchme/pull/1", state: "open" }), { status: 201 });
  for (const body of ["Rotate the token: see docs", "Set `GITHUB_TOKEN=<your token>` first", "Authorization: Bearer example-not-real-token-value-000000"]) {
    await createGitHubPullRequest({ owner: "senad-d", repo: "branchme" }, { ...pull, body }, activeToken, { fetchImpl: accepted });
  }
});

test("createGitHubPullRequest sends expected request and parses response", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return new Response(
      JSON.stringify({
        number: 42,
        html_url: "https://github.com/senad-d/branchme/pull/42",
        state: "open",
        draft: true,
        head: { ref: "feature/current" },
        base: { ref: "main" },
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  };

  const details = await createGitHubPullRequest(
    { owner: "senad-d", repo: "branchme" },
    {
      headBranch: "feature/current",
      baseBranch: "main",
      title: "Add BranchMe",
      body: "Body",
      draft: true,
    },
    "ghp_secret123",
    { fetchImpl },
  );

  assert.deepEqual(details, {
    repository: { owner: "senad-d", repo: "branchme" },
    number: 42,
    url: "https://github.com/senad-d/branchme/pull/42",
    state: "open",
    head: "feature/current",
    base: "main",
    draft: true,
  });
  assert.equal(requests[0].url, "https://api.github.com/repos/senad-d/branchme/pulls");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers.Accept, "application/vnd.github+json");
  assert.equal(requests[0].init.headers.Authorization, "Bearer ghp_secret123");
  assert.equal(requests[0].init.headers["X-GitHub-Api-Version"], "2022-11-28");
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    title: "Add BranchMe",
    head: "feature/current",
    base: "main",
    body: "Body",
    draft: true,
  });
});

test("createGitHubPullRequest rejects malformed pull request response numbers", async () => {
  const basePayload = {
    html_url: "https://github.com/senad-d/branchme/pull/42",
    state: "open",
    draft: false,
    head: { ref: "feature/current" },
    base: { ref: "main" },
  };
  const responseWithNumber = (numberJson) => `{"number":${numberJson},"html_url":"${basePayload.html_url}","state":"open","draft":false,"head":{"ref":"feature/current"},"base":{"ref":"main"}}`;
  const cases = [
    ["missing", JSON.stringify(basePayload)],
    ["string", JSON.stringify({ ...basePayload, number: "42" })],
    ["non-integer", JSON.stringify({ ...basePayload, number: 1.5 })],
    ["non-finite", responseWithNumber("1e999")],
    ["zero", JSON.stringify({ ...basePayload, number: 0 })],
    ["negative", JSON.stringify({ ...basePayload, number: -1 })],
    ["unsafe", responseWithNumber(String(Number.MAX_SAFE_INTEGER + 1))],
  ];

  for (const [name, body] of cases) {
    const fetchImpl = async () =>
      new Response(body, {
        status: 201,
        headers: { "content-type": "application/json" },
      });

    await assert.rejects(
      () =>
        createGitHubPullRequest(
          { owner: "senad-d", repo: "branchme" },
          { headBranch: "feature/current", baseBranch: "main", title: "Title", body: "Body", draft: false },
          "ghp_secret123",
          { fetchImpl },
        ),
      (error) => error instanceof Error && /pull request number.*finite positive safe integer/i.test(error.message),
      `${name} response number should be rejected`,
    );
  }
});

test("createGitHubPullRequest redacts API errors", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ message: "bad token ghp_secret123" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });

  await assert.rejects(
    () =>
      createGitHubPullRequest(
        { owner: "senad-d", repo: "branchme" },
        { headBranch: "feature/current", baseBranch: "main", title: "Title", body: "", draft: false },
        "ghp_secret123",
        { fetchImpl },
      ),
    (error) => error instanceof Error && /HTTP 401/.test(error.message) && !/secret123/.test(error.message),
  );
});

test("createGitHubPullRequest bounds oversized API error bodies", async () => {
  const fetchImpl = async () =>
    new Response(`bad token ghp_secret123\n${"x".repeat(80 * 1024)}`, {
      status: 500,
      headers: { "content-type": "text/plain" },
    });

  await assert.rejects(
    () =>
      createGitHubPullRequest(
        { owner: "senad-d", repo: "branchme" },
        { headBranch: "feature/current", baseBranch: "main", title: "Title", body: "", draft: false },
        "ghp_secret123",
        { fetchImpl },
      ),
    (error) =>
      error instanceof Error &&
      /HTTP 500/.test(error.message) &&
      /truncated/.test(error.message) &&
      !/secret123/.test(error.message) &&
      error.message.length < 5_000,
  );
});

test("createGitHubPullRequest fails oversized malformed JSON before parsing", async () => {
  const fetchImpl = async () =>
    new Response(`{"number":${"1".repeat(80 * 1024)}`, {
      status: 201,
      headers: { "content-type": "application/json" },
    });

  await assert.rejects(
    () =>
      createGitHubPullRequest(
        { owner: "senad-d", repo: "branchme" },
        { headBranch: "feature/current", baseBranch: "main", title: "Title", body: "", draft: false },
        "ghp_secret123",
        { fetchImpl },
      ),
    (error) => error instanceof Error && /byte limit/.test(error.message) && error.message.length < 200,
  );
});

test("createGitHubPullRequest rejects non-object JSON responses", async () => {
  const fetchImpl = async () =>
    new Response("[]", {
      status: 201,
      headers: { "content-type": "application/json" },
    });

  await assert.rejects(
    () =>
      createGitHubPullRequest(
        { owner: "senad-d", repo: "branchme" },
        { headBranch: "feature/current", baseBranch: "main", title: "Title", body: "", draft: false },
        "ghp_secret123",
        { fetchImpl },
      ),
    /response was not an object/i,
  );
});

test("createGitHubPullRequest respects aborts before response body parsing", async () => {
  const controller = new AbortController();
  controller.abort();
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        number: 42,
        html_url: "https://github.com/senad-d/branchme/pull/42",
        state: "open",
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );

  await assert.rejects(
    () =>
      createGitHubPullRequest(
        { owner: "senad-d", repo: "branchme" },
        { headBranch: "feature/current", baseBranch: "main", title: "Title", body: "", draft: false },
        "ghp_secret123",
        { fetchImpl, signal: controller.signal },
      ),
    /aborted/i,
  );
});
