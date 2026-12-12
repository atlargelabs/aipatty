import { BACKGROUND_CONTEXT as ctx, withCancel } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type JsonObject, type Tool } from "@earendil-works/pi-ai";
import { UsageDoc } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { startApi } from "../src/api.ts";
import type { BranchInfo, SearchMatch } from "../src/branches.ts";
import { openHost, type AgentHost } from "../src/host.ts";
import { pageModules } from "../src/page.ts";
import { pagesPath, pagesPreviewScript } from "../src/pages/shared.ts";
import { forkPromptEntryKind, messageText, type ConversationPage } from "../src/protocol.ts";
import { selfCheck } from "../src/upgrade.ts";
import { scheduledEntryKind } from "../src/web/shared.ts";
import { fixtureApp } from "./fixtures/app.ts";
import { checkout, fauxConfig, fixture, realConfig, until } from "./helpers.ts";

const health = { ok: true as const, commit: "test", startedAt: "now", version: "0" };
const exec = promisify(execFile);

async function server(t: TestContext, dir?: string, options?: Parameters<typeof openHost>[1]) {
  const host = await openHost(fauxConfig(dir ?? await fixture(t)), options);
  const api = await startApi(host, health, 0);
  const close = async () => { await api.close(); await host.close(); };
  t.after(close);
  const base = `http://127.0.0.1:${api.port}`;
  const call = async <T = unknown>(path: string, method = "GET", body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(base + path, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as T };
  };
  const cli = (...args: string[]) => exec(process.execPath, ["src/cli.ts", "--port", String(api.port), ...args], { cwd: checkout, env: {} });
  return { host, base, call, cli, close };
}

/** Send and wait for the answer. */
async function say(host: AgentHost, id: string, content: string): Promise<void> {
  const conversation = (await host.conversation(id))!;
  const result = await (await host.submit(conversation, { type: "input", content })).wait(ctx);
  assert.equal(result.status, "done", JSON.stringify(result));
}

async function texts(host: AgentHost, id: string): Promise<string[]> {
  const { items } = await (await host.conversation(id))!.entries({}, 100, undefined, ctx);
  return items.toReversed().flatMap(entry => (entry.model ?? []).map(messageText).filter(Boolean));
}

test("a fork shares history to the fork point, then diverges", async t => {
  const { host, call } = await server(t);
  await say(host, "root", "one");
  await say(host, "root", "two");
  const root = (await host.conversation("root"))!;
  const firstAnswer = (await root.entries({}, 100, undefined, ctx)).items
    .find(entry => entry.model?.some(message => messageText(message) === "Faux reply: one"))!;

  const latest = await call<BranchInfo>("/api/conversations/root/fork", "POST", { title: "  Side   quest " });
  assert.equal(latest.status, 201);
  assert.equal(latest.body.title, "Side quest");
  assert.deepEqual(latest.body.model, { provider: "faux", modelId: "faux-1" });
  const early = await call<BranchInfo>("/api/conversations/root/fork", "POST", { title: "Early", at: firstAnswer.id });
  assert.equal(early.status, 201);
  assert.deepEqual(early.body.parent, { id: root.id, at: firstAnswer.id });

  await say(host, String(latest.body.id), "three");
  assert.deepEqual(await texts(host, String(latest.body.id)), [
    "one", "Faux reply: one", "two", "Faux reply: two", "three", "Faux reply: three",
  ]);
  assert.deepEqual(await texts(host, String(early.body.id)), ["one", "Faux reply: one"]);
  assert.ok(!(await texts(host, "root")).includes("three"), "the parent does not see the fork's turns");

  // A fork of a fork, and the list in creation order with the root titled "Main".
  const nested = await call<BranchInfo>(`/api/conversations/${latest.body.id}/fork`, "POST", { title: "Deeper" });
  const { body } = await call<{ branches: BranchInfo[]; totalCost: number }>("/api/branches");
  assert.deepEqual(body.branches.map(branch => branch.title), ["Main", "Side quest", "Early", "Deeper"]);
  assert.equal(body.branches[3].parent?.id, latest.body.id);
  assert.equal(nested.body.parent?.id, latest.body.id);

  const renamed = await call<BranchInfo>(`/api/conversations/${early.body.id}/title`, "PUT", { title: "Renamed" });
  assert.equal(renamed.body.title, "Renamed");
  assert.equal((await call("/api/conversations/root/fork", "POST", { title: "" })).status, 400);
  assert.equal((await call("/api/conversations/root/fork", "POST", { title: "x".repeat(101) })).status, 400);
  assert.equal((await call("/api/conversations/root/fork", "POST", { title: "bad\u0007" })).status, 400);
  assert.equal((await call("/api/conversations/root/fork", "POST", { title: "Missing", at: 99_999 })).status, 400);
  assert.equal((await call("/api/conversations/999/fork", "POST", { title: "x" })).status, 404);
});

