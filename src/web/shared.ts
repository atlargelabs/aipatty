/**
 * Constants and checks that both the server and the page's modules use. The page loads this file as it is (see
 * `pageModules` in ../page.ts), so it may import types only. Server code reads these through ../protocol.ts.
 */
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { PiRunArtifact } from "../protocol.ts";

/** The kind of a transcript entry about an upgrade: `data.text` is shown to people and is not model context. */
export const upgradeEntryKind = "aipatty.upgrade";
export const appEntryKind = "aipatty.app";
export const attachmentEntryKind = "aipatty.attachments";
export const forkPromptEntryKind = "aipatty.fork-prompt";
export const peerEntryKind = "aipatty.peer-input";
export const operatorRouteEntryKind = "aipatty.operator-route";
export const operatorRouteReceiptKind = "aipatty.operator-route-receipt";
export const operatorRouteRequestId = /^[a-f0-9]{32}$/;
export type OperatorRoute = { destination: number; content: string; requestId: string; expectedTitle?: string };
export const quotedInputKind = "aipatty.quoted-input";
export const peerNoticeKind = "aipatty.peer-notice";
export const maxBranchRole = 80;
export const branchRoleHelp = `Use up to ${maxBranchRole} characters on one line, without control or directional formatting characters. Leave blank for no role.`;
export const scheduledEntryKind = "aipatty.scheduled-prompt";
export const scheduledPromptBytes = 8 * 1024;
export const scheduleHorizonMs = 366 * 24 * 60 * 60 * 1000;
// Persisted weekday numbers match ISO dayOfWeek: Monday = 1, Sunday = 7.
export const scheduleWeekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export const scheduleMaxCount = Number.MAX_SAFE_INTEGER;
export type ScheduleMessages = { kind: "after" | "every"; count: number };
export type Schedule = {
  id: number;
  branchId: number;
  content: string;
  /** The next clock slot, or the only one. Message schedules have no wall-clock slot. */
  dueAt?: number;
  /** The IANA zone its local times are in. */
  zone: string;
  status: "pending" | "queued" | "submitted" | "not_posted" | "cancelled" | "disabled" | "failed";
  late: boolean;
  admittedAt?: number;
  cancelledAt?: number;
  submissionId?: number;
  entryId?: number;
  unanswered?: boolean;
  taskId?: number;
  /** A timed series' pattern in words. */
  displayTime?: string;
  /** Present while editable: `local`, for a timed schedule, is `dueAt` in `zone`. */
  edit?: { revision: string; local?: string };
  recurrence?: { pattern: "daily" | "weekdays" | "weekly"; weekday?: number; time: string; zone: string; startDate?: string };
  messages?: ScheduleMessages & { remaining: number; waiting: boolean };
  end?: { deadline?: { at: number; local: string; zone: string; display: string }; deliveries?: number };
  delivered?: number;
  disabled?: { at: number; reason: "deadline" | "delivery_limit" };
  /** Deadline-/limit-bound clock slot held outside Durable's input queue until it can be placed. */
  waitingSince?: number;
  last?: {
    dueAt?: number;
    placedAt?: number;
    entryId?: number;
    status: "queued" | "submitted" | "not_posted" | "skipped_late" | "skipped_unavailable" | "skipped_queued";
    admittedAt?: number;
    unanswered?: boolean;
  };
};

export function isScheduleSeries(schedule: { messages?: ScheduleMessages; recurrence?: Schedule["recurrence"] }) {
  return schedule.messages?.kind === "every" || schedule.recurrence !== undefined;
}

export type ScheduleSummary = { id: number; title: string; count: number; dueAt?: number; late: boolean; messageCount?: number };
type ScheduleOrder = { id: number; waitingSince?: number; dueAt?: number };
export const scheduleOrder = (a: ScheduleOrder, b: ScheduleOrder) =>
  (a.waitingSince ?? a.dueAt ?? Infinity) - (b.waitingSince ?? b.dueAt ?? Infinity) || a.id - b.id;

/** Undefined means invalid; the empty string explicitly clears the role. Allow joiners used in scripts and emoji. */
export function validBranchRole(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2 * maxBranchRole || !value.isWellFormed() || [...value].length > maxBranchRole
    || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.replace(/[\u200c\u200d]/g, ""))) return;
  return value.trim();
}

