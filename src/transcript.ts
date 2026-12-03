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
  const scans = new Map<number, { tail: number; messageId: EntryId | null; pending?: Promise<EntryId | null> }>();
  return (conversation: Conversation, forkPoint: EntryId | undefined, context: Context): Promise<EntryId | null> => {
    let scan = scans.get(conversation.id);
    if (!scan) {
      // Entry IDs increase across the tree. All inherited entries are at or below the fork point.
      scan = { tail: forkPoint ?? 0, messageId: null };
      scans.set(conversation.id, scan);
    }
    // On a cold cache, a long non-message suffix may take several pages. Share the work with overlapping polls.
    if (scan.pending) return scan.pending;
    const query = { minEntryId: (scan.tail + 1) as EntryId };
    const read = async () => {
      let page = await conversation.entries(query, 50, undefined, context);
      const tail = page.items[0]?.id;
      if (tail === undefined) return scan.messageId;
      for (;;) {
        const message = page.items.find(entry => isOwnMessage(entry, conversation.id));
        if (message) { scan.messageId = message.id; break; }
        if (!page.next) break;
        page = await conversation.entries(query, 50, page.next, context);
      }
      scan.tail = tail;
      return scan.messageId;
    };
    scan.pending = read().finally(() => { delete scan.pending; });
    return scan.pending;
  };
}