test("the branch list finds the latest own message behind non-message entries", async t => {
  const { host, call } = await server(t);
  const root = (await host.conversation("root"))!;
  await say(host, "root", "a real turn");
  const { items: [answer] } = await root.entries({}, 1, undefined, ctx);
  const side = await host.fork(root, { title: "Inherited history" });
  const fork = (await host.conversation(String(side.id)))!;
  await root.commit(async tx => {
    for (let i = 0; i < 52; i++) await tx.appendEntry(root.id, { kind: "fixture.progress", data: { step: i } });
  }, ctx);
  const toolCall = fauxToolCall("fixture", {});
  await fork.commit(async tx => {
    const timestamp = Date.now();
    await tx.appendEntry(fork.id, { kind: "pi.compaction", model: [{ role: "user", content: "A summary", timestamp }] });
    await tx.appendEntry(fork.id, { kind: "pi.system", model: [{ role: "system", content: "A changed prompt", timestamp }] });
    await tx.appendEntry(fork.id, { kind: "pi.assistant", model: [fauxAssistantMessage(toolCall, { stopReason: "toolUse" })] });
  }, ctx);
  const messages = async () => (await call<{ branches: BranchInfo[] }>("/api/branches")).body.branches
    .map(branch => branch.latestMessageId);
  assert.deepEqual(await messages(), [answer.id, null]);
  const next = await fork.commit(tx => tx.appendEntry(fork.id, { kind: "pi.assistant", model: [
    fauxAssistantMessage([{ type: "text", text: "An own answer" }, toolCall], { stopReason: "toolUse" }),
  ] }), ctx);
  await fork.commit(tx => tx.appendEntry(fork.id, { kind: "fixture.progress", data: { step: 53 } }), ctx);
  assert.deepEqual(await messages(), [answer.id, next.id]);
  assert.deepEqual(await messages(), [answer.id, next.id]);
});

test("POST /api/branches starts blank with server defaults, unlike a fork", async t => {
  const { host, call } = await server(t, undefined, { apps: [fixtureApp("alpha")] });
  await say(host, "root", "not inherited");
  const root = (await host.conversation("root"))!;
  await call("/api/conversations/root/messages", "POST", { content: "/connect alpha" });
  const savedModel = { provider: "missing", modelId: "not-the-default" };
  await root.configure({ model: savedModel, thinkingLevel: "low" }, ctx);

  const fork = (await call<BranchInfo>("/api/conversations/root/fork", "POST", { title: "Same title" })).body;
  assert.equal(fork.parent?.id, root.id);
  assert.equal(fork.thinking, "low");
  assert.deepEqual(fork.model, savedModel);
  assert.deepEqual(await host.branchApps((await host.conversation(String(fork.id)))!), ["alpha"]);
  assert.deepEqual(await texts(host, String(fork.id)), ["not inherited", "Faux reply: not inherited"]);

  const created = await call<BranchInfo>("/api/branches", "POST", { title: "  Same   title  " });
  assert.equal(created.status, 201);
  const fresh = created.body;
  assert.equal(fresh.title, fork.title);
  assert.notEqual(fresh.id, fork.id);
  assert.equal(fresh.parent, null);
  assert.equal(fresh.thinking, "high");
  assert.deepEqual(fresh.model, { provider: "faux", modelId: "faux-1" });
  assert.deepEqual(await host.branchApps((await host.conversation(String(fresh.id)))!), []);
  const page = await call<ConversationPage>(`/api/conversations/${fresh.id}`);
  assert.deepEqual(page.body.entries, []);
  for (const title of [undefined, 42, "  ", "x".repeat(101)]) {
    assert.equal((await call("/api/branches", "POST", { title })).status, 400);
  }
});

test("archive hides a branch durably without touching history, spend, or parked and queued work", { timeout: 20_000 }, async t => {
  const dir = await fixture(t);
  const parked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("prefix answer"), async () => {
    parked.resolve();
    await release.promise;
    return fauxAssistantMessage("finished parked work");
  }, fauxAssistantMessage("finished queued work")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const { host, call, close } = await server(t, dir, { models });
  await say(host, "root", "prefix");
  const root = (await host.conversation("root"))!;
  const { id } = await host.fork(root, { title: "Hide this branch" });
  const branch = (await host.conversation(String(id)))!;
  const child = await host.fork(branch, { title: "Still listed" });
  const archive = `/api/conversations/${id}/archive`;
  await branch.commit(async tx => {
    (await tx.doc(UsageDoc, branch.id)).models.test = {
      ...fauxAssistantMessage("").usage, cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
    };
  }, ctx);
  assert.equal((await host.branches()).totalCost, 1);

  const active = await host.submit(branch, { type: "input", content: "park this work" });
  await parked.promise;
  const queued = await host.submit(branch, { type: "input", content: "queued work" });
  // New is also independent of a busy branch with history.
  const fresh = await call<BranchInfo>("/api/branches", "POST", { title: "While busy" });
  assert.equal(fresh.status, 201);
  assert.equal(fresh.body.parent, null);
  assert.deepEqual((await call<ConversationPage>(`/api/conversations/${fresh.body.id}`)).body.entries, []);
  assert.equal((await call(archive)).status, 405);
  assert.equal((await call(archive, "POST")).status, 200);
  assert.equal((await call(archive, "POST")).status, 200);
  assert.equal((await call(`/api/conversations/${root.id}/archive`, "POST")).status, 400);
  assert.equal((await call<ConversationPage>(`/api/conversations/${id}`)).body.busy, true);
  await assert.rejects(host.reserveUpgrade(), /Wait for every branch/);
  const listed = await call<{ branches: BranchInfo[]; totalCost: number }>("/api/branches");
  assert.deepEqual(listed.body.branches.map(branch => branch.id), [root.id, child.id, fresh.body.id]);
  assert.equal(listed.body.totalCost, 1);

  release.resolve();
  for (const work of [active, queued]) assert.equal((await work.wait(ctx)).status, "done");
  const after = (await call<BranchInfo>(`/api/conversations/${id}/fork`, "POST", { title: "Fork after archive", at: child.parent!.at })).body;
  assert.deepEqual(after.parent, child.parent);
  await close();

  const reopened = await server(t, dir);
  const listing = await reopened.host.branches();
  assert.deepEqual(listing.branches.map(branch => branch.id), [root.id, child.id, fresh.body.id, after.id]);
  assert.equal(listing.totalCost, 1);
  const saved = await reopened.call<ConversationPage & { branch: BranchInfo }>(`/api/conversations/${id}`);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.branch.title, "Hide this branch");
  assert.deepEqual(await texts(reopened.host, String(id)), [
    "prefix", "prefix answer", "park this work", "finished parked work", "queued work", "finished queued work",
  ]);
  for (const fork of [child, after]) assert.deepEqual(await texts(reopened.host, String(fork.id)), ["prefix", "prefix answer"]);
  const open = t.mock.method(reopened.host, "conversation");
  await selfCheck(reopened.host, fauxConfig(dir));
  assert.ok(open.mock.calls.some(call => call.arguments[0] === String(id)), "startup still checks archived branches");
});

