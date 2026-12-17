import { BACKGROUND_CONTEXT as ctx, type Context } from "@earendil-works/chord/context";
import { defineDocFamily, defineExtension, defineTask, defineTool, ROOT_CONVERSATION_ID,
  type Conversation, type ConversationId, type Cursor, type SubmissionId, type SubmissionRecord, type TaskId, type TaskRecord, type Tx,
} from "@earendil-works/pi-durable";
import { compile, int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { BranchDoc, ROOT_TITLE, type BranchState } from "./branches.ts";
import { HttpError } from "./http.ts";
import { quoteNonPeerDraft } from "./peers.ts";
import { appCommand, isUpgradeCommand } from "./protocol.ts";
import { displayInstant, displayPattern, localTime, nextOccurrence, resolveEditedTime, resolveScheduleTime, scheduleEditTimeSchema,
  scheduleTimeSchema, serverZone, type ScheduleTime } from "./schedule-time.ts";
import { queued } from "./tools.ts";
import { scheduledEntryKind, scheduledPromptBytes, type Schedule, type ScheduleSummary } from "./web/shared.ts";

export const scheduleTaskKind = "aipatty.schedule-dispatch";
export const scheduleRequestPrefix = "aipatty:schedule:";
const requestId = (id: TaskId, occurrence?: number) => `${scheduleRequestPrefix}${id}${occurrence === undefined ? "" : `:${occurrence}`}`;
const branchLimit = 20;
const totalLimit = 100;
const recentLimit = 20;
const previewChars = 200;
const retryMs = 30_000;
const lateGraceMs = 1_000;
const recurringWindowMs = 60_000;

// What a schedule is now, by the key of the request that created it. An edit changes this record, so the task only
// needs replacing when it is parked later than the new time. A task that is not the active one never admits.
const Source = defineDocFamily<SourceState, null>({
  kind: "aipatty.schedule-source", version: 1, scope: "session", family: true,
  initial: () => ({}), checkpointWhen: () => true,
});

type Definition = { content: string; dueAt: number; zone: string; recurrence?: Schedule["recurrence"] };
type Input = Definition & { key: string; logicalId?: TaskId };
type SourceState = { id?: TaskId; activeTask?: TaskId; definition?: Definition; revision?: number; cancelledAt?: number;
  nextDueAt?: number; last?: Occurrence; lastAdmitted?: { id: SubmissionId; dueAt: number } };
type Skip = Extract<NonNullable<Schedule["last"]>["status"], `skipped_${string}`>;
type Occurrence = { dueAt: number; skipped: Skip } | { dueAt: number; admittedAt: number; submissionId: SubmissionId };
type Checkpoint = { phase: "wake" };
type Receipt = { admittedAt?: number };
type Job = TaskRecord<Input, Checkpoint, Receipt>;
/** The ID the operator sees. It stays the first task's when an edit replaces the task. */
const logicalId = (job: Job) => job.input.logicalId ?? job.id;
const isRetired = (job: Job, source: SourceState) => source.cancelledAt !== undefined || (source.activeTask ?? logicalId(job)) !== job.id;
const isPending = (job: Job, source: SourceState) => !isRetired(job, source) && !job.abortRequested && !job.state.outcome;
const dueOf = (job: Job, source: SourceState) => source.nextDueAt ?? job.input.dueAt;

type DispatchGate = "ready" | "unavailable";
/** Same host line as abort, model/app changes and upgrade, including the check and admission commit. */
export type ScheduleDispatch = (id: ConversationId, context: Context,
  run: (branch: Conversation, gate: DispatchGate) => Promise<SubmissionId | undefined>) => Promise<void>;
export type ScheduleCall = { conversationId: ConversationId; taskId: TaskId; callId: string };
export type ScheduleTools = {
  createSchedule(call: ScheduleCall, args: { content: string; time: ScheduleTime }, context: Context): Promise<Schedule>;
  listBranchSchedules(id: ConversationId, context: Context): Promise<ReturnType<typeof scheduleChatList>>;
  cancelScheduleInChat(id: ConversationId, schedule: number, context: Context): Promise<Schedule>;
};

/** Move a schedule that will not run again from the branch's pending index to its recent outcomes. */
function settle(doc: BranchState, id: TaskId) {
  doc.outstandingSchedules = (doc.outstandingSchedules ?? []).filter(other => other !== id);
  doc.recentSchedules = [id, ...(doc.recentSchedules ?? []).filter(other => other !== id)].slice(0, recentLimit);
}

/** Durable can end a task without running its phase, for example when it faults. */
async function settleEnded(tx: Tx, doc: BranchState) {
  const tasks = await Promise.all((doc.outstandingSchedules ?? []).map(id => tx.task(id)));
  for (const task of tasks) if (task?.state.status === "terminal") settle(doc, task.id);
}

function cancel(source: SourceState, doc: BranchState, id: TaskId, now: number) {
  source.cancelledAt = now;
  settle(doc, id);
}

function terminal(admittedAt?: number) {
  return { status: "terminal", outcome: { status: "completed", result: admittedAt === undefined ? {} : { admittedAt } } } as const;
}

function sleepUntil(until: number) {
  return { status: "sleeping", until, checkpoint: { phase: "wake" } } as const;
}

/**
 * What a woken task does, in one commit: admit the prompt as a follow-up, wait, skip the slot or end. The admission,
 * the cursor and the receipt are stored together, so a restart can neither lose nor repeat an occurrence.
 */
async function wake(tx: Tx, job: Job, branch: Conversation, gate: DispatchGate, now: number) {
  const source = await tx.doc(Source, job.input.key, null);
  // A cancelled or replaced task can wake before its abort lands.
  if (isRetired(job, source)) return { state: terminal() };
  const doc = await tx.doc(BranchDoc, branch.id);
  if (doc.archived) {
    cancel(source, doc, job.id, now);
    return { state: terminal() };
  }
  const id = logicalId(job);
  const { content, recurrence: rule } = source.definition ?? job.input;
  let dueAt = dueOf(job, source);
  // After downtime, drop the old slot but still take a newer one that is inside the on-time window. Looking forward
  // from the window, not from the stale cursor, keeps this bounded.
  if (rule && now > dueAt + recurringWindowMs) {
    const current = nextOccurrence(rule, now - recurringWindowMs - 1);
    if (current <= now) dueAt = current;
  }
  if (now < dueAt) return { state: sleepUntil(dueAt) };
  const priorQueued = source.lastAdmitted !== undefined && (await tx.submission(source.lastAdmitted.id))?.status === "queued";
  const admit = () => branch.admit(tx, quoteNonPeerDraft({ type: "input", content, requestId: requestId(id, rule && dueAt), whenBusy: "followUp",
    entry: { kind: scheduledEntryKind, data: { scheduleId: id, dueAt } } }));

  if (!rule) {
    // A one-shot runs once, however late: it waits for the server and for an earlier occurrence still in the queue.
    if (gate !== "ready" || priorQueued) return { state: sleepUntil(now + retryMs) };
    settle(doc, job.id);
    return { state: terminal(now), submitted: await admit() };
  }
  // A series never backfills: a slot it cannot take on time is skipped.
  const skipped: Skip | undefined = now > dueAt + recurringWindowMs ? "skipped_late"
    : gate !== "ready" ? "skipped_unavailable" : priorQueued ? "skipped_queued" : undefined;
  const next = nextOccurrence(rule, now);
  let submitted: SubmissionId | undefined;
  if (skipped) source.last = { dueAt, skipped };
  else {
    submitted = await admit();
    source.lastAdmitted = { id: submitted, dueAt };
    source.last = { dueAt, submissionId: submitted, admittedAt: now };
  }
  source.nextDueAt = next;
  return { state: sleepUntil(next), submitted };
}

export function scheduling(dispatch: ScheduleDispatch, tools: () => ScheduleTools) {
  const task = defineTask<Input, Checkpoint, Receipt, object>({
    name: scheduleTaskKind, version: 1,
    initial: () => ({ phase: "wake" }),
    phases: {
      async wake(job, runtime, context) {
        await queued(dispatch(job.conversationId, context, async (branch, gate) => {
          let submitted: SubmissionId | undefined;
          await runtime.commit(async tx => {
            const step = await wake(tx, job, branch, gate, runtime.now());
            submitted = step.submitted;
            return step.state;
          }, context);
          return submitted;
        }), context);
      },
    },
    async abort(_task, runtime, context) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
  const output = (value: object) => ({ output: [{ type: "text" as const, text: JSON.stringify(value) }] });
  const create = defineTool({
    name: "schedule_prompt",
    description: "Schedule a text prompt to be sent to this branch later, once or on a repeating pattern. "
      + "It is saved and armed at once: do not ask the operator to confirm first. They can edit or cancel it under Schedules. "
      + "Ask before calling only if the prompt, the date or the time is unclear. For another branch, ask them to send the request there. "
      + "Times are local wall-clock times in the named IANA zone, or in the server's zone when none is named. "
      + "Call list_schedules first if you need the current date, time or zone. Use relative minutes for a delay such as 'in 10 minutes'. "
      + "A series runs daily, on weekdays (Mon–Fri), or weekly on one named day. Text only: no attachments or /commands. "
      + "Afterwards tell the operator the schedule ID and the returned nextRun with its zone.",
    parameters: obj({ content: str({ minLength: 1, maxLength: scheduledPromptBytes, description: "The exact text prompt to send later" }),
      time: scheduleTimeSchema }),
    callers: ["model"], replay: "safe",
    async execute(args, api, context) {
      return output(forChat(await queued(tools().createSchedule(api, args, context), context)));
    },
  });
  const list = defineTool({
    name: "list_schedules",
    description: "Read this branch's pending schedules and recent outcomes, with each numeric ID, time or pattern, and the start of its prompt. "
      + "Also returns the server's current date, time and zone. Never changes a schedule.",
    parameters: obj({}), callers: ["model"], replay: "safe",
    async execute(_args, api, context) {
      return output(await queued(tools().listBranchSchedules(api.conversationId, context), context));
    },
  });
  const remove = defineTool({
    name: "cancel_schedule",
    description: "Cancel a pending schedule in this branch, including all future runs of a series. "
      + "If the operator did not give its ID and more than one could be meant, list the schedules and ask which. "
      + "Occurrences already queued or in the transcript are not withdrawn.",
    parameters: obj({ id: int({ minimum: 1, description: "The schedule ID" }) }), callers: ["model"], replay: "safe",
    async execute({ id }, api, context) {
      return output(forChat(await queued(tools().cancelScheduleInChat(api.conversationId, id, context), context)));
    },
  });
  return { task, extension: defineExtension({ name: "aipatty-scheduling", tasks: [task], tools: [create, list, remove] }) };
}

type ScheduleTask = ReturnType<typeof scheduling>["task"];

/** What chat is shown: the next run as text, and in a list only the start of a long prompt. */
function forChat({ edit: _edit, ...job }: Schedule, preview = false) {
  const content = preview && job.content.length > previewChars ? `${job.content.slice(0, previewChars)}…` : job.content;
  return { ...job, content, ...(job.status === "pending" ? { nextRun: displayInstant(job.dueAt, job.zone) } : {}) };
}

export function scheduleChatList(jobs: Schedule[], now: number) {
  return { now: displayInstant(now, serverZone), zone: serverZone, jobs: jobs.map(job => forChat(job, true)) };
}

function describe(id: TaskId, branchId: ConversationId, { content, zone, recurrence }: Definition, dueAt: number) {
  return { id, branchId, content, dueAt, zone,
    ...(recurrence ? { recurrence: { ...recurrence }, displayTime: displayPattern(recurrence) } : {}) };
}

/** Every read comes before the task is created: Durable refuses task reads after a commit's first table write. */
export async function createScheduleTask(tx: Tx, task: ScheduleTask, branch: ConversationId, input: Input) {
  const doc = await tx.doc(BranchDoc, branch);
  const source = await tx.doc(Source, input.key, null);
  await settleEnded(tx, doc);
  const id = await tx.createTask(task, input, { ownership: { kind: "conversation" }, background: true });
  source.id = id;
  doc.outstandingSchedules = [...(doc.outstandingSchedules ?? []), id];
  return id;
}

async function* liveJobs(tx: Tx) {
  // Never walk terminal history.
  for (const status of ["pending", "running", "sleeping", "completing"] as const) {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks({ kind: scheduleTaskKind, status, abortRequested: false }, totalLimit, cursor);
      yield* page.items as Job[];
      cursor = page.next;
    } while (cursor);
  }
}

function validPrompt(content: string) {
  if (!content.trim() || Buffer.byteLength(content) > scheduledPromptBytes) {
    throw new HttpError(400, `Expected non-empty prompt text of at most ${scheduledPromptBytes} UTF-8 bytes`);
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(content)) {
    throw new HttpError(400, "A scheduled prompt can contain line breaks and tabs, but no other control characters");
  }
  if (isUpgradeCommand(content) || appCommand(content)) throw new HttpError(400, "Operator commands cannot be scheduled");
}

/** Create and arm a schedule for a model tool call. A call replayed after a restart returns the schedule it made. */
export function createSchedule(task: ScheduleTask, branch: Conversation, call: ScheduleCall, args: { content: string; time: ScheduleTime },
  now: number, context: Context): Promise<Schedule> {
  const key = createHash("sha256").update(JSON.stringify([branch.id, call.taskId, call.callId])).digest("hex");
  return branch.commit(async tx => {
    const source = await tx.doc(Source, key, null);
    if (source.id !== undefined) return view(tx, await lookup(tx, branch.id, source.id), now);
    if ((await tx.doc(BranchDoc, branch.id)).archived) throw new HttpError(409, "Cannot schedule a prompt in an archived branch");
    validPrompt(args.content);
    const definition: Definition = { content: args.content, ...resolveScheduleTime(args.time, now) };
    let total = 0;
    let local = 0;
    for await (const job of liveJobs(tx)) {
      if (!isPending(job, await tx.doc(Source, job.input.key, null))) continue;
      if (++total >= totalLimit || (job.conversationId === branch.id && ++local >= branchLimit)) {
        throw new HttpError(409, `Schedule limit reached (${branchLimit} per branch, ${totalLimit} in total). Cancel one first.`);
      }
    }
    const id = await createScheduleTask(tx, task, branch.id, { ...definition, key });
    const schedule: Schedule = { ...describe(id, branch.id, definition, definition.dueAt), status: "pending", late: false };
    return schedule;
  }, context);
}

export async function scheduleSummary(tx: Tx, now: number) {
  const rows = new Map<ConversationId, ScheduleSummary>();
  for await (const job of liveJobs(tx)) {
    const source = await tx.doc(Source, job.input.key, null);
    if (!isPending(job, source)) continue;
    const id = job.conversationId;
    const dueAt = dueOf(job, source);
    const row = rows.get(id);
    if (row) {
      row.count++;
      row.dueAt = Math.min(row.dueAt, dueAt);
      row.late ||= dueAt < now;
    } else {
      const [doc, record] = await Promise.all([tx.doc(BranchDoc, id), tx.conversation(id)]);
      if (!record || record.owner || doc.archived) continue;
      rows.set(id, { id, title: doc.title || (id === ROOT_CONVERSATION_ID ? ROOT_TITLE : `Branch ${id}`), count: 1, dueAt, late: dueAt < now });
    }
  }
  return { branches: [...rows.values()].sort((a, b) => a.dueAt - b.dueAt || a.id - b.id) };
}

function queuedState(submission: SubmissionRecord | undefined) {
  return submission?.status === "queued" ? "queued" : submission?.entry !== undefined ? "submitted" : "not_posted";
}

function editState(job: Job, source: SourceState): NonNullable<Schedule["edit"]> {
  const dueAt = dueOf(job, source);
  return { revision: `${source.revision ?? 0}:${dueAt}`, local: localTime(dueAt, (source.definition ?? job.input).zone) };
}

/** The current task of the schedule with this ID, which is the ID of its first task. */
async function lookup(tx: Tx, branchId: ConversationId, id: number) {
  const original = await tx.task(id as TaskId) as Job | undefined;
  if (!original || original.kind !== scheduleTaskKind || original.conversationId !== branchId || original.input.logicalId !== undefined) {
    throw new HttpError(404, "Schedule not found in this branch");
  }
  const source = await tx.doc(Source, original.input.key, null);
  return source.activeTask === undefined ? original : await tx.task(source.activeTask) as Job;
}

async function view(tx: Tx, job: Job, now: number, editable = false): Promise<Schedule> {
  const { conversationId: branchId, state } = job;
  const source = await tx.doc(Source, job.input.key, null);
  const id = logicalId(job);
  const dueAt = dueOf(job, source);
  const base: Omit<Schedule, "status" | "late"> = describe(id, branchId, source.definition ?? job.input, dueAt);
  const last = source.last;
  if (last && "skipped" in last) base.last = { dueAt: last.dueAt, status: last.skipped };
  else if (last) {
    const submission = await tx.submission(last.submissionId);
    base.last = { dueAt: last.dueAt, status: queuedState(submission), admittedAt: last.admittedAt, unanswered: submission?.status === "unanswered" };
  }
  if (!base.recurrence) {
    const submission = await tx.submissionByRequest(branchId, requestId(id));
    const admittedAt = state.outcome?.result?.admittedAt;
    if (submission) return {
      ...base, submissionId: submission.id, ...(submission.entry === undefined ? {} : { entryId: submission.entry }),
      ...(admittedAt === undefined ? {} : { admittedAt }), late: admittedAt !== undefined && admittedAt > dueAt + lateGraceMs,
      status: queuedState(submission), unanswered: submission.status === "unanswered",
    };
  }
  if (source.cancelledAt !== undefined) return { ...base, status: "cancelled", late: false, cancelledAt: source.cancelledAt };
  if (state.outcome !== undefined || job.abortRequested) return { ...base, status: "failed", late: false,
    ...(job.id === id ? {} : { taskId: job.id }) };
  return { ...base, status: "pending", late: now > dueAt, ...(editable ? { edit: editState(job, source) } : {}) };
}

/** Pending schedules by next run, then recent outcomes, newest first. */
export function listSchedules(branch: Conversation, now: number, context = ctx) {
  return branch.commit(async tx => {
    const doc = await tx.doc(BranchDoc, branch.id);
    await settleEnded(tx, doc);
    const read = async (ids: readonly TaskId[] = []) => {
      const jobs = await Promise.all(ids.map(id => tx.task(id) as Promise<Job | undefined>));
      return Promise.all(jobs.filter(job => job !== undefined).map(job => view(tx, job, now, !doc.archived)));
    };
    const pending = (await read(doc.outstandingSchedules)).sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
    return { jobs: [...pending, ...await read(doc.recentSchedules)] };
  }, context);
}

const editSchema = obj({ revision: str({ maxLength: 40 }), content: opt(str({ maxLength: scheduledPromptBytes })),
  time: opt(scheduleEditTimeSchema) });
const editValidator = compile(editSchema);
export type SchedulePatch = Static<typeof editSchema>;

export function schedulePatch(body: unknown): SchedulePatch {
  if (!editValidator.check(body)) throw new HttpError(400, "Expected a schedule revision and optional prompt or date/time and recurrence changes");
  return body;
}

/** Change a pending schedule under the same ID. `retired` is a replaced task for the host to abort. */
export function editSchedule(task: ScheduleTask, branch: Conversation, id: number, patch: SchedulePatch, now: number, context = ctx) {
  return branch.commit(async tx => {
    const job = await lookup(tx, branch.id, id);
    const doc = await tx.doc(BranchDoc, branch.id);
    if (doc.archived) throw new HttpError(409, "Cannot edit a schedule in an archived branch");
    const source = await tx.doc(Source, job.input.key, null);
    const current = await view(tx, job, now, true);
    if (current.submissionId !== undefined) throw new HttpError(409, "This prompt was already admitted and cannot be edited");
    if (!current.edit) throw new HttpError(409, "This schedule is no longer pending");
    if (patch.revision !== current.edit.revision) throw new HttpError(409, "This schedule changed or ran since you opened it");
    const old = source.definition ?? job.input;
    const time = patch.time && resolveEditedTime(patch.time, current, now);
    if (patch.content !== undefined) validPrompt(patch.content);
    const content = patch.content ?? old.content;
    if (!time && content === old.content) return { schedule: current };

    const { dueAt, zone, recurrence } = time ?? { ...old, dueAt: current.dueAt };
    const definition: Definition = { content, dueAt, zone, ...(recurrence ? { recurrence: { ...recurrence } } : {}) };
    // A task reads this record when it wakes. Only one parked later than the new time needs replacing.
    const replace = time !== undefined && job.state.status === "sleeping" && dueAt < (job.state.until ?? Infinity);
    source.revision = (source.revision ?? 0) + 1;
    source.nextDueAt = dueAt;
    source.definition = definition;
    const schedule: Schedule = { ...describe(logicalId(job), branch.id, definition, dueAt), ...(current.last ? { last: current.last } : {}),
      status: "pending", late: now > dueAt, edit: editState(job, source) };
    if (!replace) return { schedule };

    const active = await tx.createTask(task, { ...definition, key: job.input.key, logicalId: logicalId(job) },
      { ownership: { kind: "conversation" }, background: true });
    source.activeTask = active;
    doc.outstandingSchedules = (doc.outstandingSchedules ?? []).map(other => other === job.id ? active : other);
    return { schedule, retired: job.id };
  }, context);
}

async function markCancelled(tx: Tx, job: Job, now: number): Promise<Schedule> {
  const current = await view(tx, job, now);
  if (current.status !== "pending") return current;
  cancel(await tx.doc(Source, job.input.key, null), await tx.doc(BranchDoc, job.conversationId), job.id, now);
  return { ...current, status: "cancelled", late: false, cancelledAt: now };
}

/** Stop future runs. Cancelling a cancelled schedule again succeeds. `retired` is the task for the host to abort. */
export function cancelSchedule(branch: Conversation, id: number, now: number, context = ctx) {
  return branch.commit(async tx => {
    const job = await lookup(tx, branch.id, id);
    const schedule = await markCancelled(tx, job, now);
    if (schedule.submissionId !== undefined) throw new HttpError(409, "This prompt was already admitted; normal queue and Abort rules apply");
    if (schedule.status !== "cancelled") throw new HttpError(409, "This schedule is no longer pending");
    return { schedule, retired: job.id };
  }, context);
}

async function* outstandingJobs(tx: Tx, doc: BranchState) {
  for (const id of [...doc.outstandingSchedules ?? []]) {
    const job = await tx.task(id) as Job | undefined;
    if (job) yield job;
  }
}

/** Use the same pending status as cancellation, not the size of the index (which can include ended tasks). */
export async function hasPendingBranchSchedules(tx: Tx, doc: BranchState, now: number) {
  for await (const job of outstandingJobs(tx, doc)) {
    if ((await view(tx, job, now)).status === "pending") return true;
  }
  return false;
}

/** Called in the same commit that archives the branch, under the admission line. */
export async function cancelBranchSchedules(tx: Tx, doc: BranchState, now: number) {
  const cancelled: TaskId[] = [];
  for await (const job of outstandingJobs(tx, doc)) {
    if ((await markCancelled(tx, job, now)).status === "cancelled") cancelled.push(job.id);
  }
  return cancelled;
}
