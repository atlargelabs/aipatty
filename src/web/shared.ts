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
export const scheduledEntryKind = "aipatty.scheduled-prompt";
export const scheduledPromptBytes = 8 * 1024;
export const scheduleHorizonMs = 366 * 24 * 60 * 60 * 1000;
// Persisted weekday numbers match ISO dayOfWeek: Monday = 1, Sunday = 7.
export const scheduleWeekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export const scheduleStatuses = ["pending", "queued", "submitted", "not_posted", "cancelled", "failed"] as const;
export type Schedule = {
  id: number;
  branchId: number;
  content: string;
  dueAt: number;
  status: typeof scheduleStatuses[number];
  late: boolean;
  admittedAt?: number;
  cancelledAt?: number;
  submissionId?: number;
  entryId?: number;
  unanswered?: boolean;
  taskId?: number;
  displayTime?: string;
  edit?: { revision: string; local: string; zone: string; offset: string };
  recurrence?: { pattern: "daily" | "weekdays" | "weekly"; weekday?: number; time: string; zone: string; startDate?: string };
  last?: {
    dueAt: number;
    status: "queued" | "submitted" | "not_posted" | "skipped_late" | "skipped_unavailable" | "skipped_queued";
    admittedAt?: number;
    unanswered?: boolean;
  };
};

export type ScheduleSummary = { id: number; title: string; count: number; dueAt: number; late: boolean };
export type ScheduleEditTime =
  | { kind: "local"; local: string; zone: string; offset?: string }
  | { kind: "recurring"; pattern: "daily" | "weekdays" | "weekly"; weekday?: typeof scheduleWeekdays[number];
    time: string; zone: string; startDate?: string };

export function scheduledFor(entry: Pick<EntryRecord, "kind" | "data">): number | undefined {
  const { kind, data } = entry;
  if (kind === scheduledEntryKind && data && typeof data === "object" && !Array.isArray(data)
    && typeof data.dueAt === "number" && Number.isFinite(data.dueAt)) return data.dueAt;
}

/** Display provenance without replacing the stored message's user role. */
export function scheduledPromptLabel(entry: Pick<EntryRecord, "kind" | "data">, role: string): string | undefined {
  if (role === "user" && scheduledFor(entry) !== undefined) return "Scheduled prompt";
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
export function operatorNotice(entry: Pick<EntryRecord, "kind" | "data">): { label: string; text: string } | undefined {
  const { kind, data } = entry;
  const label = kind === upgradeEntryKind ? "upgrade" : kind === appEntryKind ? "apps" : undefined;
  if (!label || !data || typeof data !== "object" || Array.isArray(data) || typeof data.text !== "string") return undefined;
  return { label, text: data.text };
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
