import { randomUUID } from "node:crypto";
import { arr, bool, compile, int, nullable, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { AccountsError, classification, kinds, maxName, taxonomy, type Fields } from "./model.ts";
import { maxRulePattern } from "./rule-pattern.ts";
import type { AccountsStore } from "./store.ts";

const transactionRef = /^tx_([a-f0-9]{32})_([1-9][0-9]{0,4})$/u;
// Both the per-call staging limit and the actionable queue/review-window limit.
export const maxProposalRows = 1_000;
export const maxProposalRules = 10;
export const ruleProposalSampleSize = 5;
export const proposalLifetimeSeconds = 10 * 60;
export const proposalPath = "/apps/accounts/";
export const proposalIdSelect = "SELECT 'tx_' || i.generation || '_' || t.id AS id FROM transactions AS t CROSS JOIN ledger_identity AS i WHERE i.singleton = 1";
const kindKeys = Object.keys(kinds) as (keyof typeof kinds)[];
const category = nullable(oneOf(Object.keys(taxonomy) as (keyof typeof taxonomy)[]));
const label = nullable(str({ minLength: 1, maxLength: maxName }));
export const proposalInput = obj({
  includeClassified: opt(bool({ description: "Set true only if Steve explicitly asked for corrections to already classified or Operator-approved rows." })),
  refreshStale: opt(bool({ description: "Set true only if Steve explicitly asked for fresh proposals for rows that changed since they were queued. Never reopens a decision." })),
  updatePending: opt(bool({ description: "Set true only on Steve's direct request to revise existing pending labels for specific transactions, using his explicit corrections. Omit includeClassified and refreshStale. Never queues new labels or reopens a decision." })),
  changes: arr(obj({
    id: str({ pattern: transactionRef.source, description: "Copy the exact generation-bound id from the Accounts proposal ID SELECT, not transactions.id or source_id." }),
    revision: opt(int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Copy t.revision from the same SQL result as id. Required with refreshStale or updatePending." })),
    kind: opt(oneOf(kindKeys)),
    category: opt(category),
    subcategory: opt(label),
    merchant: opt(label),
  }), { minItems: 1, maxItems: maxProposalRows }),
});
const validProposal = compile(proposalInput);

export const ruleProposalInput = obj({ rules: arr(obj({
  exampleId: str({ pattern: transactionRef.source, description: "Current generation-bound ledger ID from accounts_query_sql. Sets the account and money direction." }),
  matchMode: oneOf(["exact", "regex"]),
  pattern: opt(str({ minLength: 1, maxLength: maxRulePattern, description: "Required for regex, omitted for exact. Must match the example's original details using the Accounts regex subset." })),
  classification: obj({
    kind: oneOf(kindKeys.filter(kind => kind !== "unassigned")),
    category,
    subcategory: label,
    merchant: label,
  }),
  applyExisting: bool({ description: "Apply to all matching Unassigned, non-operator-approved rows in scope." }),
  saveForFuture: bool({ description: "Save and enable for future imports. Does not replace or resume an existing rule." }),
}), { minItems: 1, maxItems: maxProposalRules }) });
const validRuleProposal = compile(ruleProposalInput);

export function prepareRuleProposal(input: unknown) {
  if (!validRuleProposal.check(input)) {
    throw new AccountsError(`Supply 1–${maxProposalRules} typed rules with an example ID, match mode, complete classification and both intent flags.`);
  }
  for (const [index, rule] of input.rules.entries()) {
    if (!rule.applyExisting && !rule.saveForFuture) {
      throw new AccountsError(`Rule ${index + 1}: Set applyExisting or saveForFuture (or both).`);
    }
    if ((rule.matchMode === "regex") !== (rule.pattern !== undefined)) {
      throw new AccountsError(`Rule ${index + 1}: Supply a pattern for regex only. Exact is derived from the example.`);
    }
  }
  return input;
}

export function transactionTarget(id: string) {
  const [, generation, rowId] = transactionRef.exec(id)!;
  return { generation, rowId: Number(rowId) };
}

export function prepareProposal(input: unknown) {
  // Strict validation before the chat harness can coerce an optional null (or echo invalid input).
  if (!validProposal.check(input)) {
    throw new AccountsError(`Supply 1–${maxProposalRows} distinct transaction IDs from accounts_query_sql with typed classification fields. Only category, subcategory and merchant can be null.`);
  }
  if (input.updatePending) {
    if (input.includeClassified !== undefined || input.refreshStale !== undefined) {
      throw new AccountsError("Omit includeClassified and refreshStale when updating pending suggestions.");
    }
    if (input.changes.some(change => change.revision === undefined)) {
      throw new AccountsError("Include the current SQL revision for each transaction when updating pending suggestions.");
    }
  }
  if (input.refreshStale && input.changes.some(change => change.revision === undefined)) {
    throw new AccountsError("Include the current SQL revision for each transaction when requesting fresh suggestions for outdated rows.");
  }
  return input;
}

export function proposedFields(before: Fields, patch: Partial<Fields>, amountIn: number) {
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
  const { changes, ...options } = prepareProposal(input);
  const seen = new Set<string>();
  const targets = changes.map(({ id, revision, ...patch }) => {
    if (seen.has(id)) throw new AccountsError("Use each transaction ID at most once in a call.");
    if (!Object.keys(patch).length) throw new AccountsError("Supply at least one classification field for every transaction.");
    seen.add(id);
    return { ...transactionTarget(id), revision, patch };
  });
  return { targets, ...options };
}

export function proposalDecision(input: Record<string, unknown>) {
  const { token, action } = input;
  if (Object.keys(input).length !== 2 || typeof token !== "string" || (action !== "approve" && action !== "reject")) {
    throw new AccountsError("Choose Approve or Reject in the Accounts app.");
  }
  return { token, action };
}

export class StaleLabelSnapshot extends AccountsError {
  constructor() { super("The reviewed label list is no longer current. No changes were made by this request. Refresh the label queue and review it before approving again."); }
}

const isLabelSnapshot = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

export function labelRowDecision(input: Record<string, unknown>) {
  const { snapshot, ...decision } = input;
  if (snapshot !== undefined && !isLabelSnapshot(snapshot)) throw new AccountsError("Refresh the label queue before making a decision.");
  return { ...proposalDecision(decision), snapshot };
}

export function labelBulkDecision(input: Record<string, unknown>) {
  if (Object.keys(input).length !== 2 || input.action !== "approve-all" || !isLabelSnapshot(input.snapshot)) {
    throw new AccountsError("Choose Approve all from the reviewed transaction label list in Accounts.");
  }
  return input.snapshot;
}

export function accountsProposals(store: AccountsStore, now = () => performance.now()) {
  let pending: { draft: ReturnType<AccountsStore["draftRules"]>; token: string; expires: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => { pending = undefined; clearTimeout(timer); timer = undefined; };
  function current() {
    if (pending && now() >= pending.expires) clear();
    return pending;
  }
  function stage(input: unknown) {
    try {
      return { status: "private_label_queue", review: proposalPath, tab: "Proposals", ...store.queueClassification(input) };
    } catch (error) {
      throw error instanceof AccountsError ? error : new AccountsError("Could not save Accounts label suggestions. Refresh Proposals before trying again.");
    }
  }
  function stageRules(input: unknown) {
    if (current()) throw new AccountsError("An Accounts rule proposal is already pending. Open Accounts → Proposals and approve or reject that batch first.");
    let draft;
    try { draft = store.draftRules(input); }
    catch (error) {
      throw error instanceof AccountsError ? error : new AccountsError("Could not stage an Accounts proposal. Try again from current ledger IDs.");
    }
    pending = { token: randomUUID(), expires: now() + proposalLifetimeSeconds * 1000, draft };
    timer = setTimeout(clear, proposalLifetimeSeconds * 1000).unref();
    return { status: "pending_private_approval", review: proposalPath, tab: "Proposals", expiresInSeconds: proposalLifetimeSeconds };
  }
  function review() {
    const proposal = current();
    if (!proposal) return { proposal: null };
    const meta = { token: proposal.token, expiresInSeconds: Math.ceil((proposal.expires - now()) / 1000) };
    return { proposal: { ...meta, type: "rules" as const, ...proposal.draft.review } };
  }
  function decide(input: Record<string, unknown>) {
    const proposal = current();
    if (!proposal || input.token !== proposal.token) {
      throw new AccountsError("That proposal is no longer pending. Refresh Proposals before taking any action.");
    }
    const { action } = proposalDecision(input);
    // One shot, including on stale/failed approval; the operator must see a fresh proposal to retry.
    clear();
    if (action === "reject") return { status: "rejected" };
    try { store.applyRules(proposal.draft); }
    catch (error) {
      throw error instanceof AccountsError ? error : new AccountsError("Could not save the proposal. Check the ledger before staging again.");
    }
    return { status: "approved" };
  }
  return { stage, stageRules, review, decide, clear };
}