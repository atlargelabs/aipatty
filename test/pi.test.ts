import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { startApi } from "../src/api.ts";
import { readConfig, type Config } from "../src/config.ts";
import { openHost, type AgentHost } from "../src/host.ts";
import { runInspector } from "../src/pi-run-inspect.ts";
import { openPiRuns, outcomeText, type RunOutcome, type RunRequest } from "../src/pi-run.ts";
import { readReport, readReview } from "../src/pi-trace.ts";
import { listProcesses, newOwned, remember, runProcesses, stopRun } from "../src/processes.ts";
import { messageText, piRunApiPath, piRunInspectionHeader, type PiRunInspection, type PiRunSnapshot } from "../src/protocol.ts";
import { endTool, jsonLine, startTool } from "./fixtures/pi-run-view.ts";
import { checkout, connect, fauxConfig, fixture, until } from "./helpers.ts";

const exec = promisify(execFile);
const repo = "atlargelabs/aipatty";
const head = "a".repeat(40);
const other = "b".repeat(40);
const prUrl = `https://github.com/${repo}/pull/12`;
const issueUrl = `https://github.com/${repo}/issues/11`;

/** A fixture directory with a repository to clone, the fake CLI and the fake `gh`. */
async function setup(t: TestContext, installRoot = false): Promise<Config> {
  const dir = await fixture(t);
  const origin = join(dir, "origin");
  await mkdir(origin);
  const git = (...args: string[]) => exec("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd: origin });
  await git("init", "--quiet", "--initial-branch=main");
  await writeFile(join(origin, "README.md"), "fixture\n");
  await git("add", "README.md");
  await git("commit", "--quiet", "-m", "initial");
  const config = installRoot
    ? readConfig(["--install-dir", join(dir, "installation root"), "--port", "0"], { AIPATTY_FAUX: "1" })
    : fauxConfig(dir);
  await mkdir(config.dataDir, { recursive: true });
  await mkdir(config.pi.agentDir, { recursive: true });
  const reviewExtension = join(dir, "release", reviewerEntry);
  await mkdir(dirname(reviewExtension), { recursive: true });
  await writeFile(reviewExtension, "");
  await reviewSetting(config, reviewExtension);
  return {
    ...config,
    pi: {
      ...config.pi, cli: join(checkout, "test/fixtures/fake-pi.mjs"), reviewExtension,
      repoUrl: origin, gh: join(checkout, "test/fixtures/fake-gh.mjs"), pollMs: 50, retryMs: 10,
    },
  };
}

const reviewerEntry = "node_modules/@earendil-works/pi-review/review.ts";
const reviewSetting = (config: Config, reviewExtension: unknown) =>
  writeFile(join(config.pi.agentDir, "settings.json"), JSON.stringify({ delegates: { maxParallel: 10, reviewExtension } }));
const stateDir = (config: Config) => join(config.dataDir, "pi-runs");
const checkpointFile = (config: Config, id: string) => join(stateDir(config), `${id}.json`);
const pendingRecords = async (config: Config) => (await readdir(stateDir(config))).filter(name => name.endsWith(".json")).sort();
const taskIndex = (config: Config, taskId: number) => join(config.dataDir, "pi-outcomes", `${taskId}.json`);

type Step = Record<string, unknown>;
const scenario = (config: Config, steps: Step[], extra: object = {}, branch?: number) =>
  writeFile(join(config.pi.agentDir, `fake-scenario${branch === undefined ? "" : `-${branch}`}.json`), JSON.stringify({ steps, ...extra }));
const flag = (config: Config, name: string) => join(config.pi.agentDir, name);
const github = (config: Config, known: object) => writeFile(join(config.dataDir, "fake-gh.json"), JSON.stringify(known));
/** What GitHub says a PR closes. */
const closing = (number: number, owner = "atlargelabs", name = "aipatty") => [{ number, repository: { name, owner: { login: owner } } }];
const openPr = { "pr 12": { state: "OPEN", headRefOid: head, baseRefName: "main", closingIssuesReferences: closing(11) }, "issue 11": { number: 11, state: "OPEN" } };

function usage(cost: number) {
  return { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } };
}
function assistant(text: string, cost = 0.5, stopReason = "stop", errorMessage?: string): Step {
  return { emit: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: usage(cost), stopReason, errorMessage } } };
}
const settled: Step = { emit: { type: "agent_settled", aborted: false } };
const report = (fields: object = {}) => `Done.\n<result>\n${JSON.stringify({ summary: "Added the thing.", issue: issueUrl, pr: prUrl, remaining: [], ...fields })}\n</result>`;

/** A delegate call and its result, as the delegates extension reports them. */
function delegate(callId: string, job: { id: string; profile: string; task: string; cost: number; sha?: string; summary?: string; success?: boolean; prUrl?: string; continue?: string; remote?: string }): Step[] {
  const args = { profile: job.profile, name: "job", task: job.task, ...(job.continue ? { continue: job.continue } : {}) };
  const result = {
    id: job.id, name: "job", profile: job.profile, model: "openai/gpt-6.2-sol", execution: "stopped", success: job.success ?? true,
    summary: job.summary ?? "", workspace: { kind: "clone", baseSha: job.sha, remoteUrl: job.remote ?? "git@github.com:atlargelabs/aipatty.git" }, verification: { status: "not-run", checks: [] },
    delivery: job.prUrl ? { status: "delivered", prUrl: job.prUrl } : { status: "not-requested" },
    usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: job.cost, turns: 3 },
  };
  return [
    { emit: { type: "tool_execution_start", toolCallId: callId, toolName: "delegate", args } },
    // A progress update repeats nothing that counts.
    { emit: { type: "tool_execution_update", toolCallId: callId, toolName: "delegate", args, partialResult: { details: { delegateDisplay: [] } } } },
    { emit: { type: "tool_execution_end", toolCallId: callId, toolName: "delegate", isError: false, result: { content: [], details: { delegateResult: result, delegateDisplay: [] }, usage: usage(job.cost) } } },
  ];
}
const review = (callId: string, id: string, fields: { sha?: string; summary?: string; success?: boolean; task?: string; remote?: string } = {}) => delegate(callId, {
  id, profile: "crmanager", task: fields.task ?? "/review pr 12\nLook at the tests.", cost: 0.25, sha: fields.sha ?? head,
  summary: fields.summary ?? "No findings.\n\nOverall verdict: correct", success: fields.success, remote: fields.remote,
});

const request = (fields: Partial<RunRequest> = {}): RunRequest => ({
  conversationId: 1, taskId: 101, task: "Add the thing.", pr: true, base: "main", model: "openai/gpt-6.2-sol",
  thinking: "high", timeoutMs: 60_000, ...fields,
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const launches = async (config: Config) => (await readFile(join(config.pi.agentDir, "fake-launches.jsonl"), "utf8"))
  .trim().split("\n").map(line => JSON.parse(line) as { argv: string[]; cwd: string; prompt: string; pid: number; env: Record<string, string> });
const spawned = async (config: Config) => (await readFile(join(config.pi.agentDir, "fake-pids.txt"), "utf8").catch(() => ""))
  .trim().split("\n").filter(Boolean).map(Number);

const explicitExtensions = (argv: string[]) => argv.filter((_, index) => ["-e", "--extension"].includes(argv[index - 1]));
const stagedDelegates = (cwd: string) => join(dirname(cwd), "managed-delegates/src/index.ts");

test("an install-root run forwards its Pi directory and loads only the pinned coding extensions in a disposable clone", async t => {
  const config = await setup(t, true);
  assert.equal(config.pi.agentDir, join(config.dataDir, "../pi"));
  await github(config, openPr);
  await scenario(config, [...review("c1", "job-review"), assistant(report()), settled]);
  const runs = await openPiRuns(config);
  const searchOverride = process.env.PI_WEB_SEARCH_CONFIG;
  process.env.PI_WEB_SEARCH_CONFIG = "checkout-web-search.json";
  t.after(() => {
    if (searchOverride === undefined) delete process.env.PI_WEB_SEARCH_CONFIG;
    else process.env.PI_WEB_SEARCH_CONFIG = searchOverride;
  });
  const outcome = await runs.run(request({ task: "Add the thing.\nSecond line.", model: "openai/gpt-6.2-astra", thinking: "low" }));
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));

  const [launch, ...more] = await launches(config);
  assert.equal(more.length, 0);
  const { argv } = launch;
  assert.deepEqual(argv.slice(0, 8), ["--mode", "json", "--no-session", "--model", "openai/gpt-6.2-astra", "--thinking", "low", "--no-approve"]);
  assert.deepEqual(explicitExtensions(argv), [stagedDelegates(launch.cwd), config.pi.webFetchExtension, config.pi.webSearchExtension]);
  assert.ok(!argv.includes("--provider"));
  for (const flag of ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-mcp"]) {
    assert.ok(argv.includes(flag), flag);
  }
  assert.ok(!argv.some(arg => ["--approve", "-a", "--skill", "--session", "--continue"].includes(arg)));
  assert.equal(launch.env.PI_CODING_AGENT_DIR, config.pi.agentDir);
  assert.equal(launch.env.PI_WEB_SEARCH_CONFIG, undefined);
  assert.equal(launch.env.PATTY_CLAUDE_CODE_MODEL, undefined);
  assert.equal(launch.env.PATTY_RUN_ID, outcome.runId);
  assert.deepEqual(Object.keys(launch.env).filter(name => name.startsWith("AIPATTY_")), []);

  // The clone was the working directory, the prompt carries the task, and the rules name the workflow.
  assert.equal(launch.cwd.endsWith(join("runs", outcome.runId, "repo")), true, launch.cwd);
  assert.match(launch.prompt, /Add the thing\.\nSecond line\./);
  assert.match(launch.prompt, /checked out here at `main` \([0-9a-f]{40}\)/);
  const rules = await readFile(argv[argv.indexOf("--append-system-prompt") + 1], "utf8");
  for (const rule of [/only Steve merges/, /npm run check/, /npm test/, /`Closes #N`, as plain text/, /\/review pr <number>/, /crmanager/, /<result>/, /do not look for or report the cost/]) assert.match(rules, rule);
  assert.deepEqual(await readdir(config.runsDir), []);
  assert.ok(existsSync(join(outcome.logDir, "events.jsonl")));
  assert.deepEqual(JSON.parse(await readFile(join(outcome.logDir, "result.json"), "utf8")), { outcome, reconciled: true, taskId: 101, conversationId: 1 });
  assert.deepEqual(await pendingRecords(config), []);
  assert.ok(!existsSync(join(config.dataDir, "pi-run.json")));
  await rm(taskIndex(config, 101));
  const replay = await (await openPiRuns(config)).snapshot(outcome.runId);
  assert.equal(replay?.status, "completed");
  assert.equal(typeof replay?.durationMs, "number");
  assert.equal(replay?.result?.pr?.headSha, head);
  assert.equal(replay?.result?.review?.sha, head);
});

test("only an explicit Claude Code request adds the Claude provider and constrains model selection", async t => {
  const config = await setup(t);
  await scenario(config, [assistant(report({ issue: null, pr: null })), settled]);
  const outcome = await (await openPiRuns(config)).run(request({ pr: false, model: "claude-code/fixture-sonnet" }));
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  const [launch] = await launches(config);
  assert.deepEqual(explicitExtensions(launch.argv), [stagedDelegates(launch.cwd), config.pi.webFetchExtension, config.pi.webSearchExtension,
    config.pi.claudeCodeExtension]);
  assert.equal(launch.argv[launch.argv.indexOf("--provider") + 1], "claude-code");
  assert.equal(launch.argv[launch.argv.indexOf("--model") + 1], "fixture-sonnet");
  assert.equal(launch.env.PATTY_CLAUDE_CODE_MODEL, "fixture-sonnet");
});

