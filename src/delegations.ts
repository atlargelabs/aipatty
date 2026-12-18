import { BACKGROUND_CONTEXT as ctx, type Context } from "@earendil-works/chord/context";
import { defineDoc, ToolTask, type Conversation, type ConversationId, type Harness, type SubmissionId, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { arr, compile, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import { HttpError } from "./http.ts";
import { pagePathPattern } from "./pages/shared.ts";
import { failureText } from "./protocol.ts";
import { canCancelDelegation, MAX_WEB_URL, safeWebLink, type Delegation, type DelegationReport } from "./web/shared.ts";

export const delegationRequestPrefix = "aipatty:delegation:";
const uuidPattern = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const idPattern = new RegExp(`^([1-9]\\d*)-(?:[1-9]\\d*|${uuidPattern})$`);
export const recentDelegationLimit = 20;
export const delegationRequestId = new RegExp(`^${uuidPattern}$`);
export const delegationIdSchema = str({ maxLength: 53, pattern: idPattern.source, description: "An immutable delegation ID" });
export const delegationId = (parent: ConversationId, key: TaskId | string) => `${parent}-${key}`;

function delegationParent(id: string): ConversationId | undefined {
  const parent = Number(idPattern.exec(id)?.[1]);
  if (Number.isSafeInteger(parent)) return parent as ConversationId;
}

const reportFields = union([
  obj({ status: oneOf(["completed"]), summary: str({ minLength: 1, maxLength: 2000 }),
    links: opt(arr(str({ maxLength: MAX_WEB_URL }), { maxItems: 8 })),
    remaining: opt(arr(str({ minLength: 1, maxLength: 300 }), { maxItems: 8 })) }),
  obj({ status: oneOf(["blocked", "failed"]), reason: str({ minLength: 1, maxLength: 2000 }) }),
]);
export const reportParameters = obj({ id: delegationIdSchema, result: reportFields });
const checkReport = compile(reportFields);

export function delegationReport(value: unknown): DelegationReport {
  if (!checkReport.check(value)) throw new HttpError(400, "Expected a completed summary or a blocked/failed reason");
  const prose = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || !text.isWellFormed() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(trimmed)) {
      throw new HttpError(400, "Result text must be nonblank and cannot contain control characters other than tabs and line breaks");
    }
    return trimmed;
  };
  if (value.status !== "completed") return { status: value.status, reason: prose(value.reason) };
  const links = value.links?.map(link => {
    const url = pagePathPattern.test(link) ? link : safeWebLink(link);
    if (!url) throw new HttpError(400, "Use a public HTTP(S) artifact URL or an aipatty /pages/<id>/ path");
    return url;
  });
  return { status: "completed", summary: prose(value.summary), ...(links?.length ? { links } : {}),
    ...(value.remaining?.length ? { remaining: value.remaining.map(prose) } : {}) };
}

type Outcome = DelegationReport | { status: "cancelled"; reason: string };
export type DelegationRecord = {
  id: string; delegate: ConversationId; prompt: string; touchedAt: number; pendingTask?: TaskId; submissionId?: SubmissionId; outcome?: Outcome;
};

/** One record per delegation, scoped to its actual parent (not the history source of a fork). */
type DelegationState = { tasks: Record<string, DelegationRecord> };
export const DelegationDoc = defineDoc<DelegationState>({
  kind: "aipatty.delegations", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ tasks: {} }), checkpointWhen: () => true,
});

export function delegationRecord(id: string, delegate: ConversationId, body: string, pendingTask?: TaskId): DelegationRecord {
  const prompt = body.trim().replace(/\s+/gu, " ");
  return { id, delegate, prompt: prompt.length > 200 ? prompt.slice(0, 200).toWellFormed() + "…" : prompt, touchedAt: Date.now(),
    ...(pendingTask === undefined ? {} : { pendingTask }) };
}

export async function delegationView(tx: Tx, record: DelegationRecord, paused = false): Promise<Delegation> {
  const { id, delegate, prompt, submissionId, pendingTask, outcome } = record;
  const base = { id, delegate, prompt, ...(submissionId === undefined ? {} : { submissionId }) };
  if (outcome) {
    if (outcome.status !== "completed") return { ...base, status: outcome.status, reason: outcome.reason };
    const { summary, links, remaining } = outcome;
    return { ...base, status: "completed", summary, ...(links ? { links: [...links] } : {}),
      ...(remaining ? { remaining: [...remaining] } : {}) };
  }
  const recovery = "Execution is paused for startup model recovery. Resolve the unavailable model to resume.";
  if (submissionId === undefined) {
    const source = pendingTask === undefined ? undefined : await tx.task(pendingTask);
    if (!source || source.state.status === "terminal") {
      return { ...base, status: "failed", reason: "The creating call ended before admitting this delegation. No work was sent." };
    }
    return { ...base, status: "pending", ...(paused ? { reason: recovery } : {}) };
  }
  const submission = await tx.submission(submissionId);
  if (!submission || submission.type !== "input" || submission.conversationId !== delegate
    || submission.requestId !== delegationRequestPrefix + id) {
    return { ...base, status: "failed", reason: "The recorded delegate admission is missing. Check the branch before sending new work." };
  }
  switch (submission.status) {
    case "queued": return { ...base, status: "queued", ...(paused ? { reason: recovery } : {}) };
    case "placed": return paused ? { ...base, status: "pending", reason: recovery } : { ...base, status: "running" };
    case "done": return { ...base, status: "failed", reason: "The delegate turn ended without an explicit result." };
    case "unanswered": return { ...base, status: submission.reason === "aborted" ? "cancelled" : "failed",
      reason: submission.reason === "aborted" ? (submission.entry ? "The delegate turn was aborted." : "The queued delegate input was withdrawn.")
        : `Delegate input went unanswered: ${failureText(submission.reason, submission.detail).slice(0, 2000).toWellFormed()}` };
  }
}

