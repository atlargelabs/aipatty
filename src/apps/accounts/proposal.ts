import { randomUUID } from "node:crypto";
import { arr, compile, nullable, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { AccountsError, classification, kinds, maxName, taxonomy, type Fields } from "./model.ts";
import type { AccountsStore } from "./store.ts";

const transactionRef = /^tx_([a-f0-9]{32})_([1-9][0-9]{0,4})$/u;
export const maxProposalRows = 10;
export const proposalLifetimeSeconds = 10 * 60;
export const proposalPath = "/apps/accounts/";
export const proposalIdSelect = "SELECT 'tx_' || i.generation || '_' || t.id AS id FROM transactions AS t CROSS JOIN ledger_identity AS i WHERE i.singleton = 1";
export const proposalInput = obj({ changes: arr(obj({
  id: str({ pattern: transactionRef.source, description: "Copy the exact generation-bound id from the Accounts proposal ID SELECT, not transactions.id or source_id." }),
  kind: opt(oneOf(Object.keys(kinds) as (keyof typeof kinds)[])),
  category: opt(nullable(oneOf(Object.keys(taxonomy) as (keyof typeof taxonomy)[]))),
  subcategory: opt(nullable(str({ minLength: 1, maxLength: maxName }))),
  merchant: opt(nullable(str({ minLength: 1, maxLength: maxName }))),
}), { minItems: 1, maxItems: maxProposalRows }) });
const validProposal = compile(proposalInput);

export function prepareProposal(input: unknown) {
  // Strict validation before the chat harness can coerce an optional null (or echo invalid input).
  if (!validProposal.check(input)) {
    throw new AccountsError(`Supply 1–${maxProposalRows} distinct transaction IDs from accounts_query_sql with typed classification fields only. Only category, subcategory and merchant can be null.`);
  }
  return input;
}

export function proposedFields(before: Fields, patch: Omit<ReturnType<typeof prepareProposal>["changes"][number], "id">, amountIn: number) {
  if (!Object.keys(patch).length) throw new AccountsError("Supply at least one classification field for every transaction.");
  if (typeof patch.merchant === "string" && !patch.merchant.trim()) {
    throw new AccountsError("Use null to clear Merchant, not blank text.");
  }
  try {
    const validated = classification({ ...before, ...patch }, amountIn);
    return {
      kind: patch.kind === undefined ? before.kind : validated.kind,
      category: patch.category === undefined ? before.category : validated.category,
      subcategory: patch.subcategory === undefined ? before.subcategory : validated.subcategory,
      merchant: patch.merchant === undefined ? before.merchant : validated.merchant,
    };
  } catch (error) {
    if (!(error instanceof AccountsError)) throw error;
    throw new AccountsError(`${error.message} Omitted fields are kept; explicitly set incompatible fields to valid values or null (Category, Subcategory, Merchant only).`);
  }
}

export function proposalTargets(input: unknown) {
  const seen = new Set<string>();
  return prepareProposal(input).changes.map(({ id, ...patch }) => {
    if (seen.has(id)) throw new AccountsError("Use each transaction ID at most once in a proposal.");
    seen.add(id);
    const [, generation, rowId] = transactionRef.exec(id)!;
    return { generation, rowId: Number(rowId), patch };
  });
}

export function classificationProposals(store: AccountsStore, now = () => performance.now()) {
  let pending: { token: string; expires: number; draft: ReturnType<AccountsStore["draftClassification"]> } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => { pending = undefined; clearTimeout(timer); timer = undefined; };
  function current() {
    if (pending && now() >= pending.expires) clear();
    return pending;
  }
  function stage(input: unknown) {
    if (current()) throw new AccountsError("A classification proposal is already pending. Open Accounts → Proposals and approve or reject it first.");
    let draft;
    try { draft = store.draftClassification(input); }
    catch (error) {
      throw error instanceof AccountsError ? error : new AccountsError("Could not stage a classification proposal. Try again from current ledger IDs.");
    }
    pending = { token: randomUUID(), expires: now() + proposalLifetimeSeconds * 1000, draft };
    timer = setTimeout(clear, proposalLifetimeSeconds * 1000).unref();
    return { status: "pending_private_approval", review: proposalPath, tab: "Proposals", expiresInSeconds: proposalLifetimeSeconds };
  }
  function review() {
    const proposal = current();
    if (!proposal) return { proposal: null };
    return { proposal: { token: proposal.token, expiresInSeconds: Math.ceil((proposal.expires - now()) / 1000),
      rows: proposal.draft.rows.map(({ revision: _revision, ...row }) => row) } };
  }
  function decide(input: Record<string, unknown>) {
    const proposal = current();
    if (!proposal || input.token !== proposal.token) {
      throw new AccountsError("That proposal is no longer pending. Refresh Proposals before taking any action.");
    }
    if (Object.keys(input).length !== 2 || (input.action !== "approve" && input.action !== "reject")) {
      throw new AccountsError("Choose Approve or Reject in the Accounts app.");
    }
    // One shot, including on stale/failed approval; the operator must see a fresh proposal to retry.
    clear();
    if (input.action === "reject") return { status: "rejected" };
    try { store.applyClassification(proposal.draft); }
    catch (error) {
      throw error instanceof AccountsError ? error : new AccountsError("Could not save the proposal. Check the ledger before staging again.");
    }
    return { status: "approved" };
  }
  return { stage, review, decide, clear };
}