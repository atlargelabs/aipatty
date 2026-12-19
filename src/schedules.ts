import { BACKGROUND_CONTEXT as ctx, type Context } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import { defineDocFamily, defineExtension, defineSignal, defineTask, defineTool, GenerationTask, hook, InboxDoc, LiveDoc, ROOT_CONVERSATION_ID,
  type Conversation, type ConversationId, type Cursor, type EntryId, type EntryRecord, type GenerationCheckpoint, type HookApi,
  type SubmissionId, type SubmissionRecord, type TaskId, type TaskRecord, type Tx,
} from "@earendil-works/pi-durable";
import { compile, int, lit, obj } from "@earendil-works/pi-schema";
import { createHash } from "node:crypto";
import { BranchDoc, ROOT_TITLE, type BranchState } from "./branches.ts";
import { HttpError } from "./http.ts";
import { quoteNonPeerDraft } from "./peers.ts";
import { displayInstant, displayPattern, localTime, nextOccurrence, resolveEditedTime, resolveScheduleTime, serverZone } from "./schedule-time.ts";
import { createSchema, editSchema, messageTrigger, resolveEnd, type End, type ScheduleArgs, type SchedulePatch } from "./schedule-triggers.ts";
import { queued, strictArguments } from "./tools.ts";
import { isScheduleSeries, scheduledEntryKind, scheduledPromptBytes, scheduleOrder, type Schedule, type ScheduleMessages, type ScheduleSummary } from "./web/shared.ts";

export type { SchedulePatch } from "./schedule-triggers.ts";

export const scheduleTaskKind = "aipatty.schedule-dispatch";
const scheduleTaskVersion = 2; // An older dispatcher must not treat a message schedule as an overdue clock prompt.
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

type Definition = { content: string; dueAt?: number; zone: string; recurrence?: Schedule["recurrence"]; messages?: ScheduleMessages; end?: End };
type Input = Definition & { key: string; logicalId?: TaskId };
type Progress = { through: number; remaining: number; due?: EntryId };
type Nudge = { entryId: EntryId; placedAt: number };
type SourceState = { id?: TaskId; activeTask?: TaskId; definition?: Definition; revision?: number; cancelledAt?: number;
  nextDueAt?: number; last?: Occurrence; lastAdmitted?: { id: SubmissionId; dueAt: number };
  progress?: Progress; delivered?: number; uncredited?: SubmissionId; disabled?: Schedule["disabled"];
  held?: { dueAt: number; content: string }; lastNudge?: Nudge; completed?: Nudge };
type Skip = Extract<NonNullable<Schedule["last"]>["status"], `skipped_${string}`>;
type Occurrence = { dueAt: number; skipped: Skip | "not_posted" } | { dueAt: number; admittedAt: number; submissionId: SubmissionId };
type Checkpoint = { phase: "wake" };
type Receipt = { admittedAt?: number };
type Job = TaskRecord<Input, Checkpoint, Receipt>;
/** The ID the operator sees. It stays the first task's when an edit replaces the task. */
const logicalId = (job: Job) => job.input.logicalId ?? job.id;
const definitionOf = (job: Job, source: SourceState) => source.definition ?? job.input;
const isRetired = (job: Job, source: SourceState) => source.cancelledAt !== undefined || source.disabled !== undefined || source.completed !== undefined
  || (source.activeTask ?? logicalId(job)) !== job.id;
const isPending = (job: Job, source: SourceState) => !isRetired(job, source) && !job.abortRequested && !job.state.outcome;
const dueOf = (job: Job, source: SourceState) => source.nextDueAt ?? definitionOf(job, source).dueAt;
const deadlineOf = (job: Job, source: SourceState) => definitionOf(job, source).end?.deadline?.at ?? Infinity;
const cutoffReached = (job: Job, source: SourceState, now: number) => now >= deadlineOf(job, source);
const deliveryLimitReached = (end: End | undefined, source: SourceState) => end?.deliveries !== undefined && (source.delivered ?? 0) >= end.deliveries;

type DispatchGate = "ready" | "unavailable";
/** Same host line as abort, model/app changes and upgrade, including the check and admission commit. */
export type ScheduleDispatch = (id: ConversationId, context: Context,
  run: (branch: Conversation, gate: DispatchGate) => Promise<SubmissionId | undefined>) => Promise<void>;
export type ScheduleCall = { conversationId: ConversationId; taskId: TaskId; callId: string };
export type ScheduleTools = {
  createSchedule(call: ScheduleCall, args: ScheduleArgs, context: Context): Promise<Schedule>;
  listBranchSchedules(id: ConversationId, context: Context): Promise<ReturnType<typeof scheduleChatList>>;
  cancelScheduleInChat(id: ConversationId, schedule: number, context: Context): Promise<Schedule>;
  beforeRequest(api: HookApi, context: Context): Promise<UserMessage[]>;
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
  withdrawHeld(source);
  source.cancelledAt = now;
  settle(doc, id);
}