export function finishDelegation(job: DelegationRecord, outcome: Outcome): void {
  job.outcome = outcome;
  job.touchedAt = Date.now();
}

export async function listDelegations(target: Conversation, paused: () => boolean, context: Context, id?: string): Promise<Delegation[]> {
  return target.commit(async tx => {
    const doc = await tx.doc(DelegationDoc, target.id);
    if (id !== undefined) {
      const job = delegationParent(id) === target.id ? doc.tasks[id] : undefined;
      if (!job) throw notFound();
      return [await delegationView(tx, job, paused())];
    }
    const tasks: Delegation[] = [];
    let finished = 0;
    for (const job of Object.values(doc.tasks).reverse().sort((a, b) => b.touchedAt - a.touchedAt)) {
      if (job.outcome && finished >= recentDelegationLimit) continue;
      const task = await delegationView(tx, job, paused());
      if (canCancelDelegation(task) || finished++ < recentDelegationLimit) tasks.push(task);
    }
    return tasks;
  }, context);
}

export function observeDelegations(harness: Harness, parent: ConversationId, notify: () => void) {
  // An index for notifications only. The source of truth for admission is still the branch doc and submission.
  const pendingBirths = (doc?: Readonly<DelegationState>) => new Set(Object.values(doc?.tasks ?? {}).flatMap(job =>
    job.pendingTask !== undefined && !job.outcome ? [job.pendingTask] : []));
  let pending: Set<TaskId> | undefined;
  const prefix = `${delegationRequestPrefix}${parent}-`;
  const observer = harness.observeCommits({
    advance({ changes }) {
      let changed = false;
      for (const change of changes) {
        if (change.type === "document" && change.kind === "change" && change.record.kind === DelegationDoc.definition.kind
          && change.conversationId === parent) {
          pending = pendingBirths(change.value as DelegationState);
          changed = true;
        } else if (change.type === "submission" && change.value.requestId?.startsWith(prefix)) changed = true;
        // A fork/new call can end before its admission commit. Do not re-project every unrelated tool result.
        else if (change.type === "task" && change.value.conversationId === parent && change.value.kind === ToolTask.definition.name
          && change.value.state.status === "terminal" && (pending?.has(change.value.id) ?? true)) changed = true;
      }
      if (changed) notify();
    },
    end() {},
  });
  // Install the observer first; if a document update wins the race, keep the index built from that publication.
  const ready = harness.snapshot(DelegationDoc, parent, ctx).then(doc => { pending ??= pendingBirths(doc); });
  return { detach: () => observer.detach(), ready };
}

const notFound = () => new HttpError(404, "No delegation with that ID for this branch");
export async function cancelDelegation(tx: Tx, parent: ConversationId, id: string): Promise<Delegation> {
  if (delegationParent(id) !== parent) throw notFound();
  const job = (await tx.doc(DelegationDoc, parent)).tasks[id];
  if (!job) throw notFound();
  const current = await delegationView(tx, job);
  if (!canCancelDelegation(current)) return current;
  finishDelegation(job, { status: "cancelled", reason: job.submissionId === undefined
    ? "The parent cancelled before admission. No work was sent."
    : "The parent cancelled tracking only. Queued or running work was not stopped." });
  return delegationView(tx, job);
}

export async function reportDelegation(tx: Tx, delegate: ConversationId, id: string, report: DelegationReport): Promise<Delegation> {
  const parent = delegationParent(id);
  if (parent === undefined || !(await tx.conversation(parent))) throw notFound();
  const job = (await tx.doc(DelegationDoc, parent)).tasks[id];
  if (!job || job.delegate !== delegate) throw notFound();
  const current = await delegationView(tx, job);
  if (current.status === "running") {
    finishDelegation(job, report);
    return delegationView(tx, job);
  }
  // Retrying acknowledges the exact same saved result, even after the originating turn or a restart.
  if (job.outcome && JSON.stringify(job.outcome) === JSON.stringify(report)) return current;
  throw new HttpError(409, `Cannot report this delegation: it is ${current.status}, not running, or already has a different result`);
}