async function archiveFixture(t: TestContext) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const { host, call } = await server(t, undefined, { models });
  async function turn(branch: string, name: string, args: Parameters<typeof fauxToolCall>[1]) {
    const invocation = fauxToolCall(name, args);
    let offered: Tool[] = [];
    faux.setResponses([request => {
      offered = getCurrentTools(request.messages);
      return fauxAssistantMessage(invocation, { stopReason: "toolUse" });
    }, fauxAssistantMessage("Done.")]);
    await say(host, branch, `Test ${name}`);
    const conversation = (await host.conversation(branch))!;
    const result = (await conversation.entries({}, 10, undefined, ctx)).items.flatMap(entry => entry.model ?? [])
      .find(message => message.role === "toolResult" && message.toolCallId === invocation.id);
    assert.ok(result?.role === "toolResult");
    return { result, offered };
  }
  return { host, faux, turn, call };
}

test("archive_branches reports a mixed batch, keeps blocked work and schedules, and preserves forks and history", { timeout: 20_000 }, async t => {
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const { host, faux, turn, call } = await archiveFixture(t);
  const root = (await host.conversation("root"))!;
  const caller = String((await host.newBranch("Caller")).id);
  const create = async (title: string) => (await host.conversation(String((await host.newBranch(title)).id)))!;
  const source = await create("Archive this branch");
  faux.setResponses([fauxAssistantMessage("History to retain")]);
  await say(host, String(source.id), "Keep this prompt");
  await source.commit(async tx => {
    (await tx.doc(UsageDoc, source.id)).models.test = {
      ...fauxAssistantMessage("").usage, cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
    };
  }, ctx);
  const child = await host.fork(source, { title: "Keep this fork listed" });
  const other = await create("Also archive this branch");
  const busy = await create("Busy with a follow-up");
  const scheduled = await create("Has a pending schedule");
  const schedule = await turn(String(scheduled.id), "schedule_prompt", {
    content: "Keep this scheduled prompt", time: { kind: "relative", minutes: 60 },
  });
  assert.ok(!schedule.result.isError, messageText(schedule.result));
  const pending = (await host.listSchedules(scheduled)).jobs;
  assert.deepEqual(pending.map(job => job.status), ["pending"]);

  const parked = Promise.withResolvers<void>();
  faux.setResponses([async () => {
    parked.resolve();
    await release.promise;
    return fauxAssistantMessage("Finished active work");
  }]);
  const active = await host.submit(busy, { type: "input", content: "Stay parked" });
  await parked.promise;
  const followUp = await host.submit(busy, { type: "input", content: "Stay queued" });

  const unknown = Number.MAX_SAFE_INTEGER;
  const { result, offered } = await turn(caller, "archive_branches", {
    ids: [root.id, source.id, Number(caller), unknown, busy.id, scheduled.id, other.id, source.id],
  });
  const declaration = offered.find(tool => tool.name === "archive_branches");
  assert.match(declaration?.description ?? "", /list_branches.*explicit.*pending schedules.*do not work around/s);
  assert.ok(!result.isError, messageText(result));
  const lines = messageText(result).split("\n");
  assert.deepEqual(lines.map(line => line.split(" — ")[0]), [
    `${root.id}: refused`, `${source.id}: archived`, `${caller}: refused`, `${unknown}: refused`,
    `${busy.id}: refused`, `${scheduled.id}: refused`, `${other.id}: archived`, `${source.id}: already_archived`,
  ]);
  for (const [index, reason] of [[0, /root/], [2, /calling branch/], [3, /No conversation branch/],
    [4, /busy.*queued work/], [5, /pending schedules/]] as const) assert.match(lines[index], reason);

  const listing = await call<{ branches: BranchInfo[]; totalCost: number }>("/api/branches");
  assert.deepEqual(listing.body.branches.map(branch => branch.id), [root.id, Number(caller), child.id, busy.id, scheduled.id]);
  assert.equal(listing.body.totalCost, 1);
  assert.deepEqual(listing.body.branches.find(branch => branch.id === child.id)?.parent, child.parent);
  assert.equal((await call(`/api/conversations/${source.id}`)).status, 200);
  for (const id of [source.id, child.id]) assert.deepEqual(await texts(host, String(id)), ["Keep this prompt", "History to retain"]);
  assert.deepEqual((await host.listSchedules(scheduled)).jobs, pending);
  assert.equal((await host.harness.inspect(ctx)).submissions.find(item => item.id === followUp.id)?.status, "queued");

  faux.setResponses([fauxAssistantMessage("Finished queued work")]);
  release.resolve();
  for (const work of [active, followUp]) assert.equal((await work.wait(ctx)).status, "done");
  await busy.waitForIdle(ctx);
  assert.deepEqual(await texts(host, String(busy.id)), ["Stay parked", "Finished active work", "Stay queued", "Finished queued work"]);
  await host.cancelSchedule(scheduled, pending[0].id);
  const retry = await turn(caller, "archive_branches", { ids: [source.id, busy.id, scheduled.id] });
  assert.equal(messageText(retry.result), `${source.id}: already_archived\n${busy.id}: archived\n${scheduled.id}: archived`);
});