function terminal(admittedAt?: number) {
  return { status: "terminal", outcome: { status: "completed", result: admittedAt === undefined ? {} : { admittedAt } } } as const;
}

// A message task with no deadline parks indefinitely. The request hook deals with progress; cancellation,
// completion and edits that add a deadline release/replace the parked task without polling it.
const parkedSchedule = defineSignal({ name: "aipatty.schedule-park", version: 1, schema: lit(true) }).key("parked");
function sleepUntil(until: number) {
  return { status: "sleeping", checkpoint: { phase: "wake" }, ...(Number.isFinite(until) ? { until } : { signals: [parkedSchedule] }) } as const;
}

function withdrawHeld(source: SourceState) {
  if (!source.held) return;
  source.last = { dueAt: source.held.dueAt, skipped: "not_posted" };
  delete source.held;
}

function disable(source: SourceState, doc: BranchState, id: TaskId, reason: NonNullable<Schedule["disabled"]>["reason"], at: number) {
  withdrawHeld(source);
  source.disabled = { at, reason };
  settle(doc, id);
}

/** The unbounded clock path keeps legacy Durable follow-up admission. Credit that input only once it has an entry. */
async function creditPlacement(tx: Tx, source: SourceState) {
  if (source.uncredited === undefined) return;
  const submission = await tx.submission(source.uncredited);
  if (submission?.entry !== undefined) source.delivered = (source.delivered ?? 0) + 1;
  if (submission?.status !== "queued") delete source.uncredited;
}

/** All dispatch decisions, placement (or legacy admission), cursor and receipt are one commit. */
async function wake(tx: Tx, job: Job, branch: Conversation, gate: DispatchGate, clock: () => number) {
  const source = await tx.doc(Source, job.input.key, null);
  // A cancelled or replaced task can wake before its abort lands.
  if (isRetired(job, source)) return { state: terminal() };
  const doc = await tx.doc(BranchDoc, branch.id);
  const id = logicalId(job);
  const { content, recurrence: rule, messages, end } = definitionOf(job, source);
  const deadline = deadlineOf(job, source);
  const wait = (until = Infinity) => ({ state: sleepUntil(Math.min(until, deadline)) });
  const expire = () => {
    disable(source, doc, job.id, "deadline", deadline);
    return { state: terminal() };
  };
  if (clock() >= deadline) return expire();
  if (doc.archived) {
    cancel(source, doc, job.id, clock());
    return { state: terminal() };
  }
  if (messages) return wait();
  const next = dueOf(job, source)!;
  if (!source.held && clock() < next) return wait(next);
  const priorQueued = source.lastAdmitted !== undefined && (await tx.submission(source.lastAdmitted.id))?.status === "queued";
  await creditPlacement(tx, source);
  const held = source.held;
  const bounded = end !== undefined || held !== undefined;
  const canPlace = !bounded || await clockCanPlace(tx, branch.id);
  const admit = (body: string, slot: number) => branch.admit(tx, quoteNonPeerDraft({ type: "input", content: body,
    requestId: requestId(id, rule && slot), whenBusy: bounded ? "reject" : "followUp",
    entry: { kind: scheduledEntryKind, data: { scheduleId: id, dueAt: slot } } }));

  if (!rule) {
    // A one-shot runs once, however late: it waits for the server and for an earlier occurrence still in the queue.
    const now = clock();
    if (now < next) return wait(next);
    if (gate !== "ready" || priorQueued) return wait(now + retryMs);
    settle(doc, job.id);
    const submitted = await admit(content, next);
    if (source.delivered !== undefined) source.uncredited = submitted; // A former series keeps its placement total.
    return { state: terminal(now), submitted };
  }
  let dueAt = held?.dueAt ?? next;
  // After downtime, look forward from the on-time window, never through a backlog of old slots.
  const atWake = clock();
  if (!held && atWake > dueAt + recurringWindowMs) {
    const current = nextOccurrence(rule, atWake - recurringWindowMs - 1);
    if (current <= atWake) dueAt = current;
  }
  // An edit after a backward jump can encounter a previously admitted slot. Durable would return the
  // existing submission ID, not make a new placement. Don't count or observe the old admission again.
  const existing = await tx.submissionByRequest(branch.id, requestId(id, dueAt));
  const now = clock();
  if (now >= deadline) return expire();
  if (deliveryLimitReached(end, source)) {
    disable(source, doc, job.id, "delivery_limit", now);
    return { state: terminal() };
  }
  if (now < dueAt) return wait(dueAt); // Also true of a held slot after a backward clock jump.
  if (held && (gate !== "ready" || !canPlace)) return wait(now + retryMs);
  source.nextDueAt = held && next > now ? next : nextOccurrence(rule, now);
  if (existing) {
    delete source.held;
    return wait(source.nextDueAt);
  }
  if (!held) {
    const skipped: Skip | undefined = now > dueAt + recurringWindowMs ? "skipped_late"
      : gate !== "ready" ? "skipped_unavailable" : priorQueued ? "skipped_queued" : undefined;
    if (skipped) {
      source.last = { dueAt, skipped };
      return wait(source.nextDueAt);
    }
    if (!canPlace) {
      source.held = { dueAt, content };
      return wait(now + retryMs);
    }
  }
  const submitted = await admit(held?.content ?? content, dueAt);
  if (held) {
    delete source.held;
    source.revision = (source.revision ?? 0) + 1;
  }
  source.lastAdmitted = { id: submitted, dueAt };
  source.last = { dueAt, submissionId: submitted, admittedAt: now };
  if (bounded) {
    source.delivered = (source.delivered ?? 0) + 1;
    if (deliveryLimitReached(end, source)) {
      disable(source, doc, job.id, "delivery_limit", now);
      return { state: terminal(), submitted };
    }
  } else if (source.delivered !== undefined) source.uncredited = submitted;
  return { ...wait(source.nextDueAt), submitted };
}

