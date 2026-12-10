import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { type Conversation, type SetTimer, type SubmissionId, type TaskId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { test } from "node:test";
import { startApi } from "../src/api.ts";
import { openHost, type AgentHost } from "../src/host.ts";
import { agentForkEntryKind, messageText } from "../src/protocol.ts";
import { scheduleRequestPrefix } from "../src/schedules.ts";
import { scheduledEntryKind, type Schedule } from "../src/web/shared.ts";
import { fixtureApp } from "./fixtures/app.ts";
import { fixture, fauxConfig, until } from "./helpers.ts";

const health = { ok: true as const, commit: "test", startedAt: "now", version: "0" };
const model = { provider: "faux", modelId: "faux-1" };
const start = Date.parse("2030-01-05T16:00:00Z");
const minute = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

function clock() {
  let time = start;
  const timers = new Set<{ at: number; callback: () => void }>();
  const setTimer: SetTimer = (callback, delay, { background }) => {
    // Leave short I/O/progress timers on the normal clock. The scheduled wakeups in these tests are >= 30 seconds.
    if (background || delay < 1_000) {
      const timer = setTimeout(callback, delay).unref();
      return () => clearTimeout(timer);
    }
    const timer = { at: time + delay, callback };
    timers.add(timer);
    return () => { timers.delete(timer); };
  };
  return {
    options: { now: () => time, setTimer },
    armed: (at: number) => until(() => [...timers].some(timer => timer.at === at)),
    to(at: number) {
      assert.ok(at >= time);
      time = at;
      for (const timer of [...timers]) if (timer.at <= time && timers.delete(timer)) timer.callback();
    },
  };
}

const schedule = (host: AgentHost, branch: Conversation, key: string, when: number, content = key) =>
  host.createSchedule(String(branch.id), "browser", key, { dueAt: iso(when), content });
const entries = (branch: Conversation) => branch.entries({}, 50, undefined, ctx).then(page => page.items);
const scheduled = async (branch: Conversation) => (await entries(branch)).filter(entry => entry.kind === scheduledEntryKind);
async function status(host: AgentHost, branch: Conversation, id: number, expected: Schedule["status"]) {
  return (await until(async () => (await host.listSchedules(branch)).jobs.find(job => job.id === id), job => job?.status === expected))!;
}

function holdTurn() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const response: FauxResponseFactory = async (_context, options) => {
    entered.resolve();
    const signal = options?.signal;
    if (signal && !signal.aborted) await Promise.race([release.promise, new Promise<void>(resolve => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    })]);
    return fauxAssistantMessage("First turn done");
  };
  return { entered: entered.promise, release: release.resolve, response };
}

test("scheduled background work survives restart, does not count as busy, and forks only inherit posted entries", { timeout: 25_000 }, async t => {
  const config = fauxConfig(await fixture(t));
  const time = clock();
  const options = { ...time.options, apps: [fixtureApp("alpha")] };
  const before = await openHost(config, options);
  const dueAt = start + minute;
  const content = "  Review the sample.\nDo not strip my whitespace.  ";
  let id: number;
  try {
    const root = (await before.conversation("root"))!;
    ({ id } = await schedule(before, root, "one", dueAt, content));
    await time.armed(dueAt);
    assert.equal((await before.branch(root)).busy, false);
    assert.equal((await before.harness.getTask(id as TaskId, ctx))?.state.status, "sleeping");
    await before.setModel(model, root);
    await before.appCommand(root, { connect: true, args: ["alpha"] });
    const release = await before.reserveUpgrade();
    release();
    await before.abort(root);
    assert.equal((await before.listSchedules(root)).jobs[0].status, "pending");
    const fork = await before.fork(root, { title: "Before" });
    assert.deepEqual((await before.listSchedules((await before.conversation(String(fork.id)))!)).jobs, []);
    time.to(dueAt - 1);
    assert.deepEqual(await scheduled(root), []);
  } finally { await before.close(); }

  time.to(dueAt + 5_000);
  let admitted: Schedule;
  const after = await openHost(config, options);
  try {
    const root = (await after.conversation("root"))!;
    admitted = await status(after, root, id, "submitted");
    assert.equal(admitted.admittedAt, dueAt + 5_000);
    assert.equal(admitted.late, true);
    const [entry] = await scheduled(root);
    assert.equal(entry.id, admitted.entryId);
    assert.deepEqual(entry.data, { scheduleId: id, dueAt });
    assert.equal(entry.model?.[0].role, "user");
    assert.equal(messageText(entry.model![0]), content);
    assert.equal((await after.search(root, "strip my whitespace")).matches.find(match => match.entryId === entry.id)?.role, "user");
    await root.waitForIdle(ctx);
    const fork = await after.fork(root, { title: "After" });
    const copied = (await after.conversation(String(fork.id)))!;
    assert.deepEqual((await after.listSchedules(copied)).jobs, []);
    assert.equal((await scheduled(copied))[0].id, entry.id);
    const { branches } = await after.branches({ includeLatestMessage: true });
    assert.equal(branches.find(branch => branch.id === fork.id)?.latestMessageId, null);
  } finally { await after.close(); }

  const again = await openHost(config, options);
  t.after(() => again.close());
  const root = (await again.conversation("root"))!;
  assert.deepEqual(await schedule(again, root, "one", dueAt, content), admitted);
  assert.equal((await scheduled(root)).length, 1);
});

