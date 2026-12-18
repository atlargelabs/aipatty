import { awaitWithContext, BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type FauxResponseFactory, type JsonObject } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { startApi } from "../src/api.ts";
import { DelegationDoc, delegationRecord, delegationRequestPrefix, recentDelegationLimit } from "../src/delegations.ts";
import { openHost, type AgentHost } from "../src/host.ts";
import { openModels } from "../src/models.ts";
import { messageText } from "../src/protocol.ts";
import { peerEntryKind, type Delegation } from "../src/web/shared.ts";
import { connect, fauxConfig, fixture, realConfig, until } from "./helpers.ts";

const health = { ok: true as const, commit: "test", startedAt: "now", version: "0" };
const noResponse = new Promise<never>(() => {});
const success = { status: "completed", summary: "Two useful points from the synthetic source.", links: ["https://source.invalid/report", `/pages/${"a".repeat(32)}/`],
  remaining: ["One source could not be checked."] } satisfies JsonObject;
const cases = ["Sample notes", "Sample survey", "Sample ledger", "Sample records"];

async function conversation(host: AgentHost, id: number | "root") {
  const found = await host.conversation(String(id));
  assert.ok(found);
  return found;
}

async function toolResult(target: Conversation, id: string) {
  const result = (await target.entries({}, 50, undefined, ctx)).items.flatMap(entry => entry.model ?? [])
    .find(message => message.role === "toolResult" && message.toolCallId === id);
  assert.ok(result?.role === "toolResult", `Missing result for ${id}`);
  return result;
}

test("parallel branch research returns four outcomes to the parent's stream without another parent turn or search retries", { timeout: 30_000 }, async t => {
  const config = realConfig(await fixture(t));
  await writeFile(config.authFile, JSON.stringify({ openai: {
    type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 3_600_000,
  } }));
  const models = await openModels(config);
  const faux = fauxProvider({ provider: "openai", api: "openai-responses" });
  t.mock.method(models, "streamSimple", faux.provider.streamSimple);
  const rawFetch = globalThis.fetch;
  const active = new Map<string, () => void>();
  const queries: string[] = [];
  let peak = 0;
  const allowBusyToFinish = Promise.withResolvers<void>();
  const busyStarted = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.startsWith("http://127.0.0.1:")) return rawFetch(url, init);
    assert.equal(url, "https://api.openai.com/v1/responses");
    const query = JSON.parse(String(init?.body)).input[0].content[0].text;
    const release = Promise.withResolvers<void>();
    queries.push(query);
    active.set(query, release.resolve);
    peak = Math.max(peak, active.size);
    try {
      await awaitWithContext(release.promise, { ...ctx, abortSignal: init?.signal ?? undefined });
      return new Response('data: {"type":"response.web_search_call.completed"}\n\ndata: {"type":"response.completed","response":{"output_text":"Fixture evidence"}}\n\n');
    } finally { active.delete(query); }
  });
  let host = await openHost(config, { models });
  t.after(() => host.close());
  const api = await startApi(host, health, 0);
  t.after(() => api.close());
  const base = `http://127.0.0.1:${api.port}`;
  const root = await conversation(host, "root");
  const existing = await conversation(host, (await host.newBranch("Existing survey desk")).id);
  const busy = await conversation(host, (await host.newBranch("Busy records desk")).id);
  const stream = connect(t, base);
  await stream.opened;
  await until(stream.state);
  let parentRequests = 0;
  let successId = "";
  const capture: FauxResponseFactory = async ({ messages }, options) => {
    const identity = messages.flatMap(message => message.role === "system" ? [message.sections?.["branch-identity"]] : []).find(Boolean);
    assert.equal(typeof identity, "string");
    const actor = JSON.parse(identity!.split(" (JSON): ")[1].split("\n")[0]).branch;
    if (actor === root.id) parentRequests++;
    const last = messages.at(-1)!;
    const user = messageText(messages.findLast(message => message.role === "user")!);
    if (last.role === "user" && user === "Park existing work") {
      busyStarted.resolve();
      await awaitWithContext(allowBusyToFinish.promise, { ...ctx, abortSignal: options?.signal });
      return fauxAssistantMessage("The existing turn finished.");
    }
    if (last.role === "user" && user === "Start four research tasks") {
      return fauxAssistantMessage([
        fauxToolCall("fork_branch", { title: "Notes fork", message: cases[0], returnResult: true }),
        fauxToolCall("send_to_branch", { branch: existing.id, message: cases[1], returnResult: true }),
        fauxToolCall("new_branch", { title: "Ledger desk", message: cases[2], returnResult: true }),
        fauxToolCall("send_to_branch", { branch: busy.id, message: cases[3], returnResult: true }),
      ], { stopReason: "toolUse" });
    }
    if (last.role === "user" && (user === "Repeat report" || user === "Change report")) {
      return fauxAssistantMessage(fauxToolCall("report_delegation", { id: successId,
        result: user === "Repeat report" ? success : { ...success, summary: "Change the result." },
      }, { id: user === "Repeat report" ? "repeat-report" : "change-report" }), { stopReason: "toolUse" });
    }
    if (user.startsWith("Branch peer message (JSON):\n")) {
      const input = JSON.parse(user.split("\n")[1]);
      assert.equal(input.sourceBranch, root.id);
      assert.ok(input.delegationId);
      if (last.role === "user") return fauxAssistantMessage(fauxToolCall("web_search", { query: input.body }), { stopReason: "toolUse" });
      if (last.role === "toolResult" && last.toolName === "web_search") {
        assert.equal(last.isError, false, messageText(last));
        assert.match(messageText(last), /Fixture evidence/);
        const index = cases.indexOf(input.body);
        const result: JsonObject = index === 0 ? success : index === 1 ? { status: "blocked", reason: "Need a missing sample table." }
          : index === 2 ? { status: "failed", reason: "The source was not sufficient." } : { status: "completed", summary: "Late result after cancellation." };
        assert.ok(getCurrentTools(messages).some(tool => tool.name === "report_delegation"));
        return fauxAssistantMessage(fauxToolCall("report_delegation", { id: input.delegationId, result }, { id: `report-${index}` }), { stopReason: "toolUse" });
      }
    }
    return fauxAssistantMessage("Fixture turn done.");
  };
  faux.setResponses(Array.from({ length: 64 }, () => capture));
  await host.submit(busy, { type: "input", content: "Park existing work" });
  await busyStarted.promise;
  const assignment = await host.submit(root, { type: "input", content: "Start four research tasks" });
  assert.equal((await assignment.wait(ctx)).status, "done");
  await root.waitForIdle(ctx);
  const requestsAtIdle = parentRequests;
  const cards = () => stream.frames.findLast(frame => frame.type === "delegations")?.tasks ?? [];
  const initial = await until(cards, tasks => tasks.length === 4 && tasks.filter(task => task.status === "running").length === 3);
  const cancelled = initial.find(task => task.delegate === busy.id)!;
  assert.equal(cancelled.status, "queued");
  assert.equal((await fetch(`${base}/api/conversations/${busy.id}/delegations/${cancelled.id}`, { method: "DELETE" })).status, 404);
  const cancellation = await fetch(`${base}/api/conversations/root/delegations/${cancelled.id}`, { method: "DELETE" });
  assert.equal(cancellation.status, 200);
  const cancelledCard = await cancellation.json() as Delegation;
  assert.equal(cancelledCard.status, "cancelled");
  assert.match(cancelledCard.status === "cancelled" ? cancelledCard.reason : "", /tracking only.*not stopped/);
  allowBusyToFinish.resolve();

  // Release the two active requests, then the two that queued behind them, without replay or transcript reads.
  await until(() => active.size === 2);
  for (let i = 0; i < 4; i++) {
    const release = await until(() => active.get(queries[i]));
    release!();
  }
  const final = await until(cards, tasks => ["completed", "blocked", "failed", "cancelled"].every(status => tasks.some(job => job.status === status)));
  const find = (prompt: string) => final.find(job => job.prompt === prompt)!;
  const completed = find(cases[0]);
  successId = completed.id;
  assert.deepEqual(completed, { ...initial.find(task => task.id === successId), ...success });
  assert.deepEqual(find(cases[1]), { ...initial.find(task => task.prompt === cases[1]), status: "blocked", reason: "Need a missing sample table." });
  assert.deepEqual(find(cases[2]), { ...initial.find(task => task.prompt === cases[2]), status: "failed", reason: "The source was not sufficient." });
  assert.deepEqual(find(cases[3]), cancelledCard);
  assert.deepEqual([...queries].sort(), [...cases].sort());
  assert.equal(peak, 2);
  await busy.waitForIdle(ctx);
  assert.equal((await toolResult(busy, "report-3")).isError, true, "cancelled tracking cannot be overwritten by late work");
  assert.equal(parentRequests, requestsAtIdle);
  assert.equal(stream.state()?.busy, false);
  assert.ok(!stream.state()?.entries.some(entry => entry.kind === peerEntryKind), "results must not become parent inputs");
  assert.equal((await fetch(`${base}/api/conversations/${busy.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: "Spoofed", requestId: delegationRequestPrefix + cancelled.id }) })).status, 400);
  assert.deepEqual(await (await fetch(`${base}/api/conversations/root/delegations`)).json(), { tasks: final });

  stream.ws.terminate();
  await api.close();
  await host.close();
  host = await openHost(config, { models });
  const reopenedApi = await startApi(host, health, 0);
  t.after(() => reopenedApi.close());
  const reopened = connect(t, `http://127.0.0.1:${reopenedApi.port}`);
  const original = await until(() => reopened.frames.find(frame => frame.type === "delegations"));
  assert.deepEqual(original?.tasks, final);
  const runReport = async (branch: number, content: string, callId: string) => {
    const target = await conversation(host, branch);
    const run = await host.submit(target, { type: "input", content });
    assert.equal((await run.wait(ctx)).status, "done");
    return toolResult(target, callId);
  };
  assert.equal((await runReport(busy.id, "Repeat report", "repeat-report")).isError, true, "another branch cannot report this delegation");
  assert.equal((await runReport(completed.delegate, "Repeat report", "repeat-report")).isError, false);
  assert.equal((await runReport(completed.delegate, "Change report", "change-report")).isError, true);
  assert.deepEqual(await host.listDelegations(await conversation(host, "root")), final);
  assert.equal(reopened.frames.filter(frame => frame.type === "delegations").length, 1, "idempotent report emits no new task card");
  assert.equal(parentRequests, requestsAtIdle);
  assert.equal(queries.length, 4);
});

test("the parent stream bounds finished history while retaining active work and by-ID lookup", async t => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([(_request, options) => awaitWithContext(noResponse, { ...ctx, abortSignal: options?.signal })]);
  const host = await openHost(fauxConfig(await fixture(t)), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = await conversation(host, "root");
  const child = await conversation(host, (await host.newBranch("Fixture delegate")).id);
  const active = await host.delegate(root.id, child.id, "Stay active");
  await root.commit(async tx => {
    const doc = await tx.doc(DelegationDoc, root.id);
    for (let i = 1; i <= recentDelegationLimit + 1; i++) {
      const id = `${root.id}-${i}`;
      doc.tasks[id] = { ...delegationRecord(id, child.id, `Earlier task ${i}`), touchedAt: i, outcome: { status: "completed", summary: "Done" } };
    }
  }, ctx);
  const base = `http://127.0.0.1:${api.port}`;
  const stream = connect(t, base);
  const frame = await until(() => stream.frames.find(frame => frame.type === "delegations"));
  assert.equal(frame?.tasks.filter(task => task.status === "completed").length, recentDelegationLimit);
  assert.ok(frame?.tasks.some(task => task.id === active.id && task.status === "running"));
  assert.ok(!frame?.tasks.some(task => task.id === `${root.id}-1`));
  const earlier = await fetch(`${base}/api/conversations/root/delegations/${root.id}-1`);
  assert.equal(earlier.status, 200);
  assert.equal((await earlier.json() as Delegation).prompt, "Earlier task 1");
});

for (const action of ["restart", "abort", "cancel"] as const) {
  test(`pending branch birth after ${action} reuses its ID and reflects whether work was sent`, { timeout: 20_000 }, async t => {
    const config = fauxConfig(await fixture(t));
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage(fauxToolCall("new_branch", { title: "Pending branch", message: "Pending work", returnResult: true }),
      { stopReason: "toolUse" }), ...Array.from({ length: 10 }, () => fauxAssistantMessage("No explicit result"))]);
    let host = await openHost(config, { models });
    t.after(() => host.close());
    const root = await conversation(host, "root");
    const create = host.createToolBranch.bind(host);
    const born = Promise.withResolvers<void>();
    t.mock.method(host, "createToolBranch", async (...args: Parameters<typeof create>) => {
      await create(...args);
      born.resolve();
      return awaitWithContext(noResponse, args[2]);
    });
    await host.submit(root, { type: "input", content: "Create a delegation." });
    await born.promise;
    const [pending] = await host.listDelegations(root);
    assert.equal(pending.status, "pending");
    if (action === "cancel") assert.equal((await host.cancelDelegation(root.id, pending.id)).status, "cancelled");
    if (action === "abort") {
      const api = await startApi(host, health, 0);
      t.after(() => api.close());
      const stream = connect(t, `http://127.0.0.1:${api.port}`);
      await until(() => stream.frames.some(frame => frame.type === "delegations" && frame.tasks[0]?.status === "pending"));
      await host.abort(root);
      await until(() => stream.frames.some(frame => frame.type === "delegations" && frame.tasks[0]?.status === "failed"));
      stream.ws.terminate();
      await api.close();
    }
    await host.close();
    host = await openHost(config, { models });
    const parent = await conversation(host, "root");
    const child = await conversation(host, pending.delegate);
    await parent.waitForIdle(ctx);
    await child.waitForIdle(ctx);
    const [task, extra] = await host.listDelegations(parent);
    assert.equal(extra, undefined);
    assert.equal(task.id, pending.id);
    assert.equal(task.delegate, pending.delegate);
    assert.equal(task.status, action === "cancel" ? "cancelled" : "failed");
    assert.ok("reason" in task && task.reason);
    assert.match(task.reason, action === "restart" ? /without an explicit result/ : /No work was sent/);
    assert.equal((await child.entries({}, 50, undefined, ctx)).items.filter(entry => entry.kind === peerEntryKind).length, action === "restart" ? 1 : 0);
    assert.deepEqual(await host.listDelegations(child), []);
  });
}
