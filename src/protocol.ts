import type { JsonValue } from "@earendil-works/chord/json";
import { contentText, type Message } from "@earendil-works/pi-ai";
import type { ConversationView, EntryRecord, LiveState, ModelRef, UsageState } from "@earendil-works/pi-durable";
import type { RunOutcome } from "./pi-run.ts";

// Shared with the page's own modules, which cannot import this file.
export { appEntryKind, isOwnMessage, operatorNotice, piChildLog, piChildLogs, piRunApiPath, piRunId, piRunInspectionHeader,
  scheduledPromptLabel, upgradeEntryKind } from "./web/shared.ts";

/** A user-role message supplied by the model as a fork's first prompt, not an operator submission. */
export const agentForkEntryKind = "aipatty.agent-fork-prompt";

/** Non-safelisted marker: an ordinary browser form cannot send it. */
export const shutdownHeader = "x-aipatty-shutdown";

/** The message that asks the server to upgrade itself instead of going to the model. */
export const upgradeCommand = "/upgrade";
export const connectCommand = "/connect";
export const disconnectCommand = "/disconnect";

export function isUpgradeCommand(content: unknown): boolean {
  return typeof content === "string" && content.trim() === upgradeCommand;
}

export function appCommand(content: unknown) {
  if (typeof content !== "string") return;
  const [command, ...args] = content.trim().split(/\s+/);
  if (command === connectCommand || command === disconnectCommand) return { connect: command === connectCommand, args };
}
export type AppCommand = NonNullable<ReturnType<typeof appCommand>>;

/** `completed` means the run finished and any required PR and review passed the host's checks. */
export const runStatuses = ["completed", "failed", "aborted", "timed_out", "interrupted"] as const;
export type RunStatus = typeof runStatuses[number];
export interface PiRunText {
  text: string;
  truncated: boolean;
}

export type PiRunActivity =
  | { kind: "text"; output: PiRunText }
  | { kind: "tool"; name: string; status: "started" | "finished" | "error"; output?: PiRunText };

/** The read-only projection of one run, not the raw saved result or event stream. */
export interface PiRunSnapshot {
  runId: string;
  status: RunStatus | "running";
  durationMs?: number;
  activity?: { items: PiRunActivity[]; truncated: boolean; incomplete: boolean };
  stderr?: PiRunText;
  result?: {
    summary?: PiRunText;
    pr?: { url: string; headSha?: string };
    issue?: { url: string };
    review?: Omit<RunOutcome["review"], "important" | "lesser"> & { important?: number; lesser?: number };
    problems: PiRunText[];
    remaining: PiRunText[];
    listsTruncated: boolean;
  };
}

/** Inspector cursors and spans are offsets in one version of an allowlisted log. */
export interface PiRecordedSpan { start: number; end: number }
export type PiRecordedEvent = PiRecordedSpan & (
  | { kind: "text"; output: PiRunText }
  | { kind: "start" | "end" | "tool-result"; name: string; id?: string; error?: boolean; jobs?: string[] }
  | { kind: "diagnostic"; label: string }
);
export interface PiEventPage {
  file: string;
  version: string;
  events: PiRecordedEvent[];
  cursor: string;
  more: boolean;
  partial: boolean;
  /** A bounded tail starts after earlier recorded activity; start at byte zero to browse it. */
  earlier?: boolean;
}
export interface PiRunArtifact { name: string; present: boolean }
export interface PiDelegateRecord {
  id: string;
  /** A recorded manifest could not be parsed or did not identify this job. */
  invalidManifest?: true;
  name?: string;
  profile?: string;
  task?: PiRunText;
  summary?: PiRunText;
  execution?: string;
  parentId?: string;
  finishedAt?: number;
}
export interface PiRunInspection extends PiRunSnapshot {
  files: PiRunArtifact[];
  delegates?: PiDelegateRecord[];
  delegate?: PiDelegateRecord;
  page?: PiEventPage;
  /** The selected stream was replaced/removed. Do not append its new records to the old view. */
  changed?: boolean;
}

/** A transcript page, in chronological order, and its conversation's current metadata. */
export interface ConversationPage {
  id: number;
  model: ModelRef | null;
  busy: boolean;
  usage: UsageState & { cost: number };
  entries: readonly EntryRecord[];
  before: number | null;
}

/**
 * A stream snapshot, what changed since the previous frame, or the durable result requested by a send client.
 * A stream opens with `state`. An `update` replaces every field it carries and adds `appended` to the client's
 * entries; the client's own oldest entry still says where older pages start, so an update has no `before`.
 */
export type StreamFrame =
  | ({ type: "state"; live: LiveState; apps?: string[] } & ConversationPage)
  | ({ type: "update"; live: LiveState; appended: readonly EntryRecord[]; apps?: string[] } & Omit<ConversationPage, "entries" | "before">)
  | { type: "settled"; submissionId: number; status: "done"; answer: string }
  | { type: "settled"; submissionId: number; status: "unanswered"; reason: string; detail?: JsonValue };

/** The dollars spent in a usage ledger: every model and tool bucket. */
export function usageCost(usage: UsageState): number {
  return [...Object.values(usage.models), ...Object.values(usage.tools)]
    .reduce((total, bucket) => total + bucket.cost.total, 0);
}

/** A failed run's reason code and, when the harness recorded one, its cause. */
export function failureText(reason: string, detail?: JsonValue): string {
  if (detail === undefined || detail === null || detail === "") return reason;
  return `${reason}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
}

/** Project a Durable view into a bounded API snapshot. */
export function streamState(view: ConversationView): Extract<StreamFrame, { type: "state" }> {
  const live = (view.docs["pi.live"] ?? {}) as LiveState;
  const model = (view.docs["pi.agent"]?.model ?? null) as ModelRef | null;
  const usage = (view.docs["pi.usage"] ?? { models: {}, tools: {} }) as UsageState;
  const cost = usageCost(usage);
  return {
    type: "state",
    id: view.conversation.id,
    model,
    busy: live.run !== undefined,
    usage: { ...usage, cost },
    entries: view.entries,
    before: view.before === undefined ? null : view.entries[0].id,
    live,
  };
}

/**
 * The frame that takes a client from `previous` to `view`: only the changes when the transcript merely grew, else the
 * whole snapshot. Views are immutable revisions, so an entry is unchanged exactly when it is the same object.
 */
export function streamUpdate(previous: ConversationView, view: ConversationView): Exclude<StreamFrame, { type: "settled" }> {
  const state = streamState(view);
  const last = previous.entries.at(-1)?.id ?? 0;
  // The watch can fold more than a window of commits while the client is busy.
  if (view.before !== undefined && view.before > last) return state;
  const known = new Map(previous.entries.map(entry => [entry.id, entry]));
  const appended: EntryRecord[] = [];
  for (const entry of view.entries) {
    if (entry.id > last) appended.push(entry);
    else if (known.get(entry.id) !== entry) return state;
  }
  const { entries: _entries, before: _before, ...rest } = state;
  return { ...rest, type: "update", appended };
}

/** Fold an `update` into the `state` a client holds. */
export function applyUpdate(
  state: Extract<StreamFrame, { type: "state" }>, update: Extract<StreamFrame, { type: "update" }>,
): Extract<StreamFrame, { type: "state" }> {
  const { appended, ...rest } = update;
  return { ...state, ...rest, type: "state", entries: [...state.entries, ...appended] };
}

/** Also escape DEL and C1, which JSON.stringify leaves literal in receipts a terminal may display. */
export function jsonWithEscapedControls(value: object | string): string {
  return JSON.stringify(value).replace(/[\x7f-\x9f]/g, ch => `\\u00${ch.charCodeAt(0).toString(16)}`);
}

/** Show control characters unambiguously and without executing terminal escapes; leave normal multiline text alone. */
export function escapedControlText(text: string): string | undefined {
  if (/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(text)) return jsonWithEscapedControls(text);
}

/** Extract visible text without printing reasoning, tool calls, or images. */
export function messageText(message: Pick<Message, "content">): string {
  return contentText(message.content, "");
}