export type DelegationReport =
  | { status: "completed"; summary: string; links?: string[]; remaining?: string[] }
  | { status: "blocked" | "failed"; reason: string };

export type Delegation = {
  id: string;
  delegate: number;
  prompt: string;
  submissionId?: number;
} & (DelegationReport | { status: "cancelled"; reason: string } | {
  status: "pending" | "queued" | "running"; reason?: string;
});

export function canCancelDelegation({ status }: Delegation): boolean {
  return status === "pending" || status === "queued" || status === "running";
}

export type PeerInput = { sourceBranch: number; sourceRole?: string; body: string; delegationId?: string };

/** Only a host-created entry can supply these fields. Never infer provenance from the message text. */
export function peerInput(entry: Pick<EntryRecord, "kind" | "data">, role: string): PeerInput | undefined {
  const { kind, data } = entry;
  if (role !== "user" || kind !== peerEntryKind || !data || typeof data !== "object" || Array.isArray(data)) return;
  const { sourceBranch, sourceRole, body } = data;
  if (typeof sourceBranch !== "number" || !Number.isSafeInteger(sourceBranch) || sourceBranch < 1 || typeof body !== "string") return;
  return { sourceBranch, sourceRole: validBranchRole(sourceRole) || undefined, body,
    ...(typeof data.delegationId === "string" ? { delegationId: data.delegationId } : {}) };
}

export type OperatorRouteInput = { sourceBranch: number; body: string };

export function operatorRouteInput(entry: Pick<EntryRecord, "kind" | "data">, role: string): OperatorRouteInput | undefined {
  const { kind, data } = entry;
  if (role !== "user" || kind !== operatorRouteEntryKind || !data || typeof data !== "object" || Array.isArray(data)) return;
  const { sourceBranch, body } = data;
  if (typeof sourceBranch === "number" && Number.isSafeInteger(sourceBranch) && sourceBranch > 0 && typeof body === "string") {
    return { sourceBranch, body };
  }
}

/** Original prose when model-facing input uses branch framing, not text parsed out of that framing. */
export function originalInput(entry: Pick<EntryRecord, "kind" | "data">, role: string): string | undefined {
  if (role !== "user") return;
  const { kind, data } = entry;
  if (kind === peerEntryKind) return peerInput(entry, role)?.body;
  if (kind === operatorRouteEntryKind) return operatorRouteInput(entry, role)?.body;
  if (kind !== quotedInputKind && kind !== scheduledEntryKind && kind !== attachmentEntryKind && kind !== forkPromptEntryKind) return;
  if (data && typeof data === "object" && !Array.isArray(data) && typeof data.originalBody === "string") return data.originalBody;
}

/** Attribute trusted inputs in the transcript without replacing their model-facing user role. */
export function promptAttribution(entry: Pick<EntryRecord, "kind" | "data">, role: string):
  { label: string; displayRole?: "assistant"; sourceBranch?: number } | undefined {
  if (role !== "user") return;
  const peer = peerInput(entry, role);
  if (peer) return { label: peer.sourceRole
    ? `Assistant#${peer.sourceRole} (branch ${peer.sourceBranch})` : `Assistant#${peer.sourceBranch}`,
  displayRole: "assistant", sourceBranch: peer.sourceBranch };
  const via = operatorRouteInput(entry, role);
  if (via) return { label: `User · via branch ${via.sourceBranch}`, sourceBranch: via.sourceBranch };
  if (entry.kind === forkPromptEntryKind) return { label: "Assistant", displayRole: "assistant" };
  if (entry.kind === scheduledEntryKind) return { label: "Scheduled prompt" };
}

export const webSearchTool = "web_search";
export const webSearchWaitingField = "webSearchWaiting";
export const webFetchTool = "web_fetch";
export const webFetchReadTool = "web_fetch_read";
export const MAX_WEB_URL = 2048;
export const MAX_WEB_SOURCES = 20;
export const webSourcesField = "webSources";

