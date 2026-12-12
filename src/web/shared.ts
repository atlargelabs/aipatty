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
export const scheduledEntryKind = "aipatty.scheduled-prompt";
export const scheduledPromptBytes = 8 * 1024;
export const scheduleHorizonMs = 366 * 24 * 60 * 60 * 1000;
// Persisted weekday numbers match ISO dayOfWeek: Monday = 1, Sunday = 7.
export const scheduleWeekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export type Schedule = {
  id: number;
  branchId: number;
  content: string;
  /** The next run, or the only one: epoch milliseconds on a whole minute. */
  dueAt: number;
  /** The IANA zone its local times are in. */
  zone: string;
  status: "pending" | "queued" | "submitted" | "not_posted" | "cancelled" | "failed";
  late: boolean;
  admittedAt?: number;
  cancelledAt?: number;
  submissionId?: number;
  entryId?: number;
  unanswered?: boolean;
  taskId?: number;
  /** A series' pattern in words. */
  displayTime?: string;
  /** Present while editable: `local` is `dueAt` in `zone`, as `YYYY-MM-DDTHH:mm`. */
  edit?: { revision: string; local: string };
  recurrence?: { pattern: "daily" | "weekdays" | "weekly"; weekday?: number; time: string; zone: string; startDate?: string };
  last?: {
    dueAt: number;
    status: "queued" | "submitted" | "not_posted" | "skipped_late" | "skipped_unavailable" | "skipped_queued";
    admittedAt?: number;
    unanswered?: boolean;
  };
};

export type ScheduleSummary = { id: number; title: string; count: number; dueAt: number; late: boolean };

/** Attribute trusted inputs in the transcript without replacing their model-facing user role. */
export function promptAttribution(entry: Pick<EntryRecord, "kind">, role: string):
  { label: string; displayRole?: "assistant" } | undefined {
  if (role !== "user") return;
  if (entry.kind === forkPromptEntryKind) return { label: "Assistant", displayRole: "assistant" };
  if (entry.kind === scheduledEntryKind) return { label: "Scheduled prompt" };
}

export const webSearchTool = "web_search";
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
