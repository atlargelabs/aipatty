import type { Context } from "@earendil-works/chord/context";
import type { Conversation, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { isOwnMessage } from "./protocol.ts";

/** Raw transcript entries in chronological order, with an exclusive cursor for the next older page. */
export interface TranscriptPage {
  entries: EntryRecord[];
  before: EntryId | null;
}

/** Select a backward page, looking one entry further to distinguish a full last page from more history. */
export async function transcriptPage(
  conversation: Conversation, context: Context, limit: number, before?: number,
): Promise<TranscriptPage> {
  const query = before === undefined ? {} : { maxEntryId: (before - 1) as EntryId };
  const { items } = await conversation.entries(query, limit + 1, undefined, context);
  const entries = items.slice(0, limit).reverse();
  return { entries, before: items.length > limit ? entries[0].id : null };
}

/** Cache the raw tail as well as the last message so polls don't keep rescanning metadata-only entries. */
export function latestMessageReader() {
  const cache = new Map<number, { tail: EntryId; messageId: EntryId | null }>();
  return async (conversation: Conversation, forkPoint: EntryId | undefined, context: Context): Promise<EntryId | null> => {
    const cached = cache.get(conversation.id);
    // Entry IDs increase across the tree. All inherited entries are at or below the fork point.
    const minEntryId = (Math.max(cached?.tail ?? 0, forkPoint ?? 0) + 1) as EntryId;
    const query = { minEntryId };
    let page = await conversation.entries(query, 50, undefined, context);
    const tail = page.items[0]?.id;
    if (tail === undefined) return cache.get(conversation.id)?.messageId ?? null;
    let messageId = cached?.messageId ?? null;
    for (;;) {
      const message = page.items.find(entry => isOwnMessage(entry, conversation.id));
      if (message) { messageId = message.id; break; }
      if (!page.next) break;
      page = await conversation.entries(query, 50, page.next, context);
    }
    // An overlapping request may already have scanned a newer tail.
    const latest = cache.get(conversation.id);
    if (latest && latest.tail > tail) return latest.messageId;
    cache.set(conversation.id, { tail, messageId });
    return messageId;
  };
}