test("the result is confirmed with gh, and delegate spend is charged once", async t => {
  const config = await setup(t);
  await github(config, openPr);
  await scenario(config, [
    assistant("Working.", 0.5, "toolUse"),
    ...delegate("c1", { id: "job-pr", profile: "prmanager", task: "Implement it.", cost: 2, prUrl }),
    // The same job continued after a review: a new call, reporting the spend of that call.
    ...delegate("c2", { id: "job-pr", profile: "prmanager", task: "Fix the finding.", cost: 1, prUrl, continue: "job-pr" }),
    ...review("c3", "job-review"),
    // Model work a tool of Pi's own did, such as a codemode classifier call.
    { emit: { type: "tool_execution_start", toolCallId: "c4", toolName: "codemode", args: {} } },
    { emit: { type: "tool_execution_end", toolCallId: "c4", toolName: "codemode", isError: false, result: { content: [], usage: usage(0.125) } } },
    { emit: { type: "message_update", usage: usage(99), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } } },
    assistant(report({ remaining: ["[P2] A lesser finding."] }), 0.25),
    { emit: { type: "agent_end", messages: [{ role: "assistant", usage: usage(99) }], willRetry: false } },
    settled,
  ]);
  const outcome = await (await openPiRuns(config)).run(request());
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  assert.deepEqual(outcome.pr, { url: prUrl, number: 12, headSha: head, state: "OPEN", confirmed: true });
  assert.deepEqual(outcome.issue, { url: issueUrl, confirmed: true });
  assert.deepEqual(outcome.review, { status: "clean", verdict: "correct", sha: head, important: 0, lesser: 0 });
  assert.equal(outcome.summary, "Added the thing.");
  assert.deepEqual(outcome.remaining, ["[P2] A lesser finding."]);
  assert.deepEqual(outcome.problems, []);
  // Pi's two messages, both calls of the prmanager, the review and the tool: not the streaming update, the
  // tool result's own copy of a delegate's usage, or agent_end's copy of the messages.
  assert.equal(outcome.usage.cost.total, 0.5 + 0.25 + 2 + 1 + 0.25 + 0.125);
  assert.equal(outcome.usageComplete, true);

  // A delegate call that ended without a result spent something nobody reported.
  await scenario(config, [
    { emit: { type: "tool_execution_start", toolCallId: "c1", toolName: "delegate", args: { profile: "worker", name: "job", task: "x" } } },
    { emit: { type: "tool_execution_end", toolCallId: "c1", toolName: "delegate", isError: true, result: { content: [{ type: "text", text: "launch failed" }] } } },
    ...review("c2", "job-review-2"), assistant(report()), settled,
  ]);
  const unaccounted = await (await openPiRuns(config)).run(request({ taskId: 102 }));
  assert.equal(unaccounted.usageComplete, false);
  assert.match(unaccounted.problems.join("\n"), /1 delegate call\(s\) ended without a result/);
  assert.match(await readFile(join(config.dataDir, "fake-gh-calls.txt"), "utf8"), /^pr view 12 --repo atlargelabs\/aipatty --json \S*closingIssuesReferences/);
});

test("a run is completed and reviewed only when the last finished review covers the PR at its head, clean", async t => {
  const config = await setup(t);
  await github(config, openPr);
  const runs = await openPiRuns(config);
  const run = async (steps: Step[]) => {
    await scenario(config, [...steps, assistant(report()), settled]);
    return runs.run(request());
  };
  /** A run whose PR exists but is not reviewed clean is not completed. */
  const unreviewed = async (steps: Step[], status: string) => {
    const outcome = await run(steps);
    assert.equal(outcome.review.status, status, JSON.stringify(outcome.review));
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.pr?.confirmed, true);
    assert.match(outcome.problems.join("\n"), /The PR is not reviewed clean\./);
    return outcome;
  };
  await unreviewed([], "missing");

  const p1 = await unreviewed(review("c1", "r1", { summary: "[P1] src/a.ts:3 breaks the build.\nOverall verdict: needs attention" }), "findings");
  assert.deepEqual(p1.review, { status: "findings", verdict: "needs attention", sha: head, important: 1, lesser: 0 });
  // A verdict of "correct" beside a P0 is still a finding, and so is a review that states no verdict.
  await unreviewed(review("c1", "r2", { summary: "[P0] src/a.ts:3 loses data.\nVerdict: correct" }), "findings");
  await unreviewed(review("c1", "r3", { summary: "Looks fine to me." }), "findings");
  await unreviewed(review("c1", "r3b", { summary: "I could not determine whether the change is correct." }), "findings");

  const stale = await unreviewed(review("c1", "r4", { sha: other }), "stale");
  assert.deepEqual(stale.review, { status: "stale", verdict: "correct", sha: other, important: 0, lesser: 0 });
  // The right commit under another request is not a review of the PR's diff: one commit of it, another PR, a branch.
  await unreviewed(review("c1", "r4b", { task: `/review commit ${head}` }), "stale");
  await unreviewed(review("c1", "r4c", { task: "/review pr 13" }), "stale");
  await unreviewed(review("c1", "r4d", { task: "/review pr https://github.com/someone/else/pull/12" }), "stale");
  // PR 12 of a fork, in a clone whose origin is the fork.
  await unreviewed(review("c1", "r4e", { remote: "git@github.com:someone/aipatty.git" }), "stale");
  await unreviewed(review("c1", "r4f", { summary: 'I cannot give this patch the verdict "correct".' }), "findings");
  // A PR review, then a branch review after it: the last finished review decides.
  await unreviewed([...review("c1", "r5"), ...review("c2", "r6", { task: "/review branch main" })], "stale");
  // A review of uncommitted changes names no reviewed commit.
  await unreviewed(review("c1", "r7", { task: "/review uncommitted" }), "stale");
  // Only a failed review: nothing finished.
  await unreviewed(review("c1", "r10", { success: false, summary: "verdict: correct" }), "missing");

  // A clean review followed by one that failed to finish still counts the clean one, and the PR may be named by URL.
  const clean = await run([...review("c1", "r8", { task: `/review pr ${prUrl}`, remote: "https://github.com/atlargelabs/aipatty" }), ...review("c2", "r9", { success: false, summary: "" })]);
  assert.equal(clean.review.status, "clean");
  assert.equal(clean.status, "completed", JSON.stringify(clean.problems));

  const text = outcomeText(stale);
  assert.match(text, /^Pi run \S+: failed/);
  assert.match(text, /Review: NOT REVIEWED: the last review was not a `\/review pr` of this PR, in this repository, at its head commit and current base/);

  // A PR retargeted after its review has another diff under the same head; one retargeted before it does not.
  const retargeted = (created_at: string) => github(config, { ...openPr, "events 12": [{ event: "labeled", created_at }, { event: "base_ref_changed", created_at }] });
  await retargeted(new Date(Date.now() + 3_600_000).toISOString());
  await unreviewed(review("c1", "r11"), "stale");
  await retargeted("2020-01-01T00:00:00Z");
  assert.equal((await run(review("c1", "r12"))).status, "completed");
  // The review's start is what counts: a base changed while a long review was running is not what it reviewed.
  const startedAt = Date.now();
  await github(config, { ...openPr, "events 12": [{ event: "base_ref_changed", created_at: new Date(startedAt + 2_000).toISOString() }] });
  const [started, , ended] = review("c1", "r13");
  await unreviewed([started, { sleep: 3_000 }, ended], "stale");
  // A change on a later page of a long history is found.
  await github(config, { ...openPr, "events 12": [...Array.from({ length: 150 }, () => ({ event: "labeled", created_at: "2020-01-01T00:00:00Z" })), { event: "base_ref_changed", created_at: new Date(Date.now() + 3_600_000).toISOString() }] });
  await unreviewed(review("c1", "r14"), "stale");
  await github(config, openPr);

  // Reviews of one parallel call finished in no known order: a clean one does not outweigh a blocking one.
  const both = (results: Step[][]) => {
    const jobs = results.map(steps => (steps[2].emit as { result: { details: { delegateResult: object } } }).result.details.delegateResult);
    const tasks = results.map(steps => (steps[0].emit as { args: object }).args);
    return [
      { emit: { type: "tool_execution_start", toolCallId: "p1", toolName: "delegate_parallel", args: { tasks } } },
      { emit: { type: "tool_execution_end", toolCallId: "p1", toolName: "delegate_parallel", isError: false, result: { content: [], details: { delegateResult: jobs } } } },
    ];
  };
  const blocking = await unreviewed(both([review("x", "r15", { summary: "[P1] broken\nVerdict: needs attention" }), review("x", "r16")]), "findings");
  assert.equal(blocking.review.important, 1);
  assert.equal((await run(both([review("x", "r17"), review("x", "r18")]))).status, "completed");
  assert.match(text, new RegExp(`PR: ${prUrl} \\(open, head ${head}\\)`));
});