/** Durable 1.10 cannot veto placement out of pi.inbox. A held clock input can only be admitted if it places at once. */
async function clockCanPlace(tx: Tx, id: ConversationId) {
  return !(await tx.doc(LiveDoc, id)).run && !(await tx.doc(InboxDoc, id)).items.length;
}

async function firstHeldClockSlot(tx: Tx, branch: ConversationId, now: number) {
  const doc = await tx.doc(BranchDoc, branch);
  if (doc.archived) return;
  let first: { job: Job; dueAt: number } | undefined;
  for await (const job of outstandingJobs(tx, doc)) {
    const source = await tx.doc(Source, job.input.key, null);
    if (source.held && source.held.dueAt <= now && isPending(job, source) && !cutoffReached(job, source, now)
      && (!first || source.held.dueAt < first.dueAt)) {
      first = { job, dueAt: source.held.dueAt };
    }
  }
  return first;
}

export async function hasHeldClockSlot(tx: Tx, id: ConversationId, now: number) {
  return (await firstHeldClockSlot(tx, id, now)) !== undefined;
}

/** A hint from a committed idle transition. The same dispatch path checks eligibility again in the commit. */
export async function releaseHeldClockSlot(tx: Tx, branch: Conversation, clock: () => number) {
  if (!await clockCanPlace(tx, branch.id)) return;
  const first = await firstHeldClockSlot(tx, branch.id, clock());
  if (!first) return;
  const step = await wake(tx, first.job, branch, "ready", clock);
  return { submitted: "submitted" in step ? step.submitted : undefined, retired: step.state.status === "terminal" ? first.job.id : undefined };
}