test("archive_branches validates the whole list and accepts the bounded batch in codemode", { timeout: 20_000 }, async t => {
  const { host, turn } = await archiveFixture(t);
  const ids: number[] = [];
  for (let i = 0; i < 20; i++) ids.push((await host.newBranch(`Archive candidate ${i}`)).id);
  const [first] = ids;
  const malformed: JsonObject[] = [{}, { ids: [] }, { ids: first }, { ids: [first, "*"] }, { ids: [first, String(first)] },
    { ids: [first, 0] }, { ids: [first, -1] }, { ids: [first, 1.5] }, { ids: [first, Number.MAX_SAFE_INTEGER + 1] },
    { ids: [...ids, first] }, { ids, descendants: true }];
  for (const args of malformed) {
    const { result } = await turn("root", "archive_branches", args);
    assert.ok(result.isError, `accepted ${JSON.stringify(args)}: ${messageText(result)}`);
  }
  const root = (await host.conversation("root"))!;
  const listed = async () => (await host.branches()).branches.map(branch => branch.id);
  assert.deepEqual(await listed(), [root.id, ...ids]);

  const { result } = await turn("root", CODEMODE_TOOL_NAME, { code: `
    console.log(await api("archive_branches"));
    try { await tools.archive_branches({ ids: ${first} }); } catch (error) { console.log(String(error)); }
    const { outcomes } = await tools.archive_branches({ ids: ${JSON.stringify(ids)} });
    console.log("outcomes=" + JSON.stringify(outcomes));
  ` });
  assert.ok(!result.isError, messageText(result));
  assert.match(messageText(result), /list_branches.*explicit.*archive_branches\(/s);
  assert.match(messageText(result), /positive safe integer IDs/);
  const json = /^outcomes=(.*)$/m.exec(messageText(result));
  assert.ok(json, messageText(result));
  assert.deepEqual(JSON.parse(json[1]), ids.map(id => ({ id, status: "archived" })));
  assert.deepEqual(await listed(), [root.id]);
});

test("HTTP and read_branch page the same fork history without gaps or duplicates", { timeout: 30_000 }, async t => {
  const { host, call } = await server(t);
  await say(host, "root", "inherited");
  const root = (await host.conversation("root"))!;
  const fork = (await call<BranchInfo>("/api/conversations/root/fork", "POST", { title: "Paged fork" })).body;
  const id = String(fork.id);
  const target = (await host.conversation(id))!;
  assert.notEqual(target.id, root.id);
  await say(host, "root", "parent only"); // A gap in the global IDs, not part of the fork's history.
  await say(host, id, "local one");
  // Limits count raw entries, even when a page has no visible model messages.
  const silent = await target.commit(tx => tx.appendEntry(target.id, { kind: "test" }), ctx);
  await say(host, id, "local two");
  const all = (await target.entries({}, 100, undefined, ctx)).items.toReversed();
  assert.deepEqual(await texts(host, id), [
    "inherited", "Faux reply: inherited", "local one", "Faux reply: local one", "local two", "Faux reply: local two",
  ]);
  assert.ok(all.some(entry => entry.id === silent.id && !entry.model?.length));

  const read = async (limit: number, before?: number) => {
    // Run the real tool from a different branch so these calls cannot move the target's pages.
    await say(host, "root", `call read_branch ${JSON.stringify({ branch: fork.id, limit, before })}`);
    const recent = (await root.entries({}, 10, undefined, ctx)).items;
    const result = recent.flatMap(entry => entry.model ?? [])
      .find(message => message.role === "toolResult" && message.toolName === "read_branch");
    assert.ok(result?.role === "toolResult" && !result.isError);
    const output = messageText(result);
    const cursor = /^Older entries exist: continue with before=(\d+)\./.exec(output);
    const ids = [...output.matchAll(/^\[(\d+)\] /gm)].map(match => Number(match[1]));
    return { output, ids, before: cursor ? Number(cursor[1]) : null };
  };

  // Single entries exercise invisible pages; three entries span the fork boundary; a large page ends immediately.
  for (const limit of [1, 3, 50]) {
    let before: number | undefined;
    let end = all.length;
    let seen: number[] = [];
    do {
      const start = Math.max(0, end - limit);
      const expected = all.slice(start, end);
      const expectedBefore = start > 0 ? expected[0].id : null;
      const url = `/api/conversations/${id}?limit=${limit}${before === undefined ? "" : `&before=${before}`}`;
      const http = await call<ConversationPage>(url);
      assert.equal(http.status, 200);
      assert.deepEqual(http.body.entries.map(entry => entry.id), expected.map(entry => entry.id));
      assert.equal(http.body.before, expectedBefore);
      assert.ok(http.body.entries.every(entry => before === undefined || entry.id < before));

      const tool = await read(limit, before);
      const visible = expected.flatMap(entry => (entry.model ?? []).flatMap(message => {
        const body = messageText(message);
        return body ? [{ id: entry.id, line: `[${entry.id}] ${message.role}: ${body}` }] : [];
      }));
      assert.deepEqual(tool.ids, visible.map(message => message.id));
      assert.equal(tool.before, http.body.before);
      const lines = [
        ...(expectedBefore === null ? [] : [`Older entries exist: continue with before=${expectedBefore}.`]),
        ...visible.map(message => message.line),
      ];
      assert.equal(tool.output, lines.length ? lines.join("\n")
        : `Branch ${id} has no messages${before === undefined ? "" : " before that entry"}.`);
      seen = [...http.body.entries.map(entry => entry.id), ...seen];
      end = start;
      before = expectedBefore ?? undefined;
    } while (before !== undefined);
    assert.equal(end, 0);
    assert.deepEqual(seen, all.map(entry => entry.id));
    assert.equal(new Set(seen).size, seen.length);
  }

  const oldest = all[0].id;
  const empty = await call<ConversationPage>(`/api/conversations/${id}?limit=1&before=${oldest}`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.entries, []);
  assert.equal(empty.body.before, null);
  assert.deepEqual(await read(1, oldest), {
    output: `Branch ${id} has no messages before that entry.`, ids: [], before: null,
  });
  assert.deepEqual((await target.entries({}, 100, undefined, ctx)).items.toReversed(), all);
});

test("fork points reject incomplete multi-call exchanges, including the latest entry", async t => {
  const { host, call } = await server(t);
  await say(host, "root", 'call list_branches {}');
  const root = (await host.conversation("root"))!;
  const history = (await root.entries({}, 100, undefined, ctx)).items;
  const assistant = history.flatMap(entry => entry.model ?? []).find(message => message.role === "assistant"
    && message.content.some(part => part.type === "toolCall"));
  const result = history.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult");
  assert.ok(assistant?.role === "assistant" && result?.role === "toolResult");
  const first = assistant.content.find(part => part.type === "toolCall")!;
  assert.ok(first.type === "toolCall");
  const callEntry = await root.commit(tx => tx.appendEntry(root.id, {
    kind: "test", model: [{ ...assistant, content: [first, { ...first, id: "second" }] }],
  }), ctx);
  const partial = await root.commit(tx => tx.appendEntry(root.id, {
    kind: "test", model: [result],
  }), ctx);
  for (const at of [callEntry.id, partial.id, undefined]) {
    const response = await call<{ error: string }>("/api/conversations/root/fork", "POST", { title: "unsafe", at });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /tool exchange is incomplete/);
  }
  const complete = await root.commit(tx => tx.appendEntry(root.id, {
    kind: "test", model: [{ ...result, toolCallId: "second" }],
  }), ctx);
  assert.equal((await call("/api/conversations/root/fork", "POST", { title: "safe", at: complete.id })).status, 201);
  await root.commit(tx => tx.appendEntry(root.id, { kind: "test", edits: [{ target: complete.id, action: "omit" }] }), ctx);
  assert.equal((await call("/api/conversations/root/fork", "POST", { title: "result omitted" })).status, 400);
  await root.commit(tx => tx.appendEntry(root.id, { kind: "test", head: "self" }), ctx);
  assert.equal((await call("/api/conversations/root/fork", "POST", { title: "after reset" })).status, 201);
});