/** Keep newlines and tabs, but not terminal control sequences from untrusted evidence. */
export function cleanWebText(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** A source link for display; this DNS-hostname check does not approve any resolved address for fetching. */
export function safeWebLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_WEB_URL || !/^https?:\/\/[^/?#]/i.test(value)
    || /[\\\s\p{Cc}\p{Cf}]/u.test(value) || /^https?:\/\/[^/?#]*@/i.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.href.length > MAX_WEB_URL) return;
  // WHATWG canonicalizes legacy numeric hosts (for example 127.1), and preserves brackets on IPv6.
  const host = url.hostname.replace(/\.$/, "");
  if (host.startsWith("[") || /^[0-9.]+$/.test(host) || !host.includes(".")
    || /(?:^|\.)(?:localhost|local|internal|onion|home\.arpa)$/.test(host)) return;
  return url.href;
}

/** Read only validated, bounded source metadata, never Markdown links scraped from tool output. */
export function readWebSources(details: unknown): { url: string; title: string }[] {
  const sources = (details as { [webSourcesField]?: unknown } | undefined)?.[webSourcesField];
  if (!Array.isArray(sources)) return [];
  return sources.slice(0, MAX_WEB_SOURCES).flatMap(source => {
    const url = safeWebLink(source?.url);
    if (!url) return [];
    const title = typeof source.title === "string" ? cleanWebText(source.title).slice(0, 200).trim() : "";
    return [{ url, title: title || new URL(url).hostname }];
  });
}

const MiB = 1024 * 1024;
export const attachmentLimits = { fileBytes: 16 * MiB, messageBytes: 48 * MiB, messageFiles: 6 } as const;
export const attachmentId = /^[a-f0-9]{32}$/;
// Not CORS-safelisted. A cross-origin, opaque sandbox cannot send it, even on GET.
export const attachmentHeader = "x-aipatty-attachment";
export const attachmentNameHeader = "x-aipatty-filename";
export const attachmentTimeoutMs = 60_000;

export type Attachment = { id: string; name: string; size: number };

export function isAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { id, name, size } = value as Partial<Attachment>;
  return typeof id === "string" && attachmentId.test(id) && typeof name === "string"
    && typeof size === "number" && Number.isSafeInteger(size) && size >= 0;
}

export function entryAttachments(entry: Pick<EntryRecord, "kind" | "data">): readonly Attachment[] {
  const { kind, data } = entry;
  if (kind !== attachmentEntryKind || !data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.files)) return [];
  return data.files.filter(isAttachment);
}

/** Operator notices are visible in the transcript, not in model context. */
export function operatorNotice(entry: Pick<EntryRecord, "kind" | "data">):
  { label: string; text: string; destinationBranch?: number } | undefined {
  const { kind, data } = entry;
  if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.text !== "string") return;
  if (kind === operatorRouteReceiptKind && typeof data.destination === "number"
    && Number.isSafeInteger(data.destination) && data.destination > 0) {
    return { label: `Accepted by branch #${data.destination} (not a completion)`, text: data.text, destinationBranch: data.destination };
  }
  const label = kind === upgradeEntryKind ? "upgrade" : kind === appEntryKind ? "apps" : kind === peerNoticeKind ? "peer message" : undefined;
  if (label) return { label, text: data.text };
}

/** A branch's own saved prose, not an inherited message or bookkeeping with a model-facing payload. */
export function isOwnMessage(entry: EntryRecord, branchId: number): boolean {
  return entry.conversationId === branchId && entry.kind !== "pi.compaction" && entry.kind !== "pi.reset"
    && (entry.model ?? []).some(message => {
      if (message.role !== "user" && message.role !== "assistant") return false;
      if (message.role === "user" && entryAttachments(entry).length) return true;
      if (typeof message.content === "string") return !!message.content.trim();
      return message.content.some(block => (block.type === "text" && !!block.text.trim())
        || (message.role === "user" && block.type === "image"));
    });
}

export const piRunApiPath = "/api/pi-runs/";
export const piRunInspectionHeader = "x-aipatty-run-inspection";
/** A timestamp to the second, then eight hex digits (see the generator in pi-run.ts). */
export const piRunId = /^\d{8}T\d{6}-[0-9a-f]{8}$/;
export const piChildLog = /^child-\d{1,16}\.log$/;
export const piChildLogs = (files: readonly PiRunArtifact[]) => files.filter(file => file.present && piChildLog.test(file.name))
  .map(file => file.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