export function scheduling(dispatch: ScheduleDispatch, tools: () => ScheduleTools) {
  const task = defineTask<Input, Checkpoint, Receipt, object>({
    name: scheduleTaskKind, version: scheduleTaskVersion,
    initial: () => ({ phase: "wake" }),
    migrate(input, _checkpoint, version) {
      if (version !== 1) throw new Error(`Unsupported schedule task version ${version}`);
      return { input: input as Input, checkpoint: { phase: "wake" } };
    },
    phases: {
      async wake(job, runtime, context) {
        await queued(dispatch(job.conversationId, context, async (branch, gate) => {
          let submitted: SubmissionId | undefined;
          await runtime.commit(async tx => {
            const step = await wake(tx, job, branch, gate, () => runtime.now());
            if ("submitted" in step) submitted = step.submitted;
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
    description: "Schedule a text prompt in this branch. Supply exactly one trigger: time or messages. "
      + "For 'after 10 more messages' use messages:{kind:'after',count:10}; for 'every 50 messages' use kind:'every'. "
      + "Count new saved User/Assistant messages from creation across turns. A message reminder never starts a turn; if due, it waits for real work. "
      + "Clock schedules keep the same time format (relative minutes, local date/time, or daily/weekday/weekly recurrence). "
      + "A recurring schedule may set end:{deadline:'YYYY-MM-DDTHH:mm',deliveries:10} with either or both fields; the first reached ends it. "
      + "Times, including the deadline, use the trigger's named IANA zone or the server's zone. Call list_schedules if you need the current date, time or zone. "
      + "It is saved and armed at once: do not ask for confirmation unless the request is unclear. They can edit or cancel it under Schedules. "
      + "For another branch, ask them to send the request there. Text only: no attachments or /commands. "
      + "Report the schedule ID and nextRun or messageProgress, and any end conditions.",
    parameters: createSchema,
    prepareArguments: strictArguments(createSchema),
    callers: ["model"], replay: "safe",
    async execute(args, api, context) {
      return output(forChat(await queued(tools().createSchedule(api, args, context), context)));
    },
  });
  const list = defineTool({
    name: "list_schedules",
    description: "Read this branch's pending schedules and recent outcomes, with their numeric IDs, times or message progress, end conditions and prompt previews. "
      + "Also returns the server's current date, time and zone. Never changes a schedule's settings.",
    parameters: obj({}), callers: ["model"], replay: "safe",
    async execute(_args, api, context) {
      return output(await queued(tools().listBranchSchedules(api.conversationId, context), context));
    },
  });
  const remove = defineTool({
    name: "cancel_schedule",
    description: "Cancel a pending schedule in this branch, including all future runs of a series. "
      + "If the operator did not give its ID and more than one could be meant, list the schedules and ask which. "
      + "A waiting reminder or unplaced bounded clock slot is discarded. Inputs already admitted to the normal queue or placed are not withdrawn.",
    parameters: obj({ id: int({ minimum: 1, description: "The schedule ID" }) }), callers: ["model"], replay: "safe",
    async execute({ id }, api, context) {
      return output(forChat(await queued(tools().cancelScheduleInChat(api.conversationId, id, context), context)));
    },
  });
  return { task, extension: defineExtension({ name: "aipatty-scheduling", tasks: [task], tools: [create, list, remove],
    hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, api, context) {
        const nudges = await tools().beforeRequest(api, context);
        if (nudges.length) return { messages: [...messages, ...nudges] };
      },
    })],
  }) };
}

type ScheduleTask = ReturnType<typeof scheduling>["task"];

/** What chat is shown: the next run as text, and in a list only the start of a long prompt. */
function forChat({ edit: _edit, ...job }: Schedule, preview = false) {
  const content = preview && job.content.length > previewChars ? `${job.content.slice(0, previewChars)}…` : job.content;
  const next = job.status !== "pending" ? {} : job.messages ? { messageProgress: job.messages.waiting
    ? "Due; waiting for branch activity" : `${job.messages.remaining} ${job.messages.remaining === 1 ? "message" : "messages"} remaining` }
    : job.waitingSince !== undefined ? { nextRun: "Due; waiting for the branch to become idle" }
      : { nextRun: displayInstant(job.dueAt!, job.zone) };
  return { ...job, content, ...next };
}

export function scheduleChatList(jobs: Schedule[], now: number) {
  return { now: displayInstant(now, serverZone), zone: serverZone, jobs: jobs.map(job => forChat(job, true)) };
}

function describe(id: TaskId, branchId: ConversationId, { content, zone, recurrence, messages, end }: Definition,
  dueAt: number | undefined, source: SourceState) {
  const deadline = end?.deadline;
  return { id, branchId, content, zone, ...(dueAt === undefined ? {} : { dueAt }),
    ...(recurrence ? { recurrence: { ...recurrence }, displayTime: displayPattern(recurrence) } : {}),
    ...(messages ? { messages: { ...messages, remaining: source.completed || source.progress?.due !== undefined
      ? 0 : source.progress?.remaining ?? messages.count, waiting: source.progress?.due !== undefined } } : {}),
    ...(end ? { end: { ...(end.deliveries === undefined ? {} : { deliveries: end.deliveries }), ...(deadline ? {
      deadline: { ...deadline, local: localTime(deadline.at, deadline.zone), display: displayInstant(deadline.at, deadline.zone) },
    } : {}) } } : {}),
    ...(source.delivered === undefined ? {} : { delivered: source.delivered }),
    ...(source.held ? { waitingSince: source.held.dueAt } : {}),
  };
}

/** Every read comes before the task is created: Durable refuses task reads after a commit's first table write. */
export async function createScheduleTask(tx: Tx, task: ScheduleTask, branch: ConversationId, input: Input) {
  const doc = await tx.doc(BranchDoc, branch);
  const source = await tx.doc(Source, input.key, null);
  await settleEnded(tx, doc);
  if (input.messages) source.progress = await armProgress(tx, branch, input.messages.count);
  if (isScheduleSeries(input) || input.messages) source.delivered = 0;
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
  if (!content.trim() || !content.isWellFormed() || Buffer.byteLength(content) > scheduledPromptBytes) {
    throw new HttpError(400, `Expected non-empty prompt text of at most ${scheduledPromptBytes} UTF-8 bytes`);
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(content)) {
    throw new HttpError(400, "A scheduled prompt can contain line breaks and tabs, but no other control characters");
  }
  if (/^\/[\p{L}][\p{L}\p{N}_-]*(?=\s|$)/u.test(content.trimStart())) throw new HttpError(400, "Operator commands cannot be scheduled");
}

/** Create and arm a schedule for a model tool call. A call replayed after a restart returns the schedule it made. */
export function createSchedule(task: ScheduleTask, branch: Conversation, call: ScheduleCall, args: ScheduleArgs,
  now: number, context: Context): Promise<Schedule> {
  const key = createHash("sha256").update(JSON.stringify([branch.id, call.taskId, call.callId])).digest("hex");
  return branch.commit(async tx => {
    const source = await tx.doc(Source, key, null);
    if (source.id !== undefined) return view(tx, await lookup(tx, branch.id, source.id), now);
    if ((await tx.doc(BranchDoc, branch.id)).archived) throw new HttpError(409, "Cannot schedule a prompt in an archived branch");
    validPrompt(args.content);
    if ((args.time === undefined) === (args.messages === undefined)) throw new HttpError(400, "Supply exactly one trigger: time or messages");
    const definition: Definition = { content: args.content, ...(args.messages ? messageTrigger(args.messages) : resolveScheduleTime(args.time!, now)) };
    const end = resolveEnd(args.end, undefined, definition.zone, isScheduleSeries(definition), now);
    if (end) definition.end = end;
    let total = 0;
    let local = 0;
    for await (const job of liveJobs(tx)) {
      const other = await tx.doc(Source, job.input.key, null);
      if (!isPending(job, other) || cutoffReached(job, other, now)) continue;
      if (++total >= totalLimit || (job.conversationId === branch.id && ++local >= branchLimit)) {
        throw new HttpError(409, `Schedule limit reached (${branchLimit} per branch, ${totalLimit} in total). Cancel one first.`);
      }
    }
    const id = await createScheduleTask(tx, task, branch.id, { ...definition, key });
    const schedule: Schedule = { ...describe(id, branch.id, definition, definition.dueAt, source), status: "pending", late: false };
    return schedule;
  }, context);
}

export async function scheduleSummary(tx: Tx, now: number) {
  const rows = new Map<ConversationId, ScheduleSummary>();
  for await (const job of liveJobs(tx)) {
    const source = await tx.doc(Source, job.input.key, null);
    if (!isPending(job, source) || cutoffReached(job, source, now)) continue;
    const id = job.conversationId;
    let row = rows.get(id);
    if (!row) {
      const [doc, record] = await Promise.all([tx.doc(BranchDoc, id), tx.conversation(id)]);
      if (!record || record.owner || doc.archived) continue;
      row = { id, title: doc.title || (id === ROOT_CONVERSATION_ID ? ROOT_TITLE : `Branch ${id}`), count: 0, late: false };
      rows.set(id, row);
    }
    row.count++;
    const dueAt = source.held?.dueAt ?? dueOf(job, source);
    if (dueAt === undefined) row.messageCount = (row.messageCount ?? 0) + 1;
    else {
      row.dueAt = Math.min(row.dueAt ?? Infinity, dueAt);
      row.late ||= dueAt < now;
    }
  }
  return { branches: [...rows.values()].sort(scheduleOrder) };
}

async function armProgress(tx: Tx, conversationId: ConversationId, remaining: number): Promise<Progress> {
  // Raw tail, not the current model context or the start of the creating tool's run. The tool-calling
  // assistant entry is already committed; the next qualifying entry, including the confirmation, counts.
  return { through: (await tx.latestEntryId(conversationId)) ?? 0, remaining };
}

function qualifyingMessages(entry: EntryRecord, branchId: ConversationId) {
  // An Assistant object with only tool calls still counts once. Durable materializes failed/aborted
  // streaming partials as pi.assistant entries; their stop reasons distinguish them from completed messages.
  if (entry.conversationId !== branchId || entry.kind === scheduledEntryKind || entry.head !== undefined || entry.edits !== undefined
    || entry.kind.startsWith("pi.") && entry.kind !== "pi.user" && entry.kind !== "pi.assistant") return 0;
  return (entry.model ?? []).filter(message => message.role === "user" || message.role === "assistant"
    && message.stopReason !== "aborted" && message.stopReason !== "error" && message.stopReason !== "deferred").length;
}

type MessageJob = { job: Job; source: SourceState; trigger: ScheduleMessages; progress: Progress };
/** One indexed, bounded pass for all message schedules on the branch, over saved entries only. */
async function advanceMessages(tx: Tx, branchId: ConversationId, doc: BranchState, now: number, upper?: EntryId) {
  const jobs: MessageJob[] = [];
  if (!doc.archived) for await (const job of outstandingJobs(tx, doc)) {
    if (!job.input.messages) continue;
    const source = await tx.doc(Source, job.input.key, null);
    const trigger = definitionOf(job, source).messages;
    if (trigger && source.progress && isPending(job, source) && !cutoffReached(job, source, now)) {
      jobs.push({ job, source, trigger, progress: source.progress });
    }
  }
  if (!jobs.length) return { jobs };
  const through = Math.min(...jobs.map(({ progress }) => progress.through));
  const upperBound = upper ?? await tx.latestEntryId(branchId);
  if (upperBound === undefined || through >= upperBound) return { jobs };
  const page = await tx.scanEntries({ conversationId: branchId, minEntryId: (through + 1) as EntryId, maxEntryId: upperBound, order: "ascending" }, 256);
  const tail = page.items.at(-1)?.id;
  if (!tail) return { jobs };
  const qualifying: EntryId[] = [];
  for (const entry of page.items) {
    const count = qualifyingMessages(entry, branchId);
    for (let i = 0; i < count; i++) qualifying.push(entry.id);
  }
  for (const { progress, trigger } of jobs) {
    if (progress.through >= tail) continue;
    const messages = qualifying.filter(id => id > progress.through);
    progress.through = tail;
    if (messages.length < progress.remaining) progress.remaining -= messages.length;
    else {
      // Keep exactly one due occurrence, but advance to the next fixed milestone even while it waits.
      progress.due ??= messages[progress.remaining - 1];
      progress.remaining = trigger.count - (messages.length - progress.remaining) % trigger.count;
    }
  }
  return { jobs, more: page.next === undefined ? undefined : upperBound };
}

/** Only called by GenerationTask.beforeRequest, after Durable decided an existing generation owes a request. */
export async function placeMessageReminder(tx: Tx, id: ConversationId, generation: TaskId, clock: () => number, upper?: EntryId) {
  const doc = await tx.doc(BranchDoc, id);
  const { jobs, more } = await advanceMessages(tx, id, doc, clock(), upper);
  // On an unusually large suffix, yield both lines between batches. Catch up only through the original
  // snapshot; a continuous stream of writes can't keep this request waiting for a moving target.
  if (more !== undefined) return { more };
  const due = jobs.filter(({ progress }) => progress.due !== undefined)
    .sort((a, b) => a.progress.due! - b.progress.due! || logicalId(a.job) - logicalId(b.job));
  if (!due.length) return;
  const task = await tx.task(generation);
  const run = (await tx.doc(LiveDoc, id)).run;
  const phase = task?.state.checkpoint as GenerationCheckpoint | undefined;
  if (task?.kind !== GenerationTask.definition.name || task.state.status !== "running" || task.abortRequested
    || task.conversationId !== id || phase?.phase !== "request" || run?.taskId !== generation || run.afterRun || run.yield) return;
  const now = clock();
  const candidate = due.find(({ job, source }) => !cutoffReached(job, source, now));
  if (!candidate) return;
  const { job, source, trigger, progress } = candidate;
  const { content, end } = definitionOf(job, source);
  const draft = quoteNonPeerDraft({ type: "input", content, entry: { kind: scheduledEntryKind, data: { scheduleId: logicalId(job) } } });
  const message: UserMessage = { role: "user", content: draft.content, timestamp: now };
  // The request's cutoff is already pinned. Persist the entry as history for future cutoffs and add the
  // same message to this request after peer verification. No inbox item, submit, yield, or new generation.
  const { id: entryId } = await tx.appendEntry(id, { ...draft.entry!, model: [message] });
  const receipt = { entryId, placedAt: now };
  source.delivered = (source.delivered ?? 0) + 1;
  source.revision = (source.revision ?? 0) + 1;
  delete progress.due;
  let retired: TaskId | undefined;
  if (trigger.kind === "after") {
    source.completed = receipt;
    settle(doc, job.id);
    retired = job.id;
  } else {
    source.lastNudge = receipt;
    if (deliveryLimitReached(end, source)) {
      disable(source, doc, job.id, "delivery_limit", now);
      retired = job.id;
    }
  }
  return { message, retired };
}

function queuedState(submission: SubmissionRecord | undefined) {
  return submission?.status === "queued" ? "queued" : submission?.entry !== undefined ? "submitted" : "not_posted";
}

function editState(job: Job, source: SourceState): NonNullable<Schedule["edit"]> {
  const dueAt = dueOf(job, source);
  return { revision: `${source.revision ?? 0}:${dueAt ?? "messages"}`,
    ...(dueAt === undefined ? {} : { local: localTime(dueAt, definitionOf(job, source).zone) }) };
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
  await creditPlacement(tx, source);
  const base: Omit<Schedule, "status" | "late"> = describe(id, branchId, definitionOf(job, source), dueAt, source);
  if (source.completed) return { ...base, status: "submitted", late: false, entryId: source.completed.entryId, admittedAt: source.completed.placedAt };
  if (source.lastNudge) base.last = { ...source.lastNudge, status: "submitted" };
  const last = source.last;
  if (last && "skipped" in last) base.last = { dueAt: last.dueAt, status: last.skipped };
  else if (last) {
    const submission = await tx.submission(last.submissionId);
    base.last = { dueAt: last.dueAt, status: queuedState(submission), admittedAt: last.admittedAt, unanswered: submission?.status === "unanswered" };
  }
  if (!base.recurrence && !base.messages) {
    const submission = await tx.submissionByRequest(branchId, requestId(id));
    const admittedAt = state.outcome?.result?.admittedAt;
    if (submission) return {
      ...base, submissionId: submission.id, ...(submission.entry === undefined ? {} : { entryId: submission.entry }),
      ...(admittedAt === undefined ? {} : { admittedAt }), late: admittedAt !== undefined && admittedAt > dueAt! + lateGraceMs,
      status: queuedState(submission), unanswered: submission.status === "unanswered",
    };
  }
  const disabled = source.disabled ?? (isPending(job, source) && cutoffReached(job, source, now)
    ? { at: deadlineOf(job, source), reason: "deadline" as const } : undefined);
  if (disabled) {
    delete base.waitingSince;
    if (base.messages) base.messages.waiting = false;
    return { ...base, status: "disabled", disabled: { ...disabled }, late: false };
  }
  if (source.cancelledAt !== undefined) {
    if (base.messages) base.messages.waiting = false;
    return { ...base, status: "cancelled", late: false, cancelledAt: source.cancelledAt };
  }
  if (state.outcome !== undefined || job.abortRequested) return { ...base, status: "failed", late: false,
    ...(job.id === id ? {} : { taskId: job.id }) };
  return { ...base, status: "pending", late: dueAt !== undefined && now > dueAt, ...(editable ? { edit: editState(job, source) } : {}) };
}

/** Pending schedules by next run, then recent outcomes, newest first. */
export async function listSchedules(branch: Conversation, now: number, context = ctx) {
  let upper: EntryId | undefined;
  for (;;) {
    const page = await branch.commit(async tx => {
      const doc = await tx.doc(BranchDoc, branch.id);
      await settleEnded(tx, doc);
      const { more } = await advanceMessages(tx, branch.id, doc, now, upper);
      if (more !== undefined) return { more };
      const read = async (ids: readonly TaskId[] = []) => {
        const jobs = await Promise.all(ids.map(id => tx.task(id) as Promise<Job | undefined>));
        return Promise.all(jobs.filter(job => job !== undefined).map(job => view(tx, job, now, !doc.archived)));
      };
      const outstanding = await read(doc.outstandingSchedules);
      const pending = outstanding.filter(job => job.status === "pending").sort(scheduleOrder);
      return { jobs: [...pending, ...outstanding.filter(job => job.status !== "pending"), ...await read(doc.recentSchedules)] };
    }, context);
    if (page.jobs) return { jobs: page.jobs };
    upper = page.more;
  }
}

const editValidator = compile(editSchema);

export function schedulePatch(body: unknown): SchedulePatch {
  if (!editValidator.check(body)) throw new HttpError(400, "Expected a schedule revision and optional prompt, time or message trigger, or end conditions");
  return body;
}

/** Version 1 series didn't keep a delivery total. If one gains a limit, recover it once from its own placed entries. */
async function recoverTimedDeliveries(tx: Tx, branchId: ConversationId, id: TaskId) {
  let delivered = 0;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId: branchId }, 256, cursor);
    for (const { conversationId, kind, data } of page.items) {
      if (conversationId !== branchId) return delivered; // Everything older is inherited.
      if (kind === scheduledEntryKind && data && typeof data === "object" && !Array.isArray(data) && data.scheduleId === id) delivered++;
    }
    cursor = page.next;
  } while (cursor);
  return delivered;
}