test("the due timer queues behind a busy turn without steering; admitted work follows normal Abort rules", { timeout: 25_000 }, async t => {
  const time = clock();
  const first = holdTurn();
  const second = holdTurn();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([first.response, second.response]);
  const host = await openHost(fauxConfig(await fixture(t)), { models, ...time.options });
  t.after(async () => { first.release(); second.release(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const initial = await host.submit(root, { type: "input", content: "Existing turn" });
  await first.entered;

  const one = await schedule(host, root, "followUp", start + minute, "Follow up after the first answer");
  await time.armed(one.dueAt);
  time.to(one.dueAt);
  const queued = await status(host, root, one.id, "queued");
  assert.equal(queued.admittedAt, one.dueAt);
  assert.equal(queued.entryId, undefined);
  assert.equal((await initial.status(ctx)).status, "placed");
  assert.equal(faux.state.callCount, 1);
  assert.deepEqual(await scheduled(root), []);
  await assert.rejects(host.cancelSchedule(root, one.id), /already admitted/);
  first.release();
  await second.entered;
  await status(host, root, one.id, "submitted");
  assert.deepEqual((await entries(root)).toReversed().flatMap(entry => (entry.model ?? []).map(messageText)).filter(Boolean),
    ["Existing turn", "First turn done", one.content]);

  const two = await schedule(host, root, "abortQueue", start + 2 * minute);
  await time.armed(two.dueAt);
  time.to(two.dueAt);
  await status(host, root, two.id, "queued");
  await host.abort(root);
  await status(host, root, two.id, "not_posted");
  assert.deepEqual((await scheduled(root)).map(entry => messageText(entry.model![0])), [one.content]);
  await assert.rejects(host.cancelSchedule(root, two.id), /already admitted/);
});

test("an existing admission wins reconciliation, even across restart, archive and cancellation", { timeout: 25_000 }, async t => {
  const time = clock();
  const config = fauxConfig(await fixture(t));
  const before = await openHost(config, time.options);
  let branchId: number, job: Schedule, submissionId: SubmissionId;
  try {
    branchId = (await before.newBranch("Admission receipt")).id;
    const branch = (await before.conversation(String(branchId)))!;
    job = await schedule(before, branch, "receipt", start + minute);
    const other = await schedule(before, branch, "not-admitted", start + minute);
    await time.armed(job.dueAt);
    // Split-state fixture: write a real placement/receipt but leave its timer asleep. In production the
    // submission and task receipt share a commit; a kill cannot split them. Reconciliation still trusts admission.
    const submission = await branch.submit({ type: "input", content: job.content, requestId: scheduleRequestPrefix + job.id,
      entry: { kind: scheduledEntryKind, data: { scheduleId: job.id, dueAt: job.dueAt } } }, ctx);
    await submission.wait(ctx);
    submissionId = submission.id;
    await assert.rejects(before.cancelSchedule(branch, job.id), /already admitted/);
    await before.archive(branch);
    assert.equal((await before.listSchedules(branch)).jobs.find(item => item.id === other.id)?.status, "cancelled");
  } finally { await before.close(); }
  time.to(job.dueAt + minute);
  const after = await openHost(config, time.options);
  t.after(() => after.close());
  const branch = (await after.conversation(String(branchId)))!;
  await until(() => after.harness.getTask(job.id as TaskId, ctx), task => task?.state.status === "terminal");
  assert.equal((await status(after, branch, job.id, "submitted")).submissionId, submissionId);
  assert.equal((await scheduled(branch)).length, 1);
  await assert.rejects(after.cancelSchedule(branch, job.id), /already admitted/);
});

test("overdue jobs stay pending during an upgrade or missing model, then use the recovered settings", { timeout: 25_000 }, async t => {
  const time = clock();
  const dir = await fixture(t);
  const config = fauxConfig(dir);
  const initial = await openHost(config, time.options);
  const due = start + minute;
  let job: Schedule;
  try {
    job = await schedule(initial, (await initial.conversation("root"))!, "recover", due);
    const endedUpgrade = await initial.reserveUpgrade();
    await time.armed(due);
    time.to(due);
    await time.armed(due + 30_000);
    assert.equal((await initial.listSchedules((await initial.conversation("root"))!)).jobs[0].status, "pending");
    endedUpgrade();
  } finally { await initial.close(); }

  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "replacement" }] });
  models.setProvider(faux.provider);
  faux.setResponses([(_context, _options, _state, used) => {
    assert.equal(used.id, "replacement");
    return fauxAssistantMessage("Answered by the currently saved model");
  }]);
  time.to(due + minute);
  const host = await openHost(config, { models, ...time.options, deferSchedules: true });
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  assert.equal((await host.modelStatus(root)).modelStatus, "unavailable");
  await host.assertRunning(); // A sleeper must not pause the scheduler as if it were interrupted model work.
  const nextWake = due + minute + 30_000;
  assert.equal((await status(host, root, job.id, "pending")).late, true);
  await time.armed(nextWake);
  await assert.rejects(host.cancelSchedule(root, job.id), /upgrade has finished/);
  const side = (await host.conversation(String((await host.newBranch("Pending candidate")).id)))!;
  await assert.rejects(host.archive(side), /upgrade has finished/);
  host.enableSchedules();
  time.to(nextWake);
  await time.armed(nextWake + 30_000);
  assert.equal((await status(host, root, job.id, "pending")).late, true);
  await host.setModel({ ...model, modelId: "replacement" }, root);
  time.to(nextWake + 30_000);
  const admitted = await status(host, root, job.id, "submitted");
  assert.equal(admitted.late, true);
  await root.waitForIdle(ctx);
  assert.equal(faux.state.callCount, 1);
  assert.ok((await entries(root)).some(entry => entry.model?.some(message => messageText(message) === "Answered by the currently saved model")));
});

