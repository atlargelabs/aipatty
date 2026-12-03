/**
 * Constants and checks that both the server and the page's modules use. The page loads this file as it is (see
 * `pageModules` in ../page.ts), so it may import types only. Server code reads these through ../protocol.ts.
 */
import type { EntryRecord } from "@earendil-works/pi-durable";

/** The kind of a transcript entry about an upgrade: `data.text` is shown to people and is not model context. */
export const upgradeEntryKind = "aipatty.upgrade";
export const appEntryKind = "aipatty.app";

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
      if (typeof message.content === "string") return !!message.content.trim();
      return message.content.some(block => (block.type === "text" && !!block.text.trim())
        || (message.role === "user" && block.type === "image"));
    });
}

export const piRunApiPath = "/api/pi-runs/";
/** A timestamp to the second, then eight hex digits (see the generator in pi-run.ts). */
export const piRunId = /^\d{8}T\d{6}-[0-9a-f]{8}$/;