/** Change a pending schedule under the same ID. `retired` is a replaced task for the host to abort. */
export function editSchedule(task: ScheduleTask, branch: Conversation, id: number, patch: SchedulePatch, clock: () => number, context = ctx) {
  return branch.commit(async tx => {
    const job = await lookup(tx, branch.id, id);
    const doc = await tx.doc(BranchDoc, branch.id);
    if (doc.archived) throw new HttpError(409, "Cannot edit a schedule in an archived branch");
    const source = await tx.doc(Source, job.input.key, null);
    const now = clock();
    const current = await view(tx, job, now, true);
    if (cutoffReached(job, source, clock())) throw new HttpError(409, "This schedule's deadline has passed");
    if (current.submissionId !== undefined) throw new HttpError(409, "This prompt was already admitted and cannot be edited");
    if (!current.edit) throw new HttpError(409, "This schedule is no longer pending");
    if (patch.revision !== current.edit.revision) throw new HttpError(409, "This schedule changed or ran since you opened it");
    const old = definitionOf(job, source);
    if (patch.time && patch.messages) throw new HttpError(400, "Supply only one trigger");
    if (old.messages ? patch.time : patch.messages) {
      throw new HttpError(409, "Cannot switch between clock and message triggers. Create a new schedule in chat instead.");
    }
    const time = patch.time && resolveEditedTime(patch.time, current, now);
    const messageEdit = patch.messages && messageTrigger(patch.messages, old.zone);
    if (patch.content !== undefined) validPrompt(patch.content);
    const content = patch.content ?? old.content;
    const definition: Definition = { content, zone: time?.zone ?? messageEdit?.zone ?? old.zone };
    const dueAt = time?.dueAt ?? current.dueAt;
    if (dueAt !== undefined) definition.dueAt = dueAt;
    const recurrence = time ? time.recurrence : old.recurrence;
    if (recurrence) definition.recurrence = { ...recurrence };
    const messages = messageEdit?.messages ?? old.messages;
    if (messages) definition.messages = { ...messages };
    const end = resolveEnd(patch.end, old.end, definition.zone, isScheduleSeries(definition), now);
    if (end) definition.end = end;
    if (source.held && !recurrence) throw new HttpError(409, "This series has an occurrence waiting to post. Keep it recurring or cancel it.");
    if (end && !old.end && source.lastAdmitted !== undefined && (await tx.submission(source.lastAdmitted.id))?.status === "queued") {
      throw new HttpError(409, "An occurrence is already queued without end conditions. Wait for it to post or abort it before adding an end.");
    }
    const countChanged = messages?.count !== old.messages?.count;
    const triggerChanged = countChanged || messages?.kind !== old.messages?.kind || time !== undefined || definition.zone !== old.zone;
    if (!countChanged && messages) {
      // The last answer can have committed since the editor read its revision, without changing that
      // revision. A retained interval should return that progress immediately, without placing a nudge.
      let upper: EntryId | undefined;
      do { ({ more: upper } = await advanceMessages(tx, branch.id, doc, now, upper)); } while (upper !== undefined);
    }
    if (!triggerChanged && content === old.content && JSON.stringify(end) === JSON.stringify(old.end)) {
      return { schedule: messages ? await view(tx, job, clock(), true) : current };
    }
    if (countChanged && messages) source.progress = await armProgress(tx, branch.id, messages.count);
    if (source.delivered === undefined && (end || isScheduleSeries(definition) && !isScheduleSeries(old))) {
      // A pending clock one-shot with no recurring admission cannot have any placed occurrences.
      source.delivered = source.lastAdmitted ? await recoverTimedDeliveries(tx, branch.id, logicalId(job)) : 0;
      if (source.lastAdmitted && (await tx.submission(source.lastAdmitted.id))?.status === "queued") source.uncredited = source.lastAdmitted.id;
    }
    const editedAt = clock();
    if (cutoffReached(job, source, editedAt)) throw new HttpError(409, "This schedule's deadline has passed");
    if (end?.deadline && end.deadline.at <= editedAt) throw new HttpError(400, "Choose a deadline in the future");
    source.revision = (source.revision ?? 0) + 1;
    if (dueAt !== undefined) source.nextDueAt = dueAt;
    source.definition = definition;
    if (deliveryLimitReached(end, source)) {
      // A v1 dispatcher only knows the cancellation fence. The newer UI still shows Disabled.
      if (job.version < scheduleTaskVersion) source.cancelledAt = editedAt;
      disable(source, doc, job.id, "delivery_limit", editedAt);
      return { schedule: await view(tx, job, now), retired: job.id };
    }
    // Replace a sleeper parked past the new time, or fence a v1 task as soon as it gains end conditions.
    const earlier = Math.min(time?.dueAt ?? Infinity, end?.deadline?.at ?? Infinity);
    const replace = (end !== undefined && job.version < scheduleTaskVersion)
      || (job.state.status === "sleeping" && earlier < (job.state.until ?? Infinity));
    const schedule: Schedule = { ...describe(logicalId(job), branch.id, definition, dueAt, source), ...(current.last ? { last: current.last } : {}),
      status: "pending", late: dueAt !== undefined && now > dueAt, edit: editState(job, source) };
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
  const source = await tx.doc(Source, job.input.key, null);
  cancel(source, await tx.doc(BranchDoc, job.conversationId), job.id, now);
  return view(tx, job, now);
}

/** Stop future runs. Cancelling a cancelled schedule again succeeds. `retired` is the task for the host to abort. */
export function cancelSchedule(branch: Conversation, id: number, clock: () => number, context = ctx) {
  return branch.commit(async tx => {
    const job = await lookup(tx, branch.id, id);
    const schedule = await markCancelled(tx, job, clock());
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

/** At startup some retired tasks may have missed their abort, and a held slot may have missed the idle notification. */
export async function scheduleRecovery(tx: Tx) {
  const retired: TaskId[] = [];
  const held = new Set<ConversationId>();
  for await (const job of liveJobs(tx)) {
    const source = await tx.doc(Source, job.input.key, null);
    if (isRetired(job, source)) {
      // Clock sleepers will reach the durable retirement fence at their next wake. Only a message
      // sleeper with no deadline could stay parked forever after a crash before its abort mark.
      if (job.input.messages && job.state.status === "sleeping" && job.state.until === undefined) retired.push(job.id);
    } else if (source.held) held.add(job.conversationId);
  }
  return { retired, held };
}

/** A paused recovery scheduler must not be resumed to process clock cutoffs. No prompts are placed here. */
export async function expireScheduleDeadlines(tx: Tx, now: number) {
  for await (const job of liveJobs(tx)) {
    const source = await tx.doc(Source, job.input.key, null);
    if (isPending(job, source) && cutoffReached(job, source, now)) {
      await creditPlacement(tx, source);
      disable(source, await tx.doc(BranchDoc, job.conversationId), job.id, "deadline", deadlineOf(job, source));
    }
  }
}

/** Abort withdraws unplaced clock input, not a message milestone and never a placed prompt. */
export async function withdrawHeldSchedules(tx: Tx, branch: ConversationId) {
  for await (const job of outstandingJobs(tx, await tx.doc(BranchDoc, branch))) {
    if (!job.input.messages) withdrawHeld(await tx.doc(Source, job.input.key, null));
  }
}

/** Called in the same commit that archives the branch, under the admission line. */
export async function cancelBranchSchedules(tx: Tx, doc: BranchState, now: number) {
  const cancelled: TaskId[] = [];
  for await (const job of outstandingJobs(tx, doc)) {
    if ((await markCancelled(tx, job, now)).status === "cancelled") cancelled.push(job.id);
  }
  return cancelled;
}