test("forking a branch with no messages yet starts an empty branch", async t => {
  const { call } = await server(t);
  const created = await call<BranchInfo>("/api/conversations/root/fork", "POST", { title: "Fresh" });
  assert.equal(created.status, 201);
  assert.equal(created.body.parent, null);
  const page = await call<ConversationPage>(`/api/conversations/${created.body.id}`);
  assert.deepEqual(page.body.entries, []);
});

test("each branch keeps its own model and thinking level, and a busy branch refuses a switch", async t => {
  const { host, call } = await server(t);
  const fork = (await call<BranchInfo>("/api/conversations/root/fork", "POST", { title: "Fork" })).body;
  const set = await call<BranchInfo>(`/api/conversations/${fork.id}/thinking`, "PUT", { level: "low" });
  assert.equal(set.body.thinking, "low");
  assert.equal((await host.modelStatus()).thinking, "high", "the root keeps its own level");
  assert.equal((await call(`/api/conversations/${fork.id}/model`, "PUT", { modelId: "nope" })).status, 400);

  const branch = (await host.conversation(String(fork.id)))!;
  await host.submit(branch, { type: "input", content: "x".repeat(900) });
  await until(async () => (await host.branch(branch)).busy);
  const busy = await call<{ error: string }>(`/api/conversations/${fork.id}/model`, "PUT", { modelId: "faux-1" });
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /active work/);
  assert.ok(busy.body.error.includes(`'aipatty abort --branch ${fork.id}'`), busy.body.error);
  // The root is not busy, so its model can still change.
  assert.equal((await call("/api/model", "PUT", { modelId: "faux-1" })).status, 200);
  await call(`/api/conversations/${fork.id}/abort`, "POST");
});

test("search finds text in a branch, including what it inherited, newest first and paged", async t => {
  const { host, call } = await server(t);
  await say(host, "root", "the Apple tree");
  await say(host, "root", "an orange");
  await say(host, "root", "apple pie");
  const fork = (await call<BranchInfo>("/api/conversations/root/fork", "POST", { title: "Fork" })).body;
  await say(host, String(fork.id), "crab APPLE");

  type Result = { matches: { entryId: number; role: string; excerpt: string }[]; before: number | null };
  const all = await call<Result>(`/api/conversations/${fork.id}/search?q=apple`);
  assert.deepEqual(all.body.matches.map(match => match.excerpt), [
    "Faux reply: crab APPLE", "crab APPLE", "Faux reply: apple pie", "apple pie", "Faux reply: the Apple tree", "the Apple tree",
  ]);
  assert.equal(all.body.before, null);
  const first = await call<Result>(`/api/conversations/${fork.id}/search?q=apple&limit=2`);
  assert.equal(first.body.matches.length, 2);
  assert.ok(first.body.before !== null);
  const next = await call<Result>(`/api/conversations/${fork.id}/search?q=apple&limit=2&before=${first.body.before}`);
  assert.deepEqual(next.body.matches.map(match => match.excerpt), ["Faux reply: apple pie", "apple pie"]);
  const root = await call<Result>("/api/conversations/root/search?q=crab");
  assert.deepEqual(root.body.matches, []);
  assert.equal((await call("/api/conversations/root/search?q=")).status, 400);

  const long = `${"a".repeat(300)} needle ${"b".repeat(300)}`;
  await say(host, "root", long);
  const excerpt = (await call<Result>("/api/conversations/root/search?q=needle&limit=1")).body.matches[0].excerpt;
  assert.ok(excerpt.startsWith("…") && excerpt.endsWith("…") && excerpt.includes("needle") && excerpt.length < 200, excerpt);
});