test("a successful exit or a URL in the model's output is not proof of delivery", async t => {
  const config = await setup(t);
  const runs = await openPiRuns(config);
  // GitHub has no such PR.
  await github(config, {});
  await scenario(config, [...review("c1", "r1"), assistant(report()), settled]);
  const none = await runs.run(request());
  assert.equal(none.status, "failed");
  assert.deepEqual(none.pr, { url: prUrl, number: 12, confirmed: false });
  assert.equal(none.review.status, "unverified");
  assert.match(none.problems.join("\n"), /The PR could not be confirmed with gh/);
  assert.match(outcomeText(none), /NOT CONFIRMED with GitHub/);

  // A PR of another repository, and no PR at all.
  await scenario(config, [assistant(report({ pr: "https://github.com/someone/else/pull/12" })), settled]);
  const foreign = await runs.run(request());
  assert.equal(foreign.status, "failed");
  assert.equal(foreign.pr, undefined);
  assert.match(foreign.problems.join("\n"), /not a PR of atlargelabs\/aipatty/);
  await scenario(config, [assistant("I opened a PR, trust me."), settled]);
  const claimed = await runs.run(request());
  assert.equal(claimed.status, "failed");
  assert.match(claimed.problems.join("\n"), /No PR was found, though one was requested/);

  // A merged or closed PR, one against another base, and one GitHub does not list as closing its issue, are reported.
  await github(config, { "pr 12": { state: "MERGED", headRefOid: head, baseRefName: "release", closingIssuesReferences: [] }, "issue 11": { number: 11 } });
  await scenario(config, [...review("c1", "r2"), assistant(report()), settled]);
  const merged = await runs.run(request());
  assert.equal(merged.status, "failed");
  assert.match(merged.problems.join("\n"), /The PR is merged, not open\.[^]*The PR targets release, not main\.[^]*GitHub does not list issue #11 as one the PR closes/);
  // Only GitHub's own reading of the body counts: not text in it that merely looks like a link, another
  // repository's issue 11, or issue 110.
  for (const [id, references] of [["r2b", closing(11, "someone", "elsewhere")], ["r2c", closing(110)], ["r2d", undefined]] as const) {
    await github(config, { "pr 12": { ...openPr["pr 12"], body: "<!-- Closes #11 -->", closingIssuesReferences: references }, "issue 11": { number: 11 } });
    await scenario(config, [...review("c1", id), assistant(report()), settled]);
    const unlinked = await runs.run(request());
    assert.equal(unlinked.status, "failed", id);
    assert.match(unlinked.problems.join("\n"), /GitHub does not list issue #11 as one the PR closes/);
  }
  // It was asked again before giving up, since GitHub works the links out a moment after the PR is written.
  assert.equal((await readFile(join(config.dataDir, "fake-gh-calls.txt"), "utf8")).trim().split("\n").slice(-5).filter(call => call.startsWith("pr view 12")).length, 3);

  // The link arrives on the second answer: accepted. But the answer that has it stands as a whole: if the head
  // moved meanwhile, the review of the earlier head does not cover it.
  const late = (pr: object) => [{ ...openPr["pr 12"], closingIssuesReferences: [] }, { ...openPr["pr 12"], ...pr }];
  await rm(join(config.dataDir, "fake-gh-calls.txt"));
  await github(config, { "pr 12": late({}), "issue 11": { number: 11 } });
  await scenario(config, [...review("c1", "r2e"), assistant(report()), settled]);
  assert.equal((await runs.run(request())).status, "completed");
  await rm(join(config.dataDir, "fake-gh-calls.txt"));
  await github(config, { "pr 12": late({ headRefOid: other }), "issue 11": { number: 11 } });
  await scenario(config, [...review("c1", "r2f"), assistant(report()), settled]);
  const moved = await runs.run(request());
  assert.equal(moved.status, "failed");
  assert.equal(moved.pr?.headSha, other);
  assert.equal(moved.review.status, "stale");

  // A reviewed PR with no issue is not the workflow either.
  await github(config, openPr);
  await scenario(config, [...review("c1", "r3"), assistant(report({ issue: null })), settled]);
  const noIssue = await runs.run(request());
  assert.equal(noIssue.status, "failed");
  assert.match(noIssue.problems.join("\n"), /No issue was reported for this change/);

  // Without a PR requested, nothing is asked of GitHub and nothing is expected.
  await scenario(config, [assistant(report({ pr: null, issue: null })), settled]);
  const reportOnly = await runs.run(request({ pr: false }));
  assert.equal(reportOnly.status, "completed");
  assert.equal(reportOnly.review.status, "none");
  assert.match((await launches(config)).at(-1)!.prompt, /a report only; publish nothing/);
});

test("missing sign-in or model, a provider error, and malformed output are failures with their cause", async t => {
  const config = await setup(t);
  await github(config, openPr);
  const runs = await openPiRuns(config);

  // No credential: the CLI prints to stderr and exits 1 after the session header.
  await scenario(config, [{ stderr: "Error: No API key found for openai. Run pi auth login openai.\n" }, { exit: 1 }]);
  const auth = await runs.run(request());
  assert.equal(auth.status, "failed");
  assert.match(auth.problems.join("\n"), /Pi exited with code 1\.[^]*No API key found for openai/);
  assert.equal(auth.usage.cost.total, 0);

  // An unknown model: an error before any event.
  await scenario(config, [{ stderr: "Error: Model not found: nope\n" }, { exit: 1 }], { noHeader: true });
  const model = await runs.run(request({ model: "openai/nope" }));
  assert.equal(model.status, "failed");
  assert.match(model.problems.join("\n"), /Pi produced no event stream\.[^]*Model not found: nope/);

  // The provider failed mid-run: the process exits 0, and only the last message says so.
  await scenario(config, [assistant("", 0.1, "error", "500 upstream exploded"), settled]);
  const provider = await runs.run(request());
  assert.equal(provider.status, "failed");
  assert.match(provider.problems.join("\n"), /Pi's last message ended with "error": 500 upstream exploded/);
  assert.equal(provider.usage.cost.total, 0.1);

  // Output that is not the JSON event stream is not trusted, even with a clean exit and a plausible report.
  await scenario(config, [...review("c1", "r1"), { raw: "not json\n" }, { raw: "[1,2]\n" }, assistant(report()), settled]);
  const malformed = await runs.run(request());
  assert.equal(malformed.status, "failed");
  assert.match(malformed.problems.join("\n"), /2 line\(s\) that were not JSON events/);

  // Exit without `agent_settled`, and a report that is not the asked-for block.
  await scenario(config, [...review("c1", "r1"), assistant(report())]);
  assert.match((await runs.run(request())).problems.join("\n"), /Pi exited before it reported the run as settled/);
  await scenario(config, [...review("c1", "r1"), assistant(`All done: ${prUrl}`), settled]);
  const raw = await runs.run(request());
  assert.equal(raw.status, "failed");
  assert.equal(raw.summary, `All done: ${prUrl}`);

  // The repository cannot be cloned at the requested base.
  await scenario(config, [assistant(report()), settled]);
  const clone = await runs.run(request({ base: "no-such-branch" }));
  assert.equal(clone.status, "failed");
  assert.match(clone.problems.join("\n"), /Could not clone atlargelabs\/aipatty at no-such-branch: no such branch, tag or commit/);
  // A file of the tree is not a base, though `git checkout` would take it.
  const file = await runs.run(request({ base: "README.md" }));
  assert.match(file.problems.join("\n"), /Could not clone atlargelabs\/aipatty at README\.md: no such branch, tag or commit/);
  assert.deepEqual(await readdir(config.runsDir), []);
});

test("PR runs refuse missing or mismatched reviewer settings before cloning, without using the old shared copy", async t => {
  const config = await setup(t);
  const settings = join(config.pi.agentDir, "settings.json");
  const legacy = join(config.pi.agentDir, "git/github.com/earendil-works/pi-review/review.ts");
  await mkdir(dirname(legacy), { recursive: true });
  await writeFile(legacy, "");
  // Any attempted clone would produce a different error. No Pi launch or GitHub call should follow.
  const runs = await openPiRuns({ ...config, pi: { ...config.pi, git: join(config.dataDir, "not-git") } });
  const refused = async (reason: RegExp, guidance = "delegates.reviewExtension") => {
    const outcome = await runs.run(request());
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.problems.length, 1);
    assert.match(outcome.problems[0]!, reason);
    assert.ok(outcome.problems[0]!.includes(guidance));
    assert.ok(outcome.problems[0]!.includes(config.pi.reviewExtension));
  };

  await rm(settings);
  await refused(/setting is missing/);
  await reviewSetting(config, undefined);
  await refused(/setting is missing/);
  await writeFile(settings, "not JSON");
  await refused(/review settings could not be read/);
  await reviewSetting(config, "./review.ts");
  await refused(/not a normalized absolute file path/);
  await reviewSetting(config, legacy);
  await refused(/does not match the running release/);
  await reviewSetting(config, join(checkout, "package.json"));
  await refused(/does not match the running release/);
  await reviewSetting(config, `${config.pi.reviewExtension}.gone`);
  await refused(/cannot be resolved/);
  const loop = join(config.dataDir, "review-link-loop");
  await symlink(loop, loop);
  await reviewSetting(config, loop);
  const linkFailure = await runs.run(request());
  assert.equal(linkFailure.status, "failed");
  assert.match(linkFailure.problems.join("\n"), /ELOOP.*review-link-loop/);
  await reviewSetting(config, config.pi.reviewExtension);
  await rm(config.pi.reviewExtension);
  await refused(/pinned review extension is missing/, "npm ci --ignore-scripts");
  await mkdir(config.pi.reviewExtension);
  await refused(/pinned review extension is missing or not a file/, "npm ci --ignore-scripts");
  assert.ok(!existsSync(join(config.pi.agentDir, "fake-launches.jsonl")));
  assert.deepEqual(await readdir(config.runsDir), []);

  // Investigation still works without a pinned reviewer and does not need the reviewer setting.
  await rm(settings);
  await scenario(config, [assistant(report({ pr: null, issue: null })), settled]);
  assert.equal((await (await openPiRuns(config)).run(request({ pr: false }))).status, "completed");
});

test("deploy/current selects the running release's reviewer on deploy and rollback without editing settings", async t => {
  const config = await setup(t, true);
  // Node does not strip TypeScript in the usual test fixture directory under node_modules.
  const deploy = await mkdtemp(join(tmpdir(), "aipatty deploy-"));
  t.after(() => rm(deploy, { recursive: true, force: true }));
  const current = join(deploy, "current");
  const old = join(deploy, "old");
  const next = join(deploy, "new");
  for (const release of [old, next]) {
    await mkdir(join(release, "src"), { recursive: true });
    await copyFile(join(checkout, "src/config.ts"), join(release, "src/config.ts"));
    const review = join(release, reviewerEntry);
    await mkdir(dirname(review), { recursive: true });
    await writeFile(review, "");
  }
  const select = async (release: string) => {
    await rm(current, { force: true });
    await symlink(release, current);
  };
  // Use a fresh Node process as on restart, so import.meta.url comes from the actual release, not the symlink.
  const startedThroughCurrent = async () => {
    const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", `
      import { readConfig } from './current/src/config.ts';
      console.log(readConfig([], {}).pi.reviewExtension);
    `], { cwd: deploy });
    return stdout.trim();
  };
  await github(config, openPr);
  await scenario(config, [...review("c1", "r1"), assistant(report()), settled]);
  await reviewSetting(config, join(current, reviewerEntry));
  const settings = join(config.pi.agentDir, "settings.json");
  const original = await readFile(settings, "utf8");
  const start = (reviewExtension: string) => openPiRuns({ ...config, pi: { ...config.pi, reviewExtension } });

  await select(old);
  const oldReviewer = await startedThroughCurrent();
  assert.equal(oldReviewer, await realpath(join(old, reviewerEntry)));
  assert.equal((await (await start(oldReviewer)).run(request())).status, "completed");
  await select(next);
  const nextReviewer = await startedThroughCurrent();
  assert.equal(nextReviewer, await realpath(join(next, reviewerEntry)));
  assert.equal((await (await start(nextReviewer)).run(request())).status, "completed");
  // A process still bound to the old release must not accept a repointed alias.
  const stale = await (await start(oldReviewer)).run(request());
  assert.equal(stale.status, "failed");
  assert.match(stale.problems.join("\n"), /does not match the running release/);
  await select(old);
  assert.equal(await startedThroughCurrent(), oldReviewer);
  assert.equal((await (await start(oldReviewer)).run(request())).status, "completed");
  assert.equal(await readFile(settings, "utf8"), original);
});

test("a branch reserves its Pi slot synchronously during startup, rejects same-branch calls, and reuses it after cleanup", async t => {
  const config = await setup(t);
  await scenario(config, [{ hang: true }]);
  const runs = await openPiRuns(config);
  t.after(() => runs.close());
  let id = "";
  const first = runs.run(request({ conversationId: 3, pr: false, clone: false, base: undefined }), undefined, runId => { id = runId; });
  // No await between the calls, as when the tool calls arrive in one model batch.
  await assert.rejects(runs.run(request({ conversationId: 3, taskId: 102 })),
    new RegExp(`Pi run ${id} is still active on branch 3`));
  assert.equal(runs.hasActive(), true);
  await until(() => existsSync(flag(config, "fake-launches.jsonl")));
  assert.equal(await runs.settled(102, 3), undefined, "settling the refused call does not stop the admitted one");
  assert.equal(await runs.settled(101, 4), undefined, "a different branch cannot settle the admitted call");
  assert.equal(runs.hasActive(), true);
  assert.equal((await runs.settled(101, 3))?.status, "aborted");
  const aborted = await first;
  assert.equal(aborted.status, "aborted");
  assert.deepEqual(await readdir(config.runsDir), []);
  assert.ok(existsSync(join(aborted.logDir, "events.jsonl")));
  assert.equal(runs.hasActive(), false);
  assert.deepEqual(await pendingRecords(config), []);
  await scenario(config, [assistant(report({ pr: null, issue: null })), settled]);
  assert.equal((await runs.run(request({ conversationId: 3, taskId: 103, pr: false }))).status, "completed");
});

test("pinned Pi writes live nested, verification, continuation and review logs directly to the run archive", { timeout: 60_000 }, async t => {
  const config = await setup(t);
  const { cli, reviewExtension } = readConfig([], {}).pi;
  // Keep the coordinator's Unix socket path below the macOS limit.
  const home = await mkdtemp("/tmp/aipatty-pi-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const launcher = join(home, "pi.mjs");
  const faux = join(checkout, "test/fixtures/pi-delegate-logs-smoke.ts");
  // The actual CLI and delegate protocol run in both parent and child. The wrapper adds the offline provider
  // to the isolated review child only; normal children load it as a trusted test extension.
  await writeFile(launcher, `
    if (process.argv.at(-1) === "/delegates-review") process.argv.splice(-2, 0, "-e", ${JSON.stringify(faux)});
    await import(${JSON.stringify(cli)});`);
  Object.assign(config.pi, { cli: launcher, webFetchExtension: faux, reviewExtension });
  const finish = join(home, "finish-check");
  const settings = JSON.stringify({ delegates: {
    reviewExtension,
    profiles: {
      prmanager: { model: "fixture/coding", delivery: "candidate" },
      thinker: { model: "fixture/coding" }, crmanager: { model: "fixture/coding" },
    },
    extensions: [{ path: faux, readOnly: true, tools: [] }],
    environment: {
      setup: [{ name: "fixture", command: "printf 'setup fixture\\n'" }],
      checks: [{ name: "fixture", command: `printf 'verification fixture\\n'; head -c 131072 /dev/zero; while [ ! -e '${finish}' ]; do sleep 0.05; done` }],
    },
  } });
  await writeFile(join(config.pi.agentDir, "settings.json"), settings);
  const script = `
    import { openPiRuns } from ${JSON.stringify(join(checkout, "src/pi-run.ts"))};
    const runs = await openPiRuns(${JSON.stringify(config)});
    const outcome = await runs.run(${JSON.stringify(request({ pr: false, model: "fixture/coding", thinking: "off", timeoutMs: 40_000 }))});
    console.log(JSON.stringify(outcome));`;
  const running = exec(process.execPath, ["--input-type=module", "-e", script], {
    env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: home, PI_OFFLINE: "1", NODE_DISABLE_COMPILE_CACHE: "1" },
    timeout: 50_000,
  });
  const logs = join(config.dataDir, "logs/runs"), jobs = join(config.pi.agentDir, "delegates/jobs");
  let ended: string | undefined;
  void running.then(({ stdout, stderr }) => { ended = `${stdout}\n${stderr}`; }, error => { ended = String(error); });
  const list = (dir: string) => readdir(dir).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const observe = async () => {
    if (ended !== undefined) throw new Error(`The run ended before live logs were observed: ${ended}`);
    const [runId] = await list(logs);
    if (!runId) return;
    const archive = join(logs, runId, "delegates");
    for (const id of await list(archive)) {
      const jobLogs = join(archive, id);
      const verify = (await readdir(jobLogs)).find(name => name.startsWith("verify-"));
      if (verify && (await stat(join(jobLogs, verify))).size >= 131072) return { id, archive, jobLogs, verify };
    }
  };
  let live: Awaited<ReturnType<typeof observe>>;
  try {
    live = await until(observe, Boolean, 25_000);
    assert.ok(live);
    const { id, archive, jobLogs, verify } = live;
    assert.equal(await readFile(join(jobLogs, "setup-0.log"), "utf8"), "setup fixture\n");
    assert.ok((await readFile(join(jobLogs, verify))).subarray(0, 20).toString().startsWith("verification fixture"));
    assert.equal((await stat(jobLogs)).mode & 0o777, 0o700);
    assert.equal((await stat(join(jobLogs, verify))).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(join(jobs, id))).sort(), ["job.json", "lease.json", "workspace", "workspace-owner.json"]);
    assert.ok(!existsSync(join(jobLogs, "job.json")), "the archive is not the JobStore");
    const research = (await readdir(archive)).filter(dir => dir !== id);
    assert.equal(research.length, 2);
    for (const child of research) {
      assert.ok((await readdir(join(archive, child))).some(name => name.startsWith("child-")));
      assert.deepEqual(await readdir(join(jobs, child)), ["job.json"]);
    }
  } finally {
    await writeFile(finish, "go");
    await running.catch(() => {});
  }
  const { id, archive, jobLogs, verify } = live;
  const { stdout } = await running;
  const outcome = JSON.parse(stdout) as RunOutcome;
  assert.equal(outcome.status, "completed", JSON.stringify(outcome));
  assert.equal(outcome.usageComplete, true, JSON.stringify(outcome));
  assert.ok(outcome.usage.totalTokens > 0, "the real CLI trace contributes usage");
  assert.equal(await readFile(join(config.pi.agentDir, "settings.json"), "utf8"), settings);
  assert.deepEqual(await readdir(config.runsDir), []);
  assert.deepEqual(await pendingRecords(config), []);
  const files = await readdir(jobLogs);
  assert.equal(files.filter(name => name.startsWith("child-")).length, 2, "the continuation keeps the job's attempt logs");
  assert.ok(files.includes(verify));
  const manifests = await Promise.all((await readdir(archive)).map(async jobId => {
    const saved = JSON.parse(await readFile(join(archive, jobId, "job.json"), "utf8"));
    assert.equal(saved.id, jobId);
    assert.equal(saved.logDir, await realpath(join(archive, jobId)));
    assert.ok(existsSync(join(jobs, jobId, "discarded")));
    assert.ok(!existsSync(join(jobs, jobId, "lease.json")) && !existsSync(join(jobs, jobId, "workspace")));
    return saved;
  }));
  assert.equal(manifests.find(job => job.id === id)?.summary, "Continued candidate.");
  assert.equal(manifests.filter(job => job.parentId === id && job.summary === "Research result.").length, 2);
  const reviewJob = manifests.find(job => job.profileName === "crmanager");
  assert.equal(reviewJob?.summary, "Overall verdict: correct");
  const inspect = runInspector(config.dataDir, repo, () => undefined);
  const { inspection } = await inspect(outcome.runId, "inspect", new URLSearchParams());
  const recorded = inspection?.page?.events ?? [];
  assert.ok(recorded.some(event => event.kind === "end" && event.name === "delegate" && event.jobs?.includes(reviewJob.id)),
    "the inspector links the reviewer from the real JSON tool result");
  assert.ok(recorded.some(event => event.kind === "text" && event.output.text.includes("Offline delegates finished.")));
});

test("abort and timeout stop Pi and its delegates' processes, keep the logs, and delete the workspace and delegate clones", { timeout: 60_000 }, async t => {
  const config = await setup(t);
  const steps: Step[] = [
    assistant("Working.", 0.5, "toolUse"),
    ...delegate("c1", { id: "job-done", profile: "worker", task: "Do part.", cost: 1 }),
    // A job the run reported is the run's even with its manifest damaged.
    { job: { id: "job-done", damaged: true, log: "reported delegate log" } },
    { emit: { type: "tool_execution_start", toolCallId: "c2", toolName: "delegate", args: { profile: "prmanager", name: "job", task: "Publish." } } },
    // What the cut-off call left: a running job and the job it started, each with its own spend so far, and a
    // finished job whose spend already includes its child's.
    { job: { id: "job-running", cost: 0.75 } },
    { job: { id: "job-nested", parentId: "job-running", cost: 0.25, session: "another-session", source: join(config.pi.agentDir, "delegates/jobs/job-running/workspace") } },
    { job: { id: "job-finished", cost: 0.5, finishedAt: "2026-01-01T00:00:00Z" } }, { job: { id: "job-finished-child", parentId: "job-finished", cost: 0.125 } },
    { job: { id: "job-unrelated", session: "someone-else", source: "/elsewhere", cost: 64 } },
    { spawn: true }, { spawn: true }, { hang: true },
  ];
  const runs = await openPiRuns(config);
  const jobs = join(config.pi.agentDir, "delegates/jobs");
  const check = async (outcome: RunOutcome, status: string) => {
    assert.equal(outcome.status, status);
    const [pi] = (await launches(config)).slice(-1);
    const children = (await spawned(config)).slice(-2);
    assert.equal(children.length, 2);
    await until(() => ![pi.pid, ...children].some(alive));
    assert.deepEqual(await readdir(config.runsDir), []);
    // The run's jobs, found by its session and by where they were cloned from, lose their clones and keep their logs.
    for (const id of ["job-running", "job-nested"]) {
      assert.ok(!existsSync(join(jobs, id, "workspace")), id);
      assert.ok(existsSync(join(jobs, id, "job.json")) && existsSync(join(jobs, id, "discarded")) && !existsSync(join(jobs, id, "lease.json")), id);
      assert.equal(await readFile(join(outcome.logDir, "delegates", id, "child-1.log"), "utf8"), "delegate log");
      assert.ok(!existsSync(join(outcome.logDir, "delegates", id, "workspace")));
      assert.ok(!existsSync(join(jobs, id, "child-1.log")));
    }
    assert.ok(existsSync(join(jobs, "job-unrelated/workspace/src/file.ts")), "another session's clone is not this run's");
    assert.equal(await readFile(join(outcome.logDir, "delegates/job-done/child-1.log"), "utf8"), "reported delegate log");
    // What was spent before the stop is charged: Pi's message, the delegate that reported, and what the jobs of
    // the cut-off call had recorded. It is marked incomplete.
    assert.equal(outcome.usage.cost.total, 0.5 + 1 + 0.75 + 0.25 + 0.5);
    assert.equal(outcome.usageComplete, false);
    assert.match(outcome.problems.join("\n"), /1 delegate call\(s\) were cut off before they reported/);
    assert.doesNotMatch(outcome.problems.join("\n"), /manifest/);
    assert.deepEqual(await pendingRecords(config), []);
    return outcome;
  };

  // A job directory that is a link is never followed, whatever its manifest says.
  const victim = join(config.dataDir, "victim");
  await mkdir(join(victim, "workspace"), { recursive: true });
  const sessionId = "abort-test-session";
  await writeFile(join(victim, "job.json"), JSON.stringify({ id: "linked", ownerSession: sessionId, workspace: { source: "/" } }));
  await mkdir(jobs, { recursive: true });
  await symlink(victim, join(jobs, "linked"));

  // An old job's damaged manifest is not this run's problem.
  await mkdir(join(jobs, "ancient"));
  await writeFile(join(jobs, "ancient", "job.json"), "{ damaged");
  await utimes(join(jobs, "ancient", "job.json"), new Date(0), new Date(0));

  await scenario(config, steps, { sessionId });
  const controller = new AbortController();
  const aborted = runs.run(request(), controller.signal);
  await until(async () => (await spawned(config)).length === 2);
  controller.abort();
  await check(await aborted, "aborted");

  // A run that ignores SIGTERM is killed, and a timeout reports any PR the run had already published.
  await github(config, openPr);
  await scenario(config, [...delegate("c0", { id: "job-pr", profile: "prmanager", task: "Publish.", cost: 0, prUrl }), ...steps], { ignoreTerm: true, sessionId });
  const timedOut = await check(await runs.run(request({ timeoutMs: 3_000 })), "timed_out");
  assert.equal(timedOut.pr?.confirmed, true);
  assert.equal(timedOut.review.status, "missing");
  assert.match(timedOut.summary, /stopped after/);
  assert.ok(existsSync(join(victim, "workspace")) && !existsSync(join(victim, "discarded")), "the linked directory is untouched");
});

test("after a crash, the next start stops each surviving run, cleans up, and reports both calls interrupted", { timeout: 60_000 }, async t => {
  const config = await setup(t);
  await scenario(config, [
    assistant("Working on A.", 0.5, "toolUse"),
    ...delegate("c1", { id: "job-pr", profile: "prmanager", task: "Publish.", cost: 1, prUrl }),
    { job: { id: "job-running-a", cost: 0.5 } }, { spawn: true }, { hang: true },
  ], {}, 7);
  await scenario(config, [assistant("Working on B.", 0.25, "toolUse"), { job: { id: "job-running-b", cost: 0.5 } }, { spawn: true }, { hang: true }], {}, 8);
  // A host process that starts two runs and is then killed outright.
  const script = `
    import { openPiRuns } from ${JSON.stringify(join(checkout, "src/pi-run.ts"))};
    const runs = await openPiRuns(${JSON.stringify(config)});
    await Promise.all(${JSON.stringify([request({ conversationId: 7, taskId: 107 }), request({ conversationId: 8, taskId: 108, pr: false })])}
      .map(request => runs.run(request)));`;
  const host = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
  const exited = new Promise(resolve => host.once("exit", resolve));
  t.after(() => { host.kill("SIGKILL"); });
  await until(async () => (await spawned(config)).length === 2, Boolean, 20_000);
  const beforeCrash = await launches(config);
  const pids = [...beforeCrash.map(pi => pi.pid), ...await spawned(config)];
  t.after(() => { for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL"); });
  for (const pi of beforeCrash) {
    const id = pi.env.PATTY_RUN_ID;
    const checkpoint = await until(async () => JSON.parse(await readFile(checkpointFile(config, id), "utf8")),
      saved => saved.procs.length >= 2);
    assert.equal(checkpoint.asOf, 0, "new records keep the legacy numeric field without an ownership cutoff");
    assert.equal(checkpoint.delegateLogs, "direct");
    const first = checkpoint.conversationId === 7;
    await until(async () => (await readFile(join(checkpoint.logDir, "events.jsonl"), "utf8")).includes(first ? prUrl : "Working on B."));
    assert.deepEqual(await readdir(join(checkpoint.logDir, "delegates")), [first ? "job-running-a" : "job-running-b"]);
    const jobId = first ? "job-running-a" : "job-running-b";
    assert.equal(await readFile(join(checkpoint.logDir, "delegates", jobId, "child-1.log"), "utf8"), "delegate log");
    assert.ok(!existsSync(join(config.pi.agentDir, "delegates/jobs", jobId, "child-1.log")));
  }
  host.kill("SIGKILL");
  await exited;
  assert.equal(pids.length, 4);
  assert.ok(pids.every(alive), "both runs outlive their host");

  const runs = await openPiRuns(config);
  assert.ok(pids.every(pid => !alive(pid)));
  assert.deepEqual(await readdir(config.runsDir), []);
  assert.deepEqual(await pendingRecords(config), []);
  assert.equal(runs.hasActive(), false);
  const first = await runs.settled(107);
  const second = await runs.settled(108);
  assert.deepEqual(first?.pr, { url: prUrl, number: 12, confirmed: false });
  assert.equal(second?.pr, undefined);
  for (const [outcome, name, cost] of [[first, "a", 2], [second, "b", 0.75]] as const) {
    assert.ok(outcome);
    assert.equal(outcome.status, "interrupted");
    assert.equal(outcome.usage.cost.total, cost);
    assert.equal(outcome.usageComplete, false);
    assert.match(outcome.summary, /is not run again/);
    assert.ok(existsSync(join(outcome.logDir, `delegates/job-running-${name}/job.json`)));
    assert.ok(!existsSync(join(config.pi.agentDir, `delegates/jobs/job-running-${name}/workspace`)));
  }
  assert.equal(await runs.settled(999), undefined);

  // Never rerun: only the two original launches, and a third start still knows both calls.
  assert.equal((await launches(config)).length, 2);
  const reopened = await openPiRuns(config);
  assert.deepEqual(await reopened.settled(107), first);
  assert.deepEqual(await reopened.settled(108), second);
});

/** What the fake model answered last. */
async function lastText(host: AgentHost): Promise<string> {
  const { items } = await (await host.conversation("root"))!.entries({}, 10, undefined, ctx);
  return items.flatMap(entry => (entry.model ?? []).filter(message => message.role === "assistant").map(messageText)).find(Boolean) ?? "";
}

test("the pi tool returns the outcome to the calling branch and charges the run to it once", { timeout: 60_000 }, async t => {
  const config = await setup(t);
  await github(config, openPr);
  await scenario(config, [...delegate("c1", { id: "job-pr", profile: "prmanager", task: "Implement.", cost: 2, prUrl }), ...review("c2", "r1"), assistant(report(), 0.5), settled]);
  const host = await openHost(config);
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  const send = async (content: string) => (await host.submit(root, { type: "input", content })).wait(ctx);

  assert.equal((await send('call pi {"task":"Add the thing."}')).status, "done");
  const text = await lastText(host);
  assert.match(text, /^Faux tool result: Pi run \S+: completed\nSummary: Added the thing\./);
  assert.match(text, new RegExp(`PR: ${prUrl} \\(open, head ${head}\\)`));
  assert.match(text, /Review: reviewed \(last review: verdict correct/);
  assert.match(text, /Cost: \$2\.75, charged to this branch/);
  assert.equal((await host.branch(root)).cost, 2.75);
  assert.equal(await host.totalCost(), 2.75);
  assert.match((await launches(config))[0].prompt, /requested from aipatty's conversation branch 1\./);

  // Bad arguments are refused before anything is launched.
  await send('call pi {"task":"x","base":"--upload-pack=evil"}');
  assert.match(await lastText(host), /Not a branch, tag or commit/);
  await send('call pi {"task":"x","thinking":"loud"}');
  assert.match(await lastText(host), /Expected a thinking level/);
  for (const args of [',"clone":false', ',"clone":false,"pr":true']) {
    await send(`call pi {"task":"x"${args}}`);
    assert.match(await lastText(host), /clone: false requires pr: false/);
  }
  await send('call pi {"task":"x","pr":false,"clone":false,"base":"main"}');
  assert.match(await lastText(host), /Omit base when clone is false/);
  assert.equal((await launches(config)).length, 1);
  assert.equal((await readdir(join(config.dataDir, "logs/runs"))).length, 1, "validation does not admit a run");

  // A failed run is an error result that still charges what it spent.
  await scenario(config, [assistant("", 0.25, "error", "boom"), settled]);
  await send('call pi {"task":"Again."}');
  assert.match(await lastText(host), /Pi run \S+: failed[^]*No PR was found/);
  assert.equal((await host.branch(root)).cost, 3);

  // No-PR investigation still clones by default, and supports a selected base without any GitHub confirmation.
  const ghCalls = join(config.dataDir, "fake-gh-calls.txt");
  await rm(ghCalls);
  const git = (...args: string[]) => exec("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd: config.pi.repoUrl });
  const baseSha = (await git("rev-parse", "HEAD")).stdout.trim();
  await git("tag", "fixture-base");
  await git("commit", "--quiet", "--allow-empty", "-m", "advance default branch past fixture-base");
  await scenario(config, [assistant(report({ pr: null, issue: null })), settled], { expectedHead: baseSha });
  await send('call pi {"task":"Investigate the repo.","pr":false,"base":"fixture-base"}');
  assert.match(await lastText(host), /Pi run \S+: completed/);
  const investigation = (await launches(config)).at(-1)!;
  assert.equal(investigation.cwd.endsWith("/repo"), true);
  assert.ok(investigation.prompt.includes(`checked out here at \`fixture-base\` (${baseSha}).`));
  const rules = await readFile(investigation.argv[investigation.argv.indexOf("--append-system-prompt") + 1], "utf8");
  assert.match(rules, /Publish nothing\.[^]*edit and run code in the disposable checkout/);
  assert.doesNotMatch(rules, /checks the links against GitHub|survive.*through the PR/);
  assert.ok(!existsSync(ghCalls));
});

test("clone-free Pi bootstraps from scratch and runs shared delegates without a project remote or base", { timeout: 40_000 }, async t => {
  const config = await setup(t);
  config.runsDir = join(config.pi.repoUrl, "runs"); // An enclosing checkout must not become the delegates' workspace.
  config.pi.repoUrl = join(config.dataDir, "inaccessible-origin");

  const gitCalls = join(config.dataDir, "git-calls.txt");
  const git = join(config.dataDir, "git");
  await writeFile(git, `#!/bin/sh
printf '%s\\n' "$1" >> ${JSON.stringify(gitCalls)}
case "$1" in init|--git-dir=./.no-git) exec git "$@" ;; esac
exit 1
`, { mode: 0o700 });
  // Keep the coordinator's Unix socket path short and exercise the real CLI and staged delegates offline.
  const home = await mkdtemp("/tmp/aipatty-pi-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const launcher = join(home, "pi.mjs");
  const faux = join(checkout, "test/fixtures/pi-scratch-smoke.ts");
  await writeFile(launcher, `
    Object.assign(process.env, { HOME: ${JSON.stringify(home)}, TMPDIR: ${JSON.stringify(home)}, PI_OFFLINE: "1" });
    if (!process.env.PI_DELEGATE_BOOTSTRAP) process.argv.splice(2, 0, "-e", ${JSON.stringify(faux)});
    await import(${JSON.stringify(readConfig([], {}).pi.cli)});`);
  Object.assign(config.pi, { cli: launcher, git });
  const settings = JSON.stringify({ delegates: {
    profiles: Object.fromEntries(["worker", "thinktank", "thinker"].map(profile => [profile, { model: "fixture/coding" }])),
    extensions: [{ path: faux, readOnly: true, tools: [] }],
  } });
  await writeFile(join(config.pi.agentDir, "settings.json"), settings);

  const host = await openHost(config);
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  await (await host.submit(root, { type: "input", content: 'call pi {"task":"Compare two perspectives on a scratch prototype.","pr":false,"clone":false,"model":"fixture/coding","thinking":"off"}' })).wait(ctx);
  const text = await lastText(host);
  const runId = /Pi run (\S+): completed/.exec(text)?.[1];
  assert.ok(runId, text);
  const logDir = join(config.dataDir, "logs/runs", runId);
  const { outcome } = JSON.parse(await readFile(join(logDir, "result.json"), "utf8")) as { outcome: RunOutcome };
  assert.equal(outcome.summary, "Offline scratch run finished.");
  assert.equal(outcome.review.status, "none");
  assert.equal(outcome.usageComplete, true);
  assert.equal(outcome.pr, undefined);
  assert.equal(outcome.issue, undefined);
  assert.equal(await readFile(gitCalls, "utf8"), "init\n--git-dir=./.no-git\n");
  assert.ok(!existsSync(join(config.dataDir, "fake-gh-calls.txt")));

  const scratch = join(await realpath(config.runsDir), runId, "scratch");
  const events = await readFile(join(logDir, "events.jsonl"), "utf8");
  assert.equal(JSON.parse(events.split("\n")[0]).cwd, scratch);
  const prompt = await readFile(join(logDir, "prompt.md"), "utf8");
  assert.match(prompt, /Fresh scratch workspace; no project checkout or base revision\./);
  assert.match(prompt, /a report only; publish nothing/);
  assert.doesNotMatch(prompt, /checked out here|atlargelabs\/aipatty/);
  const rules = await readFile(join(logDir, "instructions.md"), "utf8");
  assert.match(rules, /scratch directory, not a project checkout[^]*no commits or remotes/);
  assert.match(rules, /Publish nothing\.[^]*"issue": null, "pr": null/);
  assert.doesNotMatch(rules, /checks the links against GitHub|Git and issue workflow/);

  const logs = join(logDir, "delegates");
  const jobs = await Promise.all((await readdir(logs)).map(async id => {
    assert.ok((await readdir(join(logs, id))).some(file => file.startsWith("child-")));
    assert.deepEqual((await readdir(join(config.pi.agentDir, "delegates/jobs", id))).sort(), ["discarded", "job.json"]);
    const job = JSON.parse(await readFile(join(logs, id, "job.json"), "utf8"));
    assert.equal(job.execution, "stopped", JSON.stringify(job));
    assert.equal(job.workspace.source, scratch);
    assert.equal(job.workspace.kind, "shared");
    return job;
  }));
  assert.deepEqual(jobs.map(job => job.summary).sort(), ["Read the prototype.", "Read the prototype.", "Synthesized perspectives.", "Wrote the prototype."]);
  assert.deepEqual(await readdir(config.runsDir), []);
  assert.deepEqual(await pendingRecords(config), []);
});

test("the model's own tools work in the work directory", { timeout: 30_000 }, async t => {
  const config = await setup(t);
  const host = await openHost(config);
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  const result = await (await host.submit(root, { type: "input", content: 'call bash {"command":"pwd && echo scratch > note.txt"}' })).wait(ctx);
  assert.equal(result.status, "done");
  assert.match(await lastText(host), new RegExp(`Faux tool result: ${config.workDir}\\b`));
  assert.equal(await readFile(join(config.workDir, "note.txt"), "utf8"), "scratch\n");
  const offered = (await root.agent(ctx)).tools.map(tool => tool.name);
  for (const name of ["read", "write", "edit", "bash", "codemode", "pi", "fork_branch", "list_branches", "read_branch", "set_model"]) {
    assert.ok(offered.includes(name), `${name} in ${offered.join(", ")}`);
  }
});

test("two conversation branches get isolated Pi clones and snapshots; aborting one leaves the other running", { timeout: 60_000 }, async t => {
  const config = await setup(t);
  const host = await openHost(config);
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  const side = await host.fork(root, { title: "Second branch" });
  const branch = (await host.conversation(String(side.id)))!;
  await scenario(config, [assistant("Working on A.", 0.5, "toolUse"), ...delegate("c1", { id: "job-pr", profile: "prmanager", task: "Publish.", cost: 1, prUrl }), { spawn: true }, { hang: true }], {}, root.id);
  const finalLine = jsonLine(endTool("fixture-read", "read", { text: "completed recorded result" }));
  await scenario(config, [assistant("Working on B.", 0.25, "toolUse"), { emit: startTool("fixture-read", "read", { path: "README.md" }) },
    { raw: finalLine.slice(0, -6), ready: "b-ready", waitFor: "b-go" }, { raw: finalLine.slice(-6) },
    assistant(report({ summary: "Finished B.", pr: null, issue: null }), 0.5), settled], {}, branch.id);
  const api = await startApi(host, { ok: true, commit: "test", startedAt: "now", version: "0" }, 0);
  t.after(() => api.close());
  const base = `http://127.0.0.1:${api.port}`;
  const stream = connect(t, base);
  const submission = await host.submit(root, { type: "input", content: 'call pi {"task":"Add the thing."}' });
  await until(async () => (await spawned(config)).length === 1, Boolean, 20_000);
  const live = await until(() => stream.state(), state => !!state?.live.tools?.[0]?.details);
  const slot = live!.live.tools![0];
  const [first] = await launches(config);
  const id = first.env.PATTY_RUN_ID;
  assert.deepEqual(slot.details, { runId: id });
  assert.ok(live!.entries.some(entry => entry.model?.some(message => message.role === "assistant"
    && message.content.some(part => part.type === "toolCall" && part.name === "pi" && part.id === slot.callId))));

  const other = await host.submit(branch, { type: "input", content: 'call pi {"task":"Independent job.","pr":false}' });
  await until(() => existsSync(flag(config, "b-ready")), Boolean, 20_000);
  const [, second] = await launches(config);
  const otherId = second.env.PATTY_RUN_ID;
  assert.notEqual(otherId, id);
  assert.equal(first.cwd, await realpath(join(config.runsDir, id, "repo")));
  assert.equal(second.cwd, await realpath(join(config.runsDir, otherId, "repo")));
  assert.deepEqual(await pendingRecords(config), [`${id}.json`, `${otherId}.json`].sort());
  const snapshot = async (runId: string) => {
    const response = await fetch(base + piRunApiPath + runId);
    assert.equal(response.status, 200);
    return response.json() as Promise<PiRunSnapshot>;
  };
  for (const [runId, name] of [[id, "A"], [otherId, "B"]]) {
    const running = await until(() => snapshot(runId), value => !!value.activity?.items.length);
    assert.equal(running.status, "running");
    assert.equal(running.runId, runId);
    assert.ok(running.activity!.items.some(item => item.kind === "text" && item.output.text === `Working on ${name}.`));
  }

  const inspect = async (cursor?: string) => {
    const response = await fetch(base + piRunApiPath + otherId + "/inspect" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
      { headers: { [piRunInspectionHeader]: "1" } });
    assert.equal(response.status, 200);
    return response.json() as Promise<PiRunInspection>;
  };
  const beforeEnd = await until(() => inspect(), value => value.page?.partial === true);
  assert.equal(beforeEnd.status, "running");
  assert.deepEqual(beforeEnd.page!.events.filter(event => event.kind !== "text").map(event => event.kind), ["start"]);
  const args = beforeEnd.page!.events.find(event => event.kind === "start")!;
  const response = await fetch(`${base}${piRunApiPath}${otherId}/preview?file=events.jsonl&offset=${args.start}&end=${args.end}`,
    { headers: { [piRunInspectionHeader]: "1" } });
  assert.deepEqual((await response.json()).args, { path: "README.md" });

  await host.abort(root);
  const archived = await snapshot(id);
  assert.equal(archived.status, "aborted");
  assert.equal(archived.result?.pr, undefined, "an unconfirmed PR is not linked");
  assert.equal((await submission.wait(ctx)).status, "unanswered");
  assert.ok(!alive(first.pid) && !alive((await spawned(config))[0]));
  assert.ok(alive(second.pid));
  assert.equal((await snapshot(otherId)).status, "running");
  assert.equal(host.runs.hasActive(), true);
  assert.deepEqual(await readdir(config.runsDir), [otherId]);
  assert.deepEqual(await pendingRecords(config), [`${otherId}.json`]);
  await assert.rejects(host.reserveUpgrade(), /Wait for every branch to finish/);
  await writeFile(flag(config, "b-go"), "go");
  assert.equal((await other.wait(ctx)).status, "done");
  assert.equal((await snapshot(otherId)).status, "completed");
  const afterEnd = await inspect(beforeEnd.page!.cursor);
  assert.equal(afterEnd.status, "completed");
  assert.equal(afterEnd.page?.partial, false);
  assert.deepEqual(afterEnd.page?.events.map(event => event.kind), ["end", "text"]);
  assert.equal(host.runs.hasActive(), false);
  assert.deepEqual(await readdir(config.runsDir), []);
  const { items } = await root.entries({}, 10, undefined, ctx);
  const results = items.flatMap(entry => (entry.model ?? []).filter(message => message.role === "toolResult").map(messageText));
  assert.equal(results.length, 1);
  assert.match(results[0], new RegExp(`Pi run ${id}: aborted[^]*PR: ${prUrl} \\(NOT CONFIRMED with GitHub\\)[^]*Cost: \\$1\\.50 \\(incomplete`));
  assert.equal((await host.branch(root)).cost, 1.5);
  assert.equal((await host.branch(branch)).cost, 0.75);
});

test("the parent archive retains a finished event larger than the trace analysis limit", { timeout: 30_000 }, async t => {
  const config = await setup(t);
  const runs = await openPiRuns(config);
  const start = startTool("large", "read", { path: "fixture" });
  const end = endTool("large", "read", { marker: "x".repeat(16 * 1024 * 1024), tail: "the last byte matters" });
  await scenario(config, [{ emit: start }, { emit: { ...start, type: "tool_execution_update", sentinel: "do not retain deltas" } },
    { emit: end }, assistant("Fixture done"), settled]);
  const result = await runs.run(request({ clone: false, pr: false, base: undefined }));
  const recorded = await readFile(join(config.dataDir, "logs", "runs", result.runId, "events.jsonl"), "utf8");
  assert.ok(recorded.includes(jsonLine(start)));
  assert.ok(recorded.includes(jsonLine(end)));
  assert.ok(!recorded.includes("do not retain deltas"));
});

test("a branch abort waiting on Pi finalization does not delay another branch's admission or abort", { timeout: 45_000 }, async t => {
  const config = await setup(t);
  const host = await openHost(config);
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  const side = await host.fork(root, { title: "Independent abort" });
  const branch = (await host.conversation(String(side.id)))!;
  const gate = join(config.dataDir, "gh-go");
  await github(config, { ...openPr, waitFor: gate });
  await scenario(config, [...review("c1", "r1"), assistant(report()), settled], {}, root.id);
  await scenario(config, [assistant("Working on B.", 0.25, "toolUse"), { ready: "b-active", hang: true }], {}, branch.id);
  const first = await host.submit(root, { type: "input", content: 'call pi {"task":"Publish from A."}' });
  await until(() => existsSync(join(config.dataDir, "fake-gh-calls.txt")), Boolean, 20_000);
  const abortingA = host.abort(root);
  try {
    const second = await host.submit(branch, { type: "input", content: 'call pi {"task":"Work on B.","pr":false}' });
    await until(() => existsSync(flag(config, "b-active")), Boolean, 10_000);
    await host.abort(branch);
    assert.equal((await second.wait(ctx)).status, "unanswered");
    assert.equal(host.runs.hasActive(), true, "A is still finalizing its PR result");
    assert.equal((await host.branch(branch)).cost, 0.25);
    await assert.rejects(host.reserveUpgrade(), /Wait for every branch to finish/);
  } finally {
    await writeFile(gate, "go");
    await abortingA;
  }
  assert.equal((await first.wait(ctx)).status, "unanswered");
  assert.equal((await host.branch(root)).cost, 0.75);
  assert.equal(host.runs.hasActive(), false);
});

test("concurrent finishes preserve both archives and charge each actual branch only once across restart", { timeout: 60_000 }, async t => {
  const config = await setup(t);
  const host = await openHost(config);
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  const side = await host.fork(root, { title: "Concurrent" });
  const branch = (await host.conversation(String(side.id)))!;
  const cases = [[root, "a", 0.25], [branch, "b", 0.75]] as const;
  for (const [target, name, cost] of cases) {
    await scenario(config, [
      { job: { id: `job-${name}`, cost: 0.5 } }, { ready: `${name}-ready`, waitFor: "finish" },
      assistant(report({ summary: `Done ${name}.`, pr: null, issue: null }), cost), settled,
    ], {}, target.id);
  }
  const submissions = await Promise.all(cases.map(([target, name]) => host.submit(target, {
    type: "input", content: `call pi {"task":"Run ${name}.","pr":false}`,
  })));
  await until(() => cases.every(([, name]) => existsSync(flag(config, `${name}-ready`))), Boolean, 20_000);
  const jobs = join(config.pi.agentDir, "delegates/jobs");
  // An unreadable manifest touched while both runs are active is not evidence of ownership by either.
  await mkdir(join(jobs, "other/workspace"), { recursive: true });
  await writeFile(join(jobs, "other/job.json"), "{ unreadable");
  await writeFile(flag(config, "finish"), "go");
  for (const submission of submissions) assert.equal((await submission.wait(ctx)).status, "done");
  assert.deepEqual(await pendingRecords(config), []);
  const calls: { conversationId: number; taskId: number; outcome: RunOutcome; cost: number }[] = [];
  const started = await launches(config);
  for (const [target, name, cost] of cases) {
    assert.equal((await host.branch(target)).cost, cost + 0.5);
    const id = started.find(pi => pi.prompt.includes(`Run ${name}.`))!.env.PATTY_RUN_ID;
    const dir = join(config.dataDir, "logs/runs", id);
    const { taskId, outcome, conversationId } = JSON.parse(await readFile(join(dir, "result.json"), "utf8"));
    assert.equal(conversationId, target.id);
    assert.equal(outcome.status, "completed");
    assert.equal(outcome.summary, `Done ${name}.`);
    assert.equal(outcome.usage.cost.total, cost + 0.5);
    assert.deepEqual(await readdir(join(dir, "delegates")), [`job-${name}`]);
    assert.ok(!existsSync(join(jobs, `job-${name}/workspace`)));
    calls.push({ conversationId, taskId, outcome, cost: cost + 0.5 });
  }
  assert.ok(existsSync(join(jobs, "other/workspace")));
  assert.equal(await host.totalCost(), 2);
  await host.close();

  const reopened = await openHost(config);
  t.after(() => reopened.close());
  for (const { conversationId, taskId, outcome, cost } of calls) {
    assert.deepEqual(await reopened.runs.settled(taskId, conversationId), outcome);
    const target = (await reopened.conversation(String(conversationId)))!;
    assert.equal((await reopened.branch(target)).cost, cost);
  }
  // Even missing, damaged or misdirected pointers can't swap results or hide a valid archive.
  const missing = calls[0];
  await rm(taskIndex(config, missing.taskId));
  assert.deepEqual(await reopened.runs.settled(missing.taskId, missing.conversationId), missing.outcome);
  t.mock.method(console, "error", () => {});
  for (const [i, corrupt] of ["{ malformed", JSON.stringify(calls[0].outcome.runId)].entries()) {
    const { conversationId, taskId, outcome } = calls[i];
    const index = taskIndex(config, taskId);
    await writeFile(index, corrupt);
    assert.deepEqual(await reopened.runs.settled(taskId, conversationId), outcome);
    assert.equal(await readFile(index, "utf8"), corrupt, "preserve the corrupt pointer for inspection");
  }
  assert.equal(await reopened.totalCost(), 2);
  assert.equal((await launches(config)).length, 2);
});

test("shutdown stops all runs; restart reports each interrupted call only in its own branch, without replay", { timeout: 60_000 }, async t => {
  const config = await setup(t);
  const first = await openHost(config);
  t.after(() => first.close());
  const root = (await first.conversation("root"))!;
  const side = await first.fork(root, { title: "Other interrupted run" });
  const branch = (await first.conversation(String(side.id)))!;
  const cases = [[root, "a", 0.5], [branch, "b", 0.75]] as const;
  for (const [target, name, cost] of cases) {
    await scenario(config, [assistant(`Working ${name}.`, cost, "toolUse"), { spawn: true }, { hang: true }], {}, target.id);
  }
  const submissions = await Promise.all(cases.map(([target, name]) => first.submit(target, { type: "input", content: `call pi {"task":"Work ${name}."}` })));
  await until(async () => (await spawned(config)).length === 2, Boolean, 20_000);
  const started = await launches(config);
  for (const pi of started) {
    const file = join(config.dataDir, "logs/runs", pi.env.PATTY_RUN_ID, "events.jsonl");
    await until(async () => (await readFile(file, "utf8")).includes("Working"));
  }
  await first.close();
  assert.ok([...started.map(pi => pi.pid), ...await spawned(config)].every(pid => !alive(pid)));
  // No result committed yet. Put one checkpoint at the old singleton path to exercise in-place recovery
  // across the format cutover, alongside another interrupted run with a distinct identity.
  const [old, recent] = await pendingRecords(config);
  assert.ok(old && recent);
  await rename(join(stateDir(config), old), join(config.dataDir, "pi-run.json"));

  const second = await openHost(config);
  t.after(() => second.close());
  for (const [i, [target, name, cost]] of cases.entries()) {
    await (await second.harness.submission(submissions[i].id, ctx))!.wait(ctx);
    const recovered = (await second.conversation(String(target.id)))!;
    await recovered.waitForIdle(ctx);
    const { items } = await recovered.entries({}, 10, undefined, ctx);
    const results = items.flatMap(entry => (entry.model ?? []).filter(message => message.role === "toolResult").map(messageText));
    assert.equal(results.length, 1, JSON.stringify(results));
    const id = started.find(pi => pi.prompt.includes(`Work ${name}.`))!.env.PATTY_RUN_ID;
    assert.match(results[0], new RegExp(`Pi run ${id}: interrupted\\nSummary: aipatty stopped while this run was in progress`));
    assert.equal((await second.branch(recovered)).cost, cost);
  }
  assert.equal(await second.totalCost(), 1.25);
  assert.equal((await launches(config)).length, 2);
  assert.deepEqual(await readdir(config.runsDir), []);
  assert.deepEqual(await pendingRecords(config), []);
  assert.ok(!existsSync(join(config.dataDir, "pi-run.json")));
});

test("the all-idle upgrade gate still sees Pi work even with no durable submissions", async t => {
  const config = await setup(t);
  await scenario(config, [{ hang: true }]);
  const host = await openHost(config);
  t.after(() => host.close());
  const running = host.runs.run(request({ conversationId: 3, pr: false }));
  await assert.rejects(host.reserveUpgrade(), /Wait for every branch to finish/);
  assert.equal((await host.runs.settled(101))?.status, "aborted");
  await running;
  const release = await host.reserveUpgrade();
  release();
});

test("reviews and reports are read strictly", () => {
  assert.deepEqual(readReview("Overall verdict: \"correct\" (no blocking issues)"), { verdict: "correct", important: 0, lesser: 0 });
  assert.deepEqual(readReview("[P2] a\n[P3] b\n**Verdict:** correct"), { verdict: "correct", important: 0, lesser: 2 });
  // Findings open their line, in a list, a heading or a table. A tag later in a line, in a quote or in an example is a mention.
  assert.deepEqual(readReview("1. **[P1] a**\n- [P0] b\n### [P2] c\n| [P1] | `src/x.ts` | d |\n**Verdict: needs attention.**"), { verdict: "needs attention", important: 3, lesser: 1 });
  assert.deepEqual(readReview("1. `[P1]` Missed child\n+ [P1] Another\n* _[P3]_ Small\nVerdict: correct"), { verdict: "correct", important: 2, lesser: 1 });
  assert.deepEqual(readReview("The previous [P1] finding is resolved.\n> [P0] old\n```\n[P1] example\n```\nVerdict: correct"), { verdict: "correct", important: 0, lesser: 0 });
  for (const clean of ["The verdict is correct.", "## Final verdict — `correct`", "- **Overall verdict:** \"correct\" (no blocking issues)",
    "**Verdict: correct.** Nothing blocks.", "Verdict: correct", "## Verdict\n\n**correct**: no blocking issues.\n\n## Callouts", "### Verdict\n\nCorrect.",
    "> Verdict: needs attention\n\nThat earlier review is resolved.\n\nVerdict: correct"]) {
    assert.equal(readReview(clean).verdict, "correct", clean);
  }
  for (const blocking of ["**Verdict: needs attention.**", "## Verdict\n\nneeds attention", "Verdict: needs_attention",
    "Verdict: correct, though it needs attention", "## Verdict\n\nThis needs attention before merging.",
    // Any declared "needs attention" wins, wherever it stands.
    "Verdict: correct\nOn reflection.\nVerdict: needs attention", "Verdict: needs attention\n\nOnce fixed it would read:\n\nVerdict: correct"]) {
    assert.equal(readReview(blocking).verdict, "needs attention", blocking);
  }
  // Prose that uses the word, a negation, a request, someone else's verdict, or a summary cut off before its own.
  for (const prose of ["Mostly correct.", "The code is incorrect.", "I could not determine whether the change is correct.",
    'I cannot give this patch the verdict "correct".', "No verdict of correct is warranted.", "Verdict: not correct", "Verdict: incorrect",
    "Verdict: correct the cleanup first", "Verdict: correctness is unclear",
    "## Verdict\n\nCorrect the cleanup before merging.", "## Verdict\n\nCorrect `cleanUp` before merging.", "Verdict: correct `x` first",
    "## Verdict\n\nThe change is not correct.", "## Verdict",
    "> Verdict: correct\nI disagree; the cleanup is still broken.",
    "The review should end like this:\n```\nVerdict: correct\n```\nbut I am not there yet.",
    "Verdict: correct\n\n## Verdict\n\nUnclear.",
    "No verdict is possible; correct me if I am wrong.", "[P2] a finding, and then the text was cut"]) {
    assert.equal(readReview(prose).verdict, "unknown", prose);
  }
  // A fenced example does not override the reviewer's own declaration, nor does a fence shown inside one.
  assert.equal(readReview("Verdict: needs attention\n\n~~~\nVerdict: correct\n~~~").verdict, "needs attention");
  assert.equal(readReview("~~~markdown\n```\nVerdict: correct\n~~~\nVerdict: needs attention").verdict, "needs attention");
  assert.equal(readReview("````\n```\nVerdict: correct\n```\n````\nVerdict: needs attention").verdict, "needs attention");
  assert.equal(readReport("no block"), undefined);
  assert.equal(readReport("<result>not json</result>"), undefined);
  assert.equal(readReport('<result>{"pr":"x"}</result>'), undefined);
  assert.deepEqual(readReport('<result>{"summary":"old"}</result> then\n<result>\n```json\n{"summary":"s","pr":" ","issue":null,"remaining":["a",1]}\n```\n</result>'),
    { summary: "s", issue: undefined, pr: undefined, remaining: ["a"] });
});

test("an outcome settled before the harness committed it survives a restart, and an abort while it settles does not change it", { timeout: 60_000 }, async t => {
  const config = await setup(t);
  const gate = join(config.dataDir, "gh-go");
  await github(config, { ...openPr, waitFor: gate });
  await scenario(config, [...review("c1", "r1"), assistant(report()), settled]);
  const runs = await openPiRuns(config);
  t.after(async () => { await writeFile(gate, "go").catch(() => {}); await runs.close(); });
  const controller = new AbortController();
  const running = runs.run(request({ conversationId: 5, taskId: 105 }), controller.signal);
  // Pi is done and the host is still verifying and settling the outcome. This branch stays reserved, but other
  // branches neither wait for this run nor block its eventual handoff.
  await until(() => existsSync(join(config.dataDir, "fake-gh-calls.txt")), Boolean, 20_000);
  await assert.rejects(runs.run(request({ conversationId: 5, taskId: 106 })), /still active on branch 5/);
  assert.equal((await runs.run(request({ conversationId: 6, taskId: 106, pr: false }))).status, "completed");
  assert.equal(runs.hasActive(), true);
  controller.abort();
  const late = runs.settled(105);
  await writeFile(gate, "go");
  const outcome = await running;
  assert.equal(outcome.status, "completed", JSON.stringify(outcome.problems));
  assert.equal(outcome.review.status, "clean");
  assert.deepEqual(await late, outcome);

  // The process dies before the harness commits the tool result: the next start still has it, by call.
  const next = await openPiRuns(config);
  assert.deepEqual(await next.settled(105), outcome);
  assert.equal(await next.settled(998), undefined);

  // The old shared index remains readable, and an unreadable one can still be rebuilt from the run logs.
  await rm(taskIndex(config, 105));
  const legacyIndex = join(config.dataDir, "pi-outcomes.json");
  await writeFile(legacyIndex, JSON.stringify({ "105": { outcome, reconciled: true } }));
  assert.deepEqual(await (await openPiRuns(config)).settled(105), outcome);
  t.mock.method(console, "error", () => {});
  await writeFile(legacyIndex, "{ not json");
  const rebuilt = await (await openPiRuns(config)).settled(105);
  assert.equal(rebuilt?.status, "completed");
  assert.equal(rebuilt?.runId, outcome.runId);
  // The rebuilt index was saved: another restart still has the outcome.
  assert.equal((await (await openPiRuns(config)).settled(105))?.runId, outcome.runId);

  // The old bounded index need not include a legacy archive. The durable task still identifies its result,
  // even when the hook supplies a branch ID that old archives did not store.
  await rm(legacyIndex);
  const archive = join(outcome.logDir, "result.json");
  const current = await readFile(archive, "utf8");
  await writeFile(archive, JSON.stringify({ outcome, reconciled: true, taskId: 105 }));
  assert.deepEqual(await (await openPiRuns(config)).settled(105, 5), outcome);
  await writeFile(archive, current);

  // The process died after the run's own copy of the result was written and before the index and the record caught
  // up: the settled result stands, and is not replaced by an interruption.
  await writeFile(checkpointFile(config, outcome.runId), JSON.stringify({
    runId: outcome.runId, conversationId: 5, taskId: 105, pr: true, startedAt: "", procs: [], groups: [], asOf: 0,
    workspace: join(config.runsDir, outcome.runId), logDir: outcome.logDir,
  }));
  const events = join(outcome.logDir, "events.jsonl");
  await rename(events, `${events}.aside`);
  await mkdir(events);
  const held = await openPiRuns(config);
  assert.deepEqual(await held.settled(105, 5), outcome, "deliver the archived result even if cleanup cannot read the events");
  assert.equal(await held.settled(105, 6), undefined);
  assert.deepEqual(await pendingRecords(config), [`${outcome.runId}.json`]);
  await rm(events, { recursive: true });
  await rename(`${events}.aside`, events);
  const ahead = await openPiRuns(config);
  assert.deepEqual(await ahead.settled(105), outcome);
  assert.deepEqual(await pendingRecords(config), []);
  assert.equal(ahead.hasActive(), false);

  await rm(taskIndex(config, 105));
  await writeFile(archive, "{ cannot read this archive");
  await assert.rejects(ahead.settled(105, 5), /archive of unknown ownership is unreadable: .*result\.json/);
  assert.equal(await readFile(archive, "utf8"), "{ cannot read this archive");
});

test("a cut-off continuation charges the new attempt once, and never the earlier one again", { timeout: 60_000 }, async t => {
  const config = await setup(t);
  const runs = await openPiRuns(config);
  const first = delegate("c1", { id: "job-pr", profile: "prmanager", task: "Implement.", cost: 2, prUrl });
  const again = { emit: { type: "tool_execution_start", toolCallId: "c2", toolName: "delegate", args: { profile: "prmanager", name: "job", task: "Fix.", continue: "job-pr" } } };
  const stop = async (steps: Step[]) => {
    await rm(join(config.pi.agentDir, "fake-pids.txt"), { force: true });
    await scenario(config, [...first, again, ...steps, { spawn: true }, { hang: true }]);
    const controller = new AbortController();
    const running = runs.run(request(), controller.signal);
    await until(async () => (await spawned(config)).length === 1, Boolean, 20_000);
    controller.abort();
    return (await running).usage.cost.total;
  };
  // Stopped before the extension replaced the manifest: it still holds the first attempt, already charged. A job
  // the first attempt started is under it too.
  assert.equal(await stop([
    { job: { id: "job-pr", cost: 2, startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:10:00.000Z", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 2, turns: 3 } } },
    { job: { id: "job-old-child", parentId: "job-pr", cost: 0.5, startedAt: "2026-01-01T00:05:00.000Z", finishedAt: "2026-01-01T00:06:00.000Z" } },
  ]), 2);
  // Stopped during the new attempt: its spend so far and its own child's are added; the first attempt's child is not.
  assert.equal(await stop([
    { job: { id: "job-pr", cost: 0.75, startedAt: "2026-01-01T01:00:00.000Z" } },
    { job: { id: "job-old-child", parentId: "job-pr", cost: 0.5, startedAt: "2026-01-01T00:05:00.000Z", finishedAt: "2026-01-01T00:06:00.000Z" } },
    { job: { id: "job-new-child", parentId: "job-pr", cost: 0.25, startedAt: "2026-01-01T01:05:00.000Z" } },
  ]), 2 + 0.75 + 0.25);
  // A continuation that ended without a result: what its manifest recorded is still charged.
  assert.equal(await stop([
    { emit: { type: "tool_execution_end", toolCallId: "c2", toolName: "delegate", isError: true, result: { content: [{ type: "text", text: "failed" }] } } },
    { job: { id: "job-pr", cost: 0.5, startedAt: "2026-01-01T02:00:00.000Z", finishedAt: "2026-01-01T02:10:00.000Z" } },
  ]), 2 + 0.5);
});

test("a run record that cannot be used blocks new runs and deletes nothing", async t => {
  const config = await setup(t);
  await scenario(config, [assistant(report({ pr: null, issue: null })), settled]);
  const logged = t.mock.method(console, "error", () => {});
  const stateFile = join(config.dataDir, "pi-run.json");

  await writeFile(stateFile, "{ not json");
  await assert.rejects((await openPiRuns(config)).run(request({ pr: false })), /pi-run\.json cannot be used[^]*No new run starts until it is inspected/);
  assert.equal(await readFile(stateFile, "utf8"), "{ not json");

  // A record naming a directory that is not the run's own is not followed.
  const victim = join(config.dataDir, "precious");
  await mkdir(victim);
  await writeFile(join(victim, "keep.txt"), "keep");
  await writeFile(stateFile, JSON.stringify({
    runId: "20260101T000000-deadbeef", conversationId: 1, callId: "c", pr: false, startedAt: "", workspace: victim,
    logDir: join(config.dataDir, "logs/runs/20260101T000000-deadbeef"), procs: [], groups: [],
  }));
  await assert.rejects((await openPiRuns(config)).run(request({ pr: false })), /does not describe a run of this data directory/);
  assert.equal(await readFile(join(victim, "keep.txt"), "utf8"), "keep");
  assert.ok(logged.mock.callCount() >= 2);
  assert.ok(!existsSync(join(config.pi.agentDir, "fake-launches.jsonl")), "nothing was launched");

  // A record that parses to nothing is still a record.
  const shaped = { runId: "20260101T000000-deadbeef", conversationId: 1, taskId: 1, pr: false, startedAt: "", asOf: 0, groups: [],
    workspace: join(config.runsDir, "20260101T000000-deadbeef"), logDir: join(config.dataDir, "logs/runs/20260101T000000-deadbeef") };
  for (const damaged of ["null", "0", '""', "[]", JSON.stringify({ ...shaped, procs: [null] }), JSON.stringify({ ...shaped, procs: [], groups: ["x"] })]) {
    await writeFile(stateFile, damaged);
    await assert.rejects((await openPiRuns(config)).run(request({ pr: false })), /does not describe a run of this data directory/, damaged);
  }

  // Removed by hand, the slot opens again.
  await rm(stateFile);
  assert.equal((await (await openPiRuns(config)).run(request({ pr: false }))).status, "completed");
});

/** An on-disk checkpoint from a run not held by the current host. */
async function savedRun(config: Config, runId: string, conversationId: number, taskId: number) {
  const saved = {
    runId, conversationId, taskId, pr: false, startedAt: new Date().toISOString(), procs: [], groups: [], asOf: 0,
    workspace: join(config.runsDir, runId), logDir: join(config.dataDir, "logs/runs", runId),
  };
  await mkdir(saved.workspace, { recursive: true });
  await mkdir(saved.logDir, { recursive: true });
  await mkdir(stateDir(config), { recursive: true });
  await writeFile(checkpointFile(config, runId), JSON.stringify(saved));
  return saved;
}

test("a damaged per-run record holds new runs without preventing recovery of an independently identified run", async t => {
  const config = await setup(t);
  const good = await savedRun(config, "20260101T000000-deadbeef", 1, 101);
  const bad = await savedRun(config, "20260101T000000-deadcafe", 2, 102);
  const malformed = "{ unreadable";
  await writeFile(checkpointFile(config, bad.runId), malformed);
  t.mock.method(console, "error", () => {});
  const runs = await openPiRuns(config);
  assert.equal((await runs.settled(good.taskId))?.status, "interrupted", "events may not exist if Pi never launched");
  assert.ok(!existsSync(good.workspace));
  await assert.rejects(runs.run(request({ conversationId: 3, taskId: 103, pr: false })), /deadcafe\.json cannot be used/);
  assert.equal(await readFile(checkpointFile(config, bad.runId), "utf8"), malformed);
  assert.ok(existsSync(bad.workspace));
  assert.equal(await runs.settled(bad.taskId), undefined);
  assert.ok(!existsSync(flag(config, "fake-launches.jsonl")));
});

test("conflicting legacy and per-run records are left intact rather than choosing one to recover", async t => {
  const config = await setup(t);
  const saved = await savedRun(config, "20260101T000000-deadbeef", 1, 101);
  const legacy = join(config.dataDir, "pi-run.json");
  const record = JSON.stringify({ ...saved, conversationId: 2, taskId: 102 });
  await writeFile(legacy, record);
  t.mock.method(console, "error", () => {});
  const runs = await openPiRuns(config);
  await assert.rejects(runs.run(request({ conversationId: 3, taskId: 103, pr: false })), /conflicting claims/);
  assert.equal(await readFile(legacy, "utf8"), record);
  assert.equal(await readFile(checkpointFile(config, saved.runId), "utf8"), JSON.stringify(saved));
  assert.ok(existsSync(saved.workspace));
  assert.equal(await runs.settled(101), undefined);
  assert.equal(await runs.settled(102), undefined);
});

test("a known unreadable transcript with no saved outcome explains recovery failure to just that task", async t => {
  const config = await setup(t);
  const saved = await savedRun(config, "20260101T000000-deadbeef", 1, 101);
  await mkdir(join(saved.logDir, "events.jsonl"));
  t.mock.method(console, "error", () => {});
  const runs = await openPiRuns(config);
  await assert.rejects(runs.settled(101, 1), /its events could not be read[^]*No new run starts on branch 1/);
  assert.equal(await runs.settled(102, 1), undefined, "an unrelated call on the same branch isn't this task");
  assert.equal(await runs.settled(101, 2), undefined);
  assert.ok(existsSync(saved.workspace));
  assert.deepEqual(await pendingRecords(config), [`${saved.runId}.json`]);
  await scenario(config, [assistant(report({ issue: null, pr: null })), settled]);
  assert.equal((await runs.run(request({ conversationId: 2, taskId: 103, pr: false }))).status, "completed");
});

test("restart completes cleanup after a spend checkpoint without counting the same delegate twice", async t => {
  const config = await setup(t);
  const saved = await savedRun(config, "20260101T000000-deadbeef", 1, 101);
  const job = join(config.pi.agentDir, "delegates/jobs/interrupted-job");
  await mkdir(join(job, "workspace"), { recursive: true });
  await writeFile(join(job, "job.json"), JSON.stringify({
    id: "interrupted-job", summary: "Already charged.", workspace: { source: saved.workspace }, usage: { cost: 0.5 },
  }));
  await writeFile(join(job, "child-1.log"), "legacy log");
  await symlink(join(job, "workspace"), join(job, "linked-workspace"));
  const checkpoint = join(saved.logDir, "reconciled.json");
  await writeFile(checkpoint, JSON.stringify({
    taskId: saved.taskId, conversationId: saved.conversationId, reconciled: true,
    outcome: {
      runId: saved.runId, logDir: saved.logDir, status: "completed", summary: "Done.", usage: usage(0.75),
      review: { status: "none", important: 0, lesser: 0 }, usageComplete: true, remaining: [], problems: [],
    },
  }));
  t.mock.method(console, "error", () => {});
  const events = join(saved.logDir, "events.jsonl");
  await mkdir(events); // Recovery can't read this transcript, but already has the checkpointed spend.
  const held = await openPiRuns(config);
  const pending = await held.settled(saved.taskId, saved.conversationId);
  assert.equal(pending?.status, "interrupted", "the spend checkpoint is not a terminal result");
  assert.equal(pending?.usage.cost.total, 0.75);
  assert.equal(pending?.usageComplete, false);
  assert.deepEqual(await pendingRecords(config), [`${saved.runId}.json`]);
  assert.ok(existsSync(join(job, "workspace")));
  assert.ok(existsSync(checkpoint));

  await rm(events, { recursive: true });
  const reopened = await openPiRuns(config);
  assert.deepEqual(await reopened.settled(saved.taskId, saved.conversationId), pending);
  assert.deepEqual(await pendingRecords(config), []);
  assert.ok(!existsSync(join(job, "workspace")));
  assert.ok(!existsSync(checkpoint));
  const archive = join(saved.logDir, "delegates/interrupted-job");
  assert.equal(await readFile(join(archive, "child-1.log"), "utf8"), "legacy log");
  assert.equal(await readFile(join(job, "child-1.log"), "utf8"), "legacy log", "leave legacy originals in place");
  assert.equal(JSON.parse(await readFile(join(archive, "job.json"), "utf8")).summary, "Already charged.");
  assert.ok(!(await readdir(archive)).some(name => name.includes("workspace")));
});

test("direct recovery leaves linked destinations untouched and never copies logs from job state", async t => {
  const config = await setup(t);
  const saved = await savedRun(config, "20260101T000000-deadbeef", 1, 101);
  await writeFile(checkpointFile(config, saved.runId), JSON.stringify({ ...saved, delegateLogs: "direct" }));
  const id = "f2d9112b-2bfb-4930-89e4-4f431f158b98";
  const state = join(config.pi.agentDir, "delegates/jobs", id);
  const outside = join(config.dataDir, "outside");
  const archive = join(saved.logDir, "delegates", id);
  await mkdir(join(state, "workspace"), { recursive: true });
  await mkdir(outside);
  await mkdir(dirname(archive));
  await writeFile(join(state, "job.json"), JSON.stringify({ id, logDir: outside, usage: { cost: 0.5 }, workspace: { source: saved.workspace } }));
  await writeFile(join(state, "left-in-state.log"), "not a direct log");
  await writeFile(join(outside, "job.json"), "leave me");
  await symlink(outside, archive);
  t.mock.method(console, "error", () => {});
  const held = await (await openPiRuns(config)).settled(saved.taskId);
  assert.match(held!.problems.join("\n"), /not a local directory/);
  assert.ok(existsSync(join(state, "workspace")));
  assert.equal(await readFile(join(outside, "job.json"), "utf8"), "leave me");
  await rm(archive);
  await mkdir(archive);
  await writeFile(join(archive, "child-1.log"), "partial log");
  const outcome = await (await openPiRuns(config)).settled(saved.taskId);
  assert.equal(outcome?.usage.cost.total, 0.5);
  assert.deepEqual((await readdir(archive)).sort(), ["child-1.log", "job.json"]);
  assert.equal(await readFile(join(archive, "child-1.log"), "utf8"), "partial log");
  assert.equal(await readFile(join(outside, "job.json"), "utf8"), "leave me");
  assert.ok(!existsSync(join(state, "workspace")));
  assert.deepEqual(await pendingRecords(config), []);
});

test("manifest I/O failure holds cleanup for a possible owned job, not for a discarded job or old unrelated clone", async t => {
  const config = await setup(t);
  const dir = join(config.pi.agentDir, "delegates/jobs/bad-read");
  const old = join(config.pi.agentDir, "delegates/jobs/old-retained");
  await mkdir(join(old, "workspace"), { recursive: true });
  await mkdir(join(old, "job.json"));
  for (const path of [old, join(old, "job.json")]) await utimes(path, new Date(0), new Date(0));
  t.mock.method(console, "error", () => {});
  const done = [assistant(report({ issue: null, pr: null })), settled];
  await scenario(config, [{ ready: "before-io", waitFor: "after-io" }, ...done]);
  const runs = await openPiRuns(config);
  t.after(() => runs.close());
  const running = runs.run(request({ pr: false }));
  await until(() => existsSync(flag(config, "before-io")));
  await mkdir(join(dir, "workspace"), { recursive: true });
  await mkdir(join(dir, "job.json")); // A read error rather than a parse error: the scan might be incomplete.
  await writeFile(join(dir, "discarded"), new Date().toISOString()); // The marker alone can't vouch for the clone.
  await writeFile(flag(config, "after-io"), "go");
  const result = await running;
  assert.equal(result.status, "failed");
  assert.equal(result.usageComplete, false);
  assert.match(result.problems.join("\n"), /Delegate job bad-read could not be read/);
  assert.deepEqual(await pendingRecords(config), [`${result.runId}.json`]);
  assert.ok(existsSync(join(dir, "workspace")));
  await rm(join(dir, "workspace"), { recursive: true });
  const reopened = await openPiRuns(config);
  assert.deepEqual(await pendingRecords(config), []);
  assert.equal((await reopened.settled(101))?.status, "failed");
  assert.equal((await reopened.run(request({ conversationId: 2, taskId: 102, pr: false }))).status, "completed");
  assert.ok(existsSync(join(dir, "job.json")));
  assert.ok(existsSync(join(old, "workspace")), "the unrelated historical clone was neither adopted nor deleted");
});

test("nothing is launched without a saved record, and a record that cannot be removed holds only its branch", async t => {
  const config = await setup(t);
  await scenario(config, [assistant(report({ pr: null, issue: null })), settled]);
  t.mock.method(console, "error", () => {});
  const runs = await openPiRuns(config);
  // The record cannot be written: a directory is in its place.
  const outcome = await runs.run(request({ pr: false }), undefined,
    runId => mkdirSync(join(checkpointFile(config, runId), "blocker"), { recursive: true }));
  assert.equal(outcome.status, "failed");
  assert.match(outcome.problems.join("\n"), /The run failed in the host/);
  assert.ok(!existsSync(join(config.pi.agentDir, "fake-launches.jsonl")), "nothing was launched");
  assert.deepEqual(await readdir(config.runsDir), []);
  // The settled outcome is still kept by call, and only this branch stays closed until someone looks.
  assert.match(outcome.problems.join("\n"), /The run's record could not be closed/);
  assert.deepEqual(await runs.settled(101), outcome);
  await assert.rejects(runs.run(request({ taskId: 105, pr: false })), /could not be cleaned up[^]*No new run starts on branch 1/);
  assert.equal((await runs.run(request({ conversationId: 2, taskId: 102, pr: false }))).status, "completed");
});

test("a remembered leaderless group needs a live member with independent ownership evidence", { timeout: 30_000 }, async t => {
  const marker = `test-${process.pid}-${Date.now()}`;
  const idle = "setTimeout(() => {}, 600000)";
  const started: number[] = [];
  t.after(() => { for (const pid of started) if (alive(pid)) process.kill(pid, "SIGKILL"); });
  const start = (args: string[], env: NodeJS.ProcessEnv = {}, detached = false) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "ignore"], detached });
    started.push(child.pid!);
    return child;
  };
  // An owned process in a different group, and a bystander with the marker only in its arguments.
  const marked = start(["-e", idle], { PATTY_RUN_ID: marker }, true);
  const bystander = start(["-e", idle, `PATTY_RUN_ID=${marker}`]);
  // Model a reused group: the leader exits, leaving two unmarked members in its group.
  const leader = start(["-e", `
    const { spawn } = require("node:child_process");
    console.log(JSON.stringify([1, 2].map(() => spawn(process.execPath, ["-e", ${JSON.stringify(idle)}], { stdio: "ignore", env: {} }).pid)));
    ${idle}`], {}, true);
  const orphans = JSON.parse(await new Promise<string>(resolve => leader.stdout!.once("data", chunk => resolve(String(chunk))))) as number[];
  started.push(...orphans);

  const table = await until(async () => {
    const procs = await listProcesses();
    return [marked.pid, bystander.pid, leader.pid, ...orphans].every(pid => procs.some(proc => proc.pid === pid)) ? procs : undefined;
  });
  const owned = newOwned();
  remember(owned, table!.filter(proc => proc.pid === orphans[0]));
  assert.deepEqual([...owned.groups], [leader.pid]);
  const groupOnly = newOwned([], owned.groups);
  leader.kill("SIGKILL");
  await until(() => !alive(leader.pid!));

  for (let poll = 0; poll < 3; poll++) {
    const found = await runProcesses(groupOnly, marker);
    assert.deepEqual(found.map(proc => proc.pid), [marked.pid], "only the marked process is owned after each poll");
    remember(groupOnly, found);
  }

  // On restart, the legacy cutoff covers the members' start times but must not authorize signals to them.
  const config = await setup(t);
  const stateFile = join(config.dataDir, "pi-run.json");
  const workspace = join(config.runsDir, marker);
  const logDir = join(config.dataDir, "logs/runs", marker);
  await mkdir(workspace, { recursive: true });
  await mkdir(logDir, { recursive: true });
  await writeFile(stateFile, JSON.stringify({
    runId: marker, conversationId: 1, taskId: 101, pr: false, startedAt: "", workspace, logDir,
    procs: [], groups: [...owned.groups], asOf: Date.now(),
  }));
  t.mock.method(console, "error", () => {});
  const runs = await openPiRuns(config);
  assert.ok(orphans.every(alive), "the unverified members are not signalled");
  await until(() => !alive(marked.pid!));
  assert.ok(existsSync(workspace), "ambiguity leaves the workspace intact");
  assert.equal(JSON.parse(await readFile(stateFile, "utf8")).asOf, 0, "the retained record still has the legacy field");
  await assert.rejects(runs.run(request({ pr: false })), /could not be cleaned up after a restart:[^]*could not be told from the run's/);
  await scenario(config, [assistant(report({ issue: null, pr: null })), settled]);
  assert.equal((await runs.run(request({ conversationId: 2, taskId: 102, pr: false }))).status, "completed");

  // A stop saves what it learns of the tree before it signals anything.
  const learning = newOwned();
  let recorded: number[] = [];
  await stopRun(learning, "no-such-run", undefined, 0, undefined, async () => { recorded = [...learning.procs.keys()]; });
  assert.deepEqual(recorded, []);
  const fresh = start(["-e", idle], { PATTY_RUN_ID: `${marker}-b` }, true);
  await until(async () => (await listProcesses()).some(proc => proc.pid === fresh.pid));
  let aliveWhenRecorded = false;
  assert.deepEqual(await stopRun(learning, `${marker}-b`, undefined, 0, undefined, async () => {
    recorded = [...learning.groups];
    aliveWhenRecorded = alive(fresh.pid!);
  }), []);
  assert.deepEqual(recorded, [fresh.pid]);
  assert.ok(aliveWhenRecorded);

  // One member's live PID/start match identifies both, even though the group leader and the marker are gone.
  assert.deepEqual(new Set((await runProcesses(owned, marker)).map(proc => proc.pid)), new Set(orphans));
  assert.deepEqual(await stopRun(owned, marker, undefined, 0), []);
  await until(() => orphans.every(pid => !alive(pid)));
  assert.ok(alive(bystander.pid!));
  // A group with no member left is forgotten, so its ID cannot be matched later.
  await runProcesses(owned, marker);
  assert.deepEqual([...owned.groups], []);
});