test("startup leaves overdue jobs intact while a different branch's interrupted turn needs model recovery", { timeout: 25_000 }, async t => {
  const config = fauxConfig(await fixture(t));
  const time = clock();
  const day = 24 * 60 * minute;
  const due = start + 60 * day;
  const replacement = { ...model, modelId: "replacement" };
  const interrupted = holdTurn();
  const initialFaux = fauxProvider({ models: [{ id: model.modelId }, { id: replacement.modelId }] });
  initialFaux.setResponses([interrupted.response]);
  const initialModels = createModels();
  initialModels.setProvider(initialFaux.provider);
  const before = await openHost(config, { models: initialModels, ...time.options });
  let sideId: number, job: Schedule;
  try {
    const root = (await before.conversation("root"))!;
    await before.setModel(replacement, root);
    sideId = (await before.newBranch("Interrupted turn")).id;
    await before.submit((await before.conversation(String(sideId)))!, { type: "input", content: "Do not replay this." });
    await interrupted.entered;
    job = await schedule(before, root, "while-away", due);
    await time.armed(due);
  } finally { await before.close(); }
  time.to(due + 5_000);
  const faux = fauxProvider({ models: [{ id: replacement.modelId }] });
  faux.setResponses([fauxAssistantMessage("Caught up after recovery.")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(config, { models, ...time.options });
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  await assert.rejects(host.assertRunning(), /interrupted work/);
  assert.equal((await status(host, root, job.id, "pending")).late, true);
  for (let i = 0; i < 19; i++) {
    const cancelled = await schedule(host, root, `cancel-while-paused-${i}`, due + day);
    assert.equal((await host.cancelSchedule(root, cancelled.id)).status, "cancelled");
  }
  await assert.rejects(schedule(host, root, "quota-while-paused", due + day), /cancelled jobs cannot free slots until model recovery/);
  assert.equal(faux.state.callCount, 0);
  await host.setModel(replacement, (await host.conversation(String(sideId)))!);
  await status(host, root, job.id, "submitted");
  await root.waitForIdle(ctx);
  assert.equal(faux.state.callCount, 1);
  assert.equal((await scheduled(root)).length, 1);
});

test("same-origin schedule API validates inputs and isolates replay, cancellation and archive by numeric branch", { timeout: 25_000 }, async t => {
  const time = clock();
  const host = await openHost(fauxConfig(await fixture(t)), time.options);
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const side = await host.newBranch("Side");
  const other = await host.newBranch("Other");
  const base = `http://127.0.0.1:${api.port}/api/conversations/`;
  const path = (branch: number | string) => `${base}${branch}/schedules`;
  const body = { sourceId: "from-browser", dueAt: "2030-01-05T11:01-05:00", content: " Keep the exact text.  " };
  const post = (url: string, payload: object, headers = {}) => fetch(url, {
    method: "POST", body: JSON.stringify(payload), headers: { "Content-Type": "application/json", ...headers },
  });
  const remove = (url: string) => fetch(url, { method: "DELETE" });
  for (const invalid of [{ sourceId: "" }, { dueAt: "2030-01-05T16:01" }, { dueAt: "2030-02-30T10:00Z" },
    { dueAt: "2030-01-05T24:00Z" }, { dueAt: "2030-01-05T11:01-00:00" }, { dueAt: "2030-04-01T13:00+14:56" },
    { dueAt: "2032-01-05T16:01Z" }, { dueAt: "2030-01-05T15:01Z" }, { attachments: ["file"] },
    { recurrence: "day" }, { content: "🧊".repeat(2049) }, { content: " \t\n " },
    ...[" /upgrade ", "/connect\ngym", " /disconnect gym "].map(content => ({ content }))]) {
    assert.equal((await post(path(side.id), { ...body, ...invalid })).status, 400, JSON.stringify(invalid).slice(0, 80));
  }
  assert.equal((await post(path(side.id), body, { Origin: "https://another.invalid" })).status, 403);
  assert.equal((await fetch(path(side.id), { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await post(path("9007199254740993"), body)).status, 404);
  assert.equal((await remove(`${path(side.id)}/9007199254740993`)).status, 400);
  const [created, retry] = await Promise.all([post(path(side.id), body), post(path(side.id), body)]);
  assert.equal(created.status, 201);
  assert.equal(retry.status, 201);
  assert.equal(created.headers.get("cache-control"), "no-store");
  const job = await created.json() as Schedule;
  assert.deepEqual(await retry.json(), job);
  assert.equal(job.dueAt, start + minute);
  assert.equal(job.content, body.content);
  assert.equal((await post(path(side.id), { ...body, content: "changed" })).status, 409);
  assert.equal((await post(`${base}${side.id}/messages`, { content: body.content, requestId: scheduleRequestPrefix + job.id })).status, 400);
  assert.equal((await remove(`${path(other.id)}/${job.id}`)).status, 404);
  const second = await (await post(path(side.id), { ...body, sourceId: "second" })).json() as Schedule;
  const third = await (await post(path(side.id), { ...body, sourceId: "third" })).json() as Schedule;
  assert.equal((await remove(`${path(side.id)}/${job.id}`)).status, 200);
  assert.equal((await remove(`${path(side.id)}/${job.id}`)).status, 200);
  assert.equal((await post(`${base}${side.id}/archive`, {})).status, 200);
  time.to(job.dueAt + minute);
  assert.equal((await post(path(side.id), { ...body, sourceId: "new", dueAt: iso(job.dueAt + 2 * minute) })).status, 409);
  assert.equal((await (await post(path(side.id), body)).json() as Schedule).status, "cancelled", "a past retry cannot recreate a cancelled job");
  const list = await fetch(path(side.id));
  assert.equal(list.headers.get("cache-control"), "no-store");
  const { jobs } = await list.json() as { jobs: Schedule[] };
  assert.deepEqual(jobs.map(item => [item.id, item.status]), [[third.id, "cancelled"], [second.id, "cancelled"], [job.id, "cancelled"]]);
  assert.deepEqual(await scheduled((await host.conversation(String(side.id)))!), []);
});

test("the model tool replays one receipt after interruption and never dispatches a turn itself", { timeout: 25_000 }, async t => {
  const time = clock();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const dueAt = "2030-01-05T11:04:00-05:00";
  const content = "Review the sample inventory.";
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("schedule_prompt", { dueAt, content }, { id: "schedule-once" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Saved; reply time depends on the queue."),
  ]);
  const config = fauxConfig(await fixture(t));
  const options = { models, ...time.options };
  const before = await openHost(config, options);
  const created = Promise.withResolvers<Schedule>();
  const release = Promise.withResolvers<void>();
  const save = before.createSchedule;
  before.createSchedule = async (...args) => {
    const job = await save(...args);
    created.resolve(job);
    await release.promise; // Stop with a committed job but before the tool result reaches the conversation.
    return job;
  };
  let branchId: number, submissionId: SubmissionId;
  try {
    branchId = (await before.newBranch("Inventory")).id;
    const branch = (await before.conversation(String(branchId)))!;
    const sent = await before.submit(branch, { type: "input", content: "Schedule a prompt at 11:04 UTC-05:00 on January 5 2030 to review the sample inventory." });
    submissionId = sent.id;
    await created.promise;
  } finally { await before.close(); release.resolve(); }

  const host = await openHost(config, options);
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  const branch = (await host.conversation(String(branchId)))!;
  const sent = (await host.harness.submission(submissionId, ctx))!;
  assert.equal((await sent.wait(ctx)).status, "done");
  const jobs = (await host.listSchedules(branch)).jobs;
  assert.deepEqual(jobs, [await created.promise]);
  const [job] = jobs;
  assert.equal(job.status, "pending");
  assert.equal(job.dueAt, start + 4 * minute);
  assert.equal(job.content, content);
  const result = (await entries(branch)).flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult");
  assert.ok(result);
  assert.ok(messageText(result).includes(`Schedule #${job.id} in branch #${branch.id}: ${iso(job.dueAt)}`));
  assert.deepEqual((await host.listSchedules(root)).jobs, []);
  assert.deepEqual(await scheduled(branch), []);
  assert.equal(faux.state.callCount, 2);
});

test("a scheduled turn is not fresh authorization for the model to schedule again", { timeout: 25_000 }, async t => {
  const time = clock();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("schedule_prompt", { dueAt: iso(start + 2 * minute), content: "repeat me" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("A new chat message is needed."),
  ]);
  const host = await openHost(fauxConfig(await fixture(t)), { models, ...time.options });
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  const job = await schedule(host, root, "one-shot", start + minute, "Try to schedule another copy of this prompt.");
  await time.armed(job.dueAt);
  time.to(job.dueAt);
  await status(host, root, job.id, "submitted");
  await root.waitForIdle(ctx);
  assert.deepEqual((await host.listSchedules(root)).jobs.map(item => item.id), [job.id]);
  const result = (await entries(root)).flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult");
  assert.ok(result?.isError);
  assert.match(messageText(result), /a scheduled prompt cannot create another schedule/);
});

test("an agent's first message in a fork does not authorize the schedule tool", { timeout: 25_000 }, async t => {
  const time = clock();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const seed = "Schedule another copy of the prompt.";
  const ask = "Please schedule a check-in tomorrow at 16:00 UTC.";
  const respond: FauxResponseFactory = ({ messages }) => {
    const last = messages.at(-1);
    if (last?.role === "user") {
      const text = messageText(last);
      const call = text === "Fork with a timer instruction" ? fauxToolCall("fork_branch", { title: "Model's fork", message: seed })
        : text === seed || text === ask ? fauxToolCall("schedule_prompt", { dueAt: iso(start + 24 * 60 * minute), content: "Check in" })
        : undefined;
      if (call) return fauxAssistantMessage(call, { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("Finished the check.");
  };
  faux.setResponses(Array.from({ length: 8 }, () => respond));
  const host = await openHost(fauxConfig(await fixture(t)), { models, ...time.options });
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  const job = await schedule(host, root, "fork-from-schedule", start + minute, "Fork with a timer instruction");
  await time.armed(job.dueAt);
  time.to(job.dueAt);
  const fork = (await until(async () => (await host.branches()).branches.find(item => item.title === "Model's fork")))!;
  const side = (await host.conversation(String(fork.id)))!;
  const results = () => entries(side).then(items => items.flatMap(entry => entry.model ?? []).filter(message => message.role === "toolResult"));
  const [refusal] = await until(results, items => items.length > 0);
  assert.match(messageText(refusal), /requires a fresh user message/);
  assert.ok((await entries(side)).some(entry => entry.kind === agentForkEntryKind && entry.model?.some(message => messageText(message) === seed)));
  assert.deepEqual((await host.listSchedules(side)).jobs, []);
  const authorized = await host.submit(side, { type: "input", content: ask });
  assert.equal((await authorized.wait(ctx)).status, "done");
  assert.deepEqual((await host.listSchedules(side)).jobs.map(item => item.content), ["Check in"]);
});

test("idle wall-clock catch-up observes scheduled run failure like an ordinary admission", { timeout: 25_000 }, async t => {
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Synthetic schedule failure" })]);
  const models = createModels();
  models.setProvider(faux.provider);
  let now = start;
  const host = await openHost(fauxConfig(await fixture(t)), { models, now: () => now, scheduleClockCheckMs: 25 });
  t.after(() => host.close());
  const error = t.mock.method(console, "error", () => {});
  const root = (await host.conversation("root"))!;
  const job = await schedule(host, root, "failure", start + minute);
  await until(() => host.harness.getTask(job.id as TaskId, ctx), task => task?.state.status === "sleeping");
  now = job.dueAt + 5_000; // No active turn, timer callback, or external request to resume scheduling.
  const reported = await until(() => error.mock.calls.find(call => String(call.arguments[0]).includes("Synthetic schedule failure")));
  const submitted = await status(host, root, job.id, "submitted");
  assert.match(String(reported?.arguments[0]), new RegExp(`^Run failed \\(submission ${submitted.submissionId}\\)`));
  assert.equal(submitted.unanswered, true);
});

test("recent outcomes include older jobs that have just been admitted", { timeout: 25_000 }, async t => {
  const time = clock();
  const host = await openHost(fauxConfig(await fixture(t)), time.options);
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  const old = await schedule(host, root, "first-created-last-due", start + 60 * minute);
  for (let i = 0; i < 21; i++) {
    const newer = await schedule(host, root, `newer-${i}`, start + minute);
    await host.cancelSchedule(root, newer.id);
    await host.harness.waitForTask(newer.id as TaskId, ctx);
  }
  const { jobs } = await host.listSchedules(root);
  assert.equal(jobs.length, 21, "all pending, plus 20 recent outcomes");
  assert.equal(jobs[0].id, old.id);
  await time.armed(old.dueAt);
  time.to(old.dueAt + 5_000);
  await status(host, root, old.id, "submitted");
  const history = (await host.listSchedules(root)).jobs;
  assert.equal(history.length, 20);
  assert.equal(history[0].id, old.id);
  assert.equal(history[0].late, true);
});