test("the model's tree tools list, read, search, fork and set models", { timeout: 20_000 }, async t => {
  const { host, call, cli } = await server(t);
  await say(host, "root", "remember the walrus");
  await say(host, "root", "call list_branches {}");
  assert.match((await texts(host, "root")).at(-1)!, /Faux tool result: 1: Main \(faux\/faux-1, \$0\.00, busy\)  ← this branch\nTotal spend: \$0\.00/);

  const content = "look into walruses";
  const instruction = `call fork_branch ${JSON.stringify({ title: "Walrus research", message: content })}`;
  await say(host, "root", instruction);
  assert.match((await texts(host, "root")).at(-1)!, /Created branch (\d+), "Walrus research"\. It is working on the message\./);
  const { body } = await call<{ branches: BranchInfo[] }>("/api/branches");
  const created = body.branches.find(branch => branch.title === "Walrus research")!;
  assert.ok(created);
  const id = String(created.id);
  const reply = `Faux reply: ${content}`;
  // Faux echoes the last user-role message it receives, so this checks the model-facing input as well as admission.
  await until(async () => (await texts(host, id)).at(-1) === reply);
  // The new branch starts before the call that created it: that call has no result yet, and would read as a failed one.
  const inherited = (await (await host.conversation(id))!.context(ctx)).messages;
  assert.deepEqual(inherited.flatMap(message => message.role === "assistant"
    ? message.content.flatMap(content => content.type === "toolCall" ? [content.name] : []) : []), ["list_branches"]);
  assert.ok(!inherited.some(message => message.role === "toolResult" && message.isError), JSON.stringify(inherited));
  assert.deepEqual((await texts(host, id)).slice(-3), [instruction, content, reply]);
  const { body: { entries } } = await call<ConversationPage>(`/api/conversations/${id}`);
  const [forkPoint, seed, answer] = entries.slice(-3);
  assert.deepEqual(created.parent, { id: forkPoint.conversationId, at: forkPoint.id });
  assert.notEqual(forkPoint.conversationId, created.id);
  assert.equal(seed.conversationId, created.id);
  assert.equal(seed.kind, forkPromptEntryKind);
  assert.deepEqual(seed.model?.map(message => [message.role, messageText(message)]), [["user", content]]);
  const root = (await host.conversation("root"))!;
  assert.equal(forkPoint.conversationId, root.id);
  assert.ok(!(await root.entries({}, 100, undefined, ctx)).items.some(entry => entry.kind === forkPromptEntryKind));

  const line = `[${seed.id}] Assistant: ${content}`;
  const answerLine = `[${answer.id}] assistant: ${reply}`;
  await say(host, "root", `call read_branch {"branch":${id},"limit":2}`);
  const read = (await texts(host, "root")).at(-1)!;
  assert.match(read, /Older entries exist: continue with before=\d+\./);
  assert.deepEqual(read.split("\n").slice(-2), [line, answerLine]);

  await say(host, "root", `call read_branch {"branch":${id},"query":"WALRUS"}`);
  const search = (await texts(host, "root")).at(-1)!;
  assert.ok(search.includes(answerLine));
  assert.ok(search.includes(line));
  assert.ok((await cli("--branch", id, "log")).stdout.split("\n").includes(`Assistant: ${content}`));
  assert.equal((await cli("branches", "read", id, "--limit", "2")).stdout, `${line}\n${answerLine}\n`);
  assert.deepEqual((await cli("branches", "search", id, "WALRUSES")).stdout.split("\n").slice(0, 2), [answerLine, line]);
  const results = await call<{ matches: SearchMatch[] }>(`/api/conversations/${id}/search?q=walruses`);
  assert.deepEqual(results.body.matches.slice(0, 2), [
    { entryId: answer.id, role: "assistant", excerpt: reply },
    { entryId: seed.id, role: "user", label: "Assistant", excerpt: content },
  ]);
  await say(host, "root", 'call read_branch {"branch":999}');
  assert.match((await texts(host, "root")).at(-1)!, /No branch 999/);

  await say(host, "root", `call set_model {"modelId":"faux-1","branch":${id},"thinking":"minimal"}`);
  assert.match((await texts(host, "root")).at(-1)!, new RegExp(`Set branch ${id} to faux/faux-1 with thinking minimal\\.`));
  assert.equal((await host.modelStatus((await host.conversation(id))!)).thinking, "minimal");
  await say(host, "root", 'call set_model {"modelId":"nope"}');
  assert.match((await texts(host, "root")).at(-1)!, /Unknown model nope/);
});

