import { defineDocFamily, type ConversationId, type SubmissionId, type Tx } from "@earendil-works/pi-durable";
import { createHash } from "node:crypto";
import { BranchDoc, branchTitle, validTitle } from "./branches.ts";
import { HttpError } from "./http.ts";
import { peerMessage } from "./peers.ts";
import { operatorRouteRequestId, type OperatorRoute } from "./web/shared.ts";

export const operatorRoutePrefix = "aipatty:operator-route:";

// One index record per admitted request, independent of transcript paging and never inherited by forks.
export const OperatorRouteDoc = defineDocFamily<{ accepted?: { destination: number; submissionId: SubmissionId; digest: string } }, null>({
  kind: "aipatty.operator-route", version: 1, scope: "session", family: true,
  initial: () => ({}), checkpointWhen: () => true,
});

export function operatorRoute(body: Record<string, unknown>): OperatorRoute {
  if (Object.keys(body).some(key => !["destination", "content", "requestId", "expectedTitle"].includes(key))) {
    throw new HttpError(400, "A branch mention sends only text. Remove attachments and other message options first.");
  }
  const { destination, content, requestId, expectedTitle } = body;
  if (typeof destination !== "number" || !Number.isSafeInteger(destination) || destination < 1) {
    throw new HttpError(400, "Expected a numeric destination branch ID");
  }
  if (typeof requestId !== "string" || !operatorRouteRequestId.test(requestId)) throw new HttpError(400, "Invalid mention requestId");
  if (expectedTitle !== undefined && (typeof expectedTitle !== "string" || validTitle(expectedTitle) !== expectedTitle)) {
    throw new HttpError(400, "Expected an exact branch title");
  }
  return { destination, content: peerMessage(content), requestId, expectedTitle };
}

export function routeDigest(content: string, expectedTitle?: string): string {
  return createHash("sha256").update(JSON.stringify([content, expectedTitle])).digest("hex");
}

/** The number is the only address. A typed title can add a precondition, never select a new destination. */
export async function assertRouteTitle(tx: Tx, destination: ConversationId, expectedTitle: string) {
  if (branchTitle(destination, await tx.doc(BranchDoc, destination)) !== expectedTitle) {
    throw new HttpError(409, `Branch #${destination} changed title. Select the destination again by #ID.`);
  }
  let cursor;
  do {
    const page = await tx.scanConversations({}, 200, cursor);
    for (const record of page.items) {
      if (record.owner || record.id === destination) continue;
      const doc = await tx.doc(BranchDoc, record.id);
      if (!doc.archived && branchTitle(record.id, doc) === expectedTitle) {
        throw new HttpError(409, "That branch title is ambiguous. Select a specific branch or use its numeric ID.");
      }
    }
    cursor = page.next;
  } while (cursor);
}
