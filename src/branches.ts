import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defineDoc, ROOT_CONVERSATION_ID, type ModelRef, type TaskId } from "@earendil-works/pi-durable";

export const thinkingLevels: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** `outstandingSchedules` are the tasks of this branch's pending schedules; `recentSchedules` the last settled, newest first. */
export type BranchState = { title: string; role?: string; apps: string[]; archived?: boolean; outstandingSchedules?: TaskId[]; recentSchedules?: TaskId[] };

/** aipatty's own per-branch state. A fork's `init` writes its title and copies its parent's app list. */
export const BranchDoc = defineDoc<BranchState>({
  kind: "aipatty.branch",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ title: "", apps: [] }),
  checkpointWhen: () => true,
});

/** The root's title when it has none of its own. */
export const ROOT_TITLE = "Main";
export const branchTitle = (id: number, doc?: Pick<BranchState, "title">) =>
  doc?.title || (id === ROOT_CONVERSATION_ID ? ROOT_TITLE : `Branch ${id}`);
export const MAX_TITLE = 100;

/** A trimmed title of at most MAX_TITLE characters without control characters. */
export function validTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const title = value.trim().replace(/\s+/g, " ");
  // eslint-disable-next-line no-control-regex
  if (!title || title.length > MAX_TITLE || /[\u0000-\u001f\u007f]/.test(title)) return undefined;
  return title;
}

/** One branch as the list, the page and the model's tools show it. */
export interface BranchInfo {
  id: number;
  title: string;
  /** Optional descriptive role, independent of routing and title. */
  role?: string;
  /** Archived branches are omitted from the normal list but branch details can still be fetched by ID. */
  archived?: true;
  /** The branch it was forked from and the last entry it inherits; null for the root and branches started fresh. */
  parent: { id: number; at: number } | null;
  model: ModelRef | null;
  modelStatus: "available" | "unavailable";
  thinking: string;
  busy: boolean;
  /** In the HTTP branch list: newest own user or assistant message entry, or null when there is none. */
  latestMessageId?: number | null;
  /** The branch's own spend in dollars, without what it inherited from its parent. */
  cost: number;
}

/** Per-ID result of the guarded archive tool. */
export type ArchiveOutcome = { id: number } & (
  | { status: "archived" | "already_archived" }
  | { status: "refused"; reason: string }
);

/** One search hit: the entry, the role of the matching message and an excerpt around the match. */
export interface SearchMatch {
  entryId: number;
  /** The saved, model-facing role. */
  role: string;
  /** Display attribution when it differs from the model-facing role. */
  label?: string;
  sourceBranch?: number;
  excerpt: string;
}