test("fork_branch reports the committed branch ID when first message admission fails", async t => {
  const { host } = await server(t);
  const source = await host.fork((await host.conversation("root"))!, { title: "Offline" });
  const offline = (await host.conversation(String(source.id)))!;
  await offline.configure({ model: { provider: "missing", modelId: "offline" } }, ctx);
  await say(host, "root", `call fork_branch ${JSON.stringify({ from: source.id, title: "Child", message: "start" })}`);
  const { branches } = await host.branches();
  assert.equal(branches.length, 3);
  const child = branches.find(branch => branch.title === "Child")!;
  const reply = (await texts(host, "root")).at(-1)!;
  assert.ok(reply.includes(`Created branch ${child.id}, "Child". First message admission failed:`), reply);
  assert.match(reply, /missing\/offline.*unavailable/);
  assert.deepEqual(await texts(host, String(child.id)), []);
});

test("a call cancelled while it waits behind its branch's abort does nothing when its turn comes", async t => {
  const { host } = await server(t);
  const root = (await host.conversation("root"))!;
  await host.submit(root, { type: "input", content: "x".repeat(900) });
  await until(async () => (await host.branch(root)).busy);

  // The abort holds this branch's admission line until the turn has ended. The calls wait behind it,
  // and the abort can cancel their context while they wait.
  const { context, cancel } = withCancel(ctx);
  const aborting = host.abort(root);
  const queued = Promise.allSettled([
    host.submit(root, { type: "input", content: "too late" }, context),
    host.setModel({ provider: "faux", modelId: "faux-1" }, root, context),
    host.setThinking("low", root, context),
  ]);
  cancel();
  await aborting;
  assert.deepEqual((await queued).map(result => result.status), ["rejected", "rejected", "rejected"]);
  await root.waitForIdle(ctx);
  assert.ok(!(await texts(host, "root")).some(text => text.includes("too late")), "the cancelled message never started a turn");
  assert.equal((await host.modelStatus(root)).thinking, "high");

  // Without a cancelled context the same calls go through.
  await host.setThinking("low", root);
  assert.equal((await host.modelStatus(root)).thinking, "low");
  await say(host, "root", "in time");
});

test("fork cancellation during point lookup prevents creation", async t => {
  const { host } = await server(t);
  await say(host, "root", "hello");
  const root = (await host.conversation("root"))!;
  const { context, cancel } = withCancel(ctx);
  const entries = root.entries.bind(root);
  t.mock.method(root, "entries", async (...args: Parameters<typeof entries>) => {
    const page = await entries(...args);
    cancel();
    return page;
  });
  await assert.rejects(host.fork(root, { title: "cancelled lookup" }, context), { name: "AbortError" });
  assert.ok(!(await host.branches()).branches.some(item => item.title === "cancelled lookup"));
});

test("model and thinking change in one configure operation", async t => {
  const { host } = await server(t);
  const root = (await host.conversation("root"))!;
  const configure = t.mock.method(root, "configure");
  await host.setModel({ provider: "faux", modelId: "faux-1", thinkingLevel: "low" }, root, ctx);
  assert.deepEqual(configure.mock.calls.map(call => call.arguments[0]), [{
    model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "low",
  }]);
});

test("the page shows the branch's own cost and the session total", async t => {
  const { host, call } = await server(t);
  await say(host, "root", "hello");
  const fork = (await call<BranchInfo>("/api/conversations/root/fork", "POST", { title: "Fork" })).body;
  await say(host, String(fork.id), "more");
  const root = await call<{ branch: BranchInfo; totalCost: number; usage: { cost: number } }>("/api/conversations/root");
  const branch = await call<{ branch: BranchInfo; totalCost: number; usage: { cost: number } }>(`/api/conversations/${fork.id}`);
  assert.equal(root.body.branch.title, "Main");
  assert.equal(branch.body.branch.cost, branch.body.usage.cost);
  assert.equal(root.body.totalCost, branch.body.totalCost);
  assert.ok(Math.abs(root.body.totalCost - (root.body.branch.cost + branch.body.branch.cost)) < 1e-12);
});

test("the web page is served with a strict policy and its script and style", async t => {
  const { base } = await server(t);
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type")!, /text\/html/);
  const policy = page.headers.get("content-security-policy")!;
  assert.match(policy, /default-src 'none'; script-src 'self'; style-src 'self';/);
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|style-src-attr/);
  const html = await page.text();
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\/katex\/katex\.css">/);
  // Every script must parse, and import only scripts that are served: either failure would leave the page blank.
  const scripts = ["/app.js", ...Object.keys(pageModules), pagesPreviewScript, `${pagesPath}/shared.ts`];
  for (const path of scripts) {
    const script = await fetch(base + path);
    assert.equal(script.status, 200, path);
    assert.match(script.headers.get("content-type")!, /text\/javascript/, path);
    assert.equal(script.headers.get("x-content-type-options"), "nosniff", path);
    const source = await script.text();
    assert.doesNotThrow(() => stripTypeScriptTypes(source), path);
    for (const [, from] of source.matchAll(/^import .* from "(.+)";$/gm)) {
      assert.ok(scripts.includes(new URL(from, base + path).pathname), `${path} imports ${from}`);
    }
  }
  assert.equal((await fetch(base + "/web/nothing.ts")).status, 404);
  assert.equal((await fetch(base + "/markdown-it.js.map")).status, 404);
  assert.equal((await fetch(base + "/app.css")).status, 200);
  assert.equal((await fetch(base + "/", { method: "POST" })).status, 405);
});

test("KaTeX only serves the stylesheet and fonts it references alongside its script", async t => {
  const { base } = await server(t);
  const cssUrl = base + "/katex/katex.css";
  const css = await fetch(cssUrl);
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type")!, /^text\/css/);
  assert.equal(css.headers.get("x-content-type-options"), "nosniff");
  const fontRefs = new Set(Array.from((await css.text()).matchAll(/url\(([^)]+)\)/g), match => match[1]));
  assert.ok(fontRefs.size > 0);
  for (const ref of fontRefs) {
    assert.match(ref, /^fonts\/KaTeX_[\w-]+\.(?:woff2?|ttf)$/);
    const font = await fetch(new URL(ref, cssUrl));
    assert.equal(font.status, 200, ref);
    assert.equal(font.headers.get("content-type"), `font/${ref.split(".").at(-1)}`, ref);
    assert.equal(font.headers.get("x-content-type-options"), "nosniff", ref);
    assert.ok((await font.arrayBuffer()).byteLength > 0, ref);
  }
  for (const path of ["/katex/katex.mjs", "/katex/package.json", "/katex/contrib/auto-render.js", "/katex/fonts/not-a-font.woff2"]) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
});

test("a task-owned conversation is not a branch, and an unknown ID is 404", async t => {
  const { call } = await server(t);
  assert.equal((await call("/api/conversations/2")).status, 404);
  assert.equal((await call("/api/conversations/abc")).status, 404);
});

test("CLI lists, reads, searches, forks and renames branches, and sends to one", { timeout: 15_000 }, async t => {
  const { host, cli } = await server(t);
  await say(host, "root", "hello there");
  const forked = JSON.parse((await cli("fork", "From the CLI")).stdout) as BranchInfo;
  assert.equal(forked.title, "From the CLI");
  const id = String(forked.id);
  assert.equal((await cli("--branch", id, "send", "only here")).stdout, "Faux reply: only here\n");
  const list = (await cli("branches")).stdout;
  assert.match(list, new RegExp(`^1: Main \\(faux/faux-1, \\$0\\.00\\)\\n${id}: From the CLI \\(faux/faux-1, \\$0\\.00, forked from 1 at entry \\d+\\)\\nTotal spend: \\$0\\.00\\n$`));
  const read = (await cli("branches", "read", id, "--limit", "2")).stdout;
  assert.match(read, /^\[\d+\] user: only here\n\[\d+\] assistant: Faux reply: only here\n$/);
  assert.match((await cli("branches", "search", id, "THERE")).stdout, /^\[\d+\] assistant: Faux reply: hello there\n\[\d+\] user: hello there\n$/);
  assert.equal((await cli("branches", "search", "1", "only here")).stdout, "No matches\n");
  assert.equal(JSON.parse((await cli("--branch", id, "rename", "Renamed")).stdout).title, "Renamed");
  assert.equal(JSON.parse((await cli("--branch", id, "thinking", "set", "low")).stdout).thinking, "low");
  assert.doesNotMatch((await cli("log")).stdout, /only here/);
  await assert.rejects(cli("--branch", "x", "log"), /Expected a branch ID: x/);
  await assert.rejects(cli("branches", "frob"), /Usage: aipatty/);

  // Exercise the same transcript entry kind the scheduler posts, without waiting on a timer here.
  const branch = (await host.conversation(id))!;
  const content = "Check the sample trays";
  await say(host, id, content);
  const posted = await (await branch.submit({ type: "input", content,
    entry: { kind: scheduledEntryKind, data: { scheduleId: 1, dueAt: Date.now() } } }, ctx)).wait(ctx);
  assert.equal(posted.status, "done");
  const label = `Scheduled prompt: ${content}`;
  const line = `[${posted.entry}] ${label}`;
  const log = (await cli("--branch", id, "log")).stdout.split("\n");
  assert.ok(log.includes(label));
  assert.ok(log.includes(`user: ${content}`));
  assert.ok((await cli("branches", "read", id)).stdout.split("\n").includes(line));
  assert.ok((await cli("branches", "search", id, "sample trays")).stdout.split("\n").includes(line));
  const root = (await host.conversation("root"))!;
  const readBranch = async (query?: string) => {
    await say(host, "root", `call read_branch ${JSON.stringify({ branch: forked.id, query })}`);
    const result = (await root.entries({}, 10, undefined, ctx)).items.flatMap(entry => entry.model ?? [])
      .find(message => message.role === "toolResult" && message.toolName === "read_branch")!;
    return messageText(result).split("\n");
  };
  assert.ok((await readBranch()).includes(line));
  assert.ok((await readBranch("sample trays")).includes(line));
});

test("interrupted work on a branch with an unavailable model blocks only until that branch switches", { timeout: 20_000 }, async t => {
  const dir = await fixture(t);
  const initial = await openHost(fauxConfig(dir));
  const fork = await initial.fork((await initial.conversation("root"))!, { title: "Fork" });
  const branch = (await initial.conversation(String(fork.id)))!;
  await initial.submit(branch, { type: "input", content: "old ".repeat(300) });
  await until(async () => (await initial.harness.inspect(ctx)).tasks.some(task => task.state.kind === "running"));
  await initial.harness.close(ctx);

  // Without faux, the saved faux model is missing from the catalog. The root has no interrupted work.
  const blocked = await openHost(realConfig(dir));
  try {
    const root = (await blocked.conversation("root"))!;
    await assert.rejects(blocked.submit(root, { type: "input", content: "no" }), new RegExp(`Branch ${fork.id} has interrupted work.*model set --branch ${fork.id}`));
    const list = await blocked.branches();
    assert.equal(list.branches.length, 2, "reads still work");
    const reopened = (await blocked.conversation(String(fork.id)))!;
    await blocked.setModel({ provider: "openai", modelId: "gpt-6.1-sol" }, reopened);
    await assert.rejects(blocked.submit(root, { type: "input", content: "no" }), /Model faux\/faux-1 is unavailable/);
    assert.equal((await blocked.harness.inspect(ctx)).tasks.length, 0, "the interrupted turn was withdrawn, not replayed");
  } finally {
    await blocked.harness.close(ctx);
  }
});
