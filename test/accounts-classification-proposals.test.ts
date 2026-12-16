import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { accountsProposals, maxProposalRows } from "../src/apps/accounts/proposal.ts";
import { openAccountsStore, type AccountsStore } from "../src/apps/accounts/store.ts";
import { fixtureProposalId } from "./fixtures/accounts-sql.ts";
import { fixture } from "./helpers.ts";

const exampleRows = [
  "2026-01-01T10:00:00+00:00,Original first fixture,Card fixture,-2.10,Bank fixture one",
  "2026-01-02,Original second fixture,Credit fixture,7.25,Bank fixture two",
  "2026-01-03,Original third fixture,Card fixture,-1.09,",
];
const expense = { kind: "expense", category: "Household", subcategory: "Groceries", merchant: "Example merchant" } as const;
const empty = { pending: 0, approved: 0, rejected: 0, outdated: 0 };

function importRows(store: AccountsStore, rows: string[]) {
  const input = { account: "Example account", currency: "GBP", csv: "date,details,payment_type,amount,transaction_id\n" + rows.join("\n") };
  const preview = store.previewImport(input);
  assert.deepEqual(preview.errors, []);
  assert.equal(store.commitImport({ ...input, token: preview.token }).added, rows.length);
}
function edit(store: AccountsStore, id: number, input: Record<string, unknown>) {
  store.edit(id, { ...input, token: store.editPreview(id, input).token });
}
async function setup(t: TestContext, rows = exampleRows) {
  const dir = await fixture(t);
  const store = openAccountsStore(dir);
  const proposals = accountsProposals(store);
  const db = new DatabaseSync(store.path);
  t.after(() => { proposals.clear(); db.close(); store.close(); });
  if (rows.length) importRows(store, rows);
  const ids = [1, 2, 3].map(id => fixtureProposalId(store.path, id));
  const ledger = () => store.ledger({}).rows.sort((a, b) => a.id - b.id).map(row => ({ ...row }));
  const records = () => db.prepare("SELECT * FROM classification_proposals ORDER BY position").all();
  return { dir, store, proposals, db, ids, ledger, records };
}

test("Labels validate all targets atomically and protect classified and Operator-approved rows by default", async t => {
  const { store, proposals, ids, ledger, records } = await setup(t);
  edit(store, 1, { ...expense, saveRule: true });
  edit(store, 3, { kind: "unassigned" });
  proposals.stage({ changes: [{ id: ids[1], kind: "income" }] });
  const originalQueue = records(), originalLedger = ledger();
  const badChanges = [
    { id: ids[0] }, { id: ids[0], kind: null, merchant: "Fixture" },
    { id: ids[0], kind: "transfer" }, { id: ids[0], category: null },
    { id: ids[0], category: "Personal" }, { id: ids[0], kind: "refund" },
    { id: ids[0], merchant: " " }, { id: ids[0], merchant: null, amountIn: 7 },
    { id: ids[0].replace(/_1$/u, "_99"), merchant: "Missing transaction" },
    { id: ids[0], revision: 0, merchant: "Old revision" },
    { id: "tx_00000000000000000000000000000000_1", merchant: "Old generation" },
  ];
  const append = { id: ids[2], merchant: "New synthetic suggestion" };
  for (const change of badChanges) assert.throws(() => proposals.stage({ includeClassified: true, changes: [append, change] }));
  for (const input of [
    { changes: [append] }, { changes: [{ id: ids[0], merchant: null }] },
    { changes: [append, append], includeClassified: true }, { changes: [append], confirmed: true },
    { changes: [append], includeClassified: "true" }, { changes: [append], refreshStale: null },
    { changes: Array.from({ length: maxProposalRows + 1 }, () => append) },
  ]) assert.throws(() => proposals.stage(input));
  assert.deepEqual(ledger(), originalLedger);
  assert.deepEqual(records(), originalQueue, "invalid staging cannot leave partial inserts or affect previously queued items");
});

test("Approve A and Reject B are isolated, preserve originals and rules, and retain decisions across retries", async t => {
  const { ids, store, proposals, db, ledger, records } = await setup(t);
  edit(store, 1, { ...expense, saveRule: true });
  const originals = () => db.prepare(`SELECT id, account_id, datetime, day, statement_time, details, payment_type, source_id,
    amount_in, amount_out, descriptor_key FROM transactions ORDER BY id`).all();
  const history = () => ["accounts", "batches", "rules", "regex_rules"].map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const untouched = [originals(), history()];
  const before = ledger();
  const first = { changes: [{ id: ids[0], merchant: null }], includeClassified: true };
  const second = { changes: [{ id: ids[1], kind: "income", category: "Income", subcategory: "Other" }] };
  assert.deepEqual(proposals.stage(first), { status: "private_label_queue", review: "/apps/accounts/", tab: "Proposals", queued: 1, skipped: 0 });
  assert.equal(proposals.stage(second).queued, 1);
  assert.equal(proposals.stage(first).queued, 0, "same-label staging retry is a no-op");
  assert.equal(proposals.stage({ changes: [{ id: ids[2], category: null }] }).queued, 0, "do not queue unchanged classifications");
  assert.equal(proposals.stage({ changes: [{ id: ids[0], revision: before[0].revision, merchant: "Changed suggestion" }],
    includeClassified: true, refreshStale: true }).queued, 0);
  const view = store.reviewClassification();
  const a = view.item!;
  assert.deepEqual(view.counts, { ...empty, pending: 2 });
  assert.deepEqual(a, { token: a.token, id: 1, datetime: before[0].datetime, details: before[0].details, account: before[0].account,
    currency: "GBP", amountIn: 0, amountOut: 210, before: { ...expense, provenance: "approved" },
    after: { ...expense, merchant: null, provenance: "approved" } });
  assert.deepEqual(records().map(row => JSON.parse(String(row.patch))), [{ merchant: null }, { kind: "income", category: "Income", subcategory: "Other" }]);
  assert.deepEqual(ledger(), before);
  assert.throws(() => store.decideClassification({ token: a.token, action: "approve", changes: first.changes }), /Choose Approve or Reject/);
  assert.deepEqual(store.decideClassification({ token: a.token, action: "approve" }), { status: "approved" });
  const applied = [{ ...before[0], merchant: null, revision: before[0].revision + 1 }, ...before.slice(1)];
  assert.deepEqual(ledger(), applied);
  const b = store.reviewClassification().item!;
  assert.deepEqual([b.id, b.after.kind], [2, "income"]);
  assert.deepEqual(store.decideClassification({ token: a.token, action: "approve" }), { status: "approved" });
  assert.throws(() => store.decideClassification({ token: a.token, action: "reject" }), /already been decided/);
  assert.equal(store.reviewClassification().item!.token, b.token);
  assert.deepEqual(store.decideClassification({ token: b.token, action: "reject" }), { status: "rejected" });
  assert.deepEqual(store.decideClassification({ token: b.token, action: "reject" }), { status: "rejected" });
  assert.throws(() => store.decideClassification({ token: b.token, action: "approve" }), /already been decided/);
  assert.equal(proposals.stage(first).queued, 0);
  assert.equal(proposals.stage(second).queued, 0);
  assert.equal(proposals.stage({ changes: [{ id: ids[1], revision: before[1].revision, merchant: "Different suggestion" }],
    includeClassified: true, refreshStale: true }).queued, 0);
  assert.deepEqual(store.reviewClassification(), { item: null, counts: { ...empty, approved: 1, rejected: 1 } });
  assert.deepEqual(records().map(row => row.patch), [null, null]);
  assert.deepEqual(ledger(), applied, "rejection and replays never write to any transaction");
  assert.deepEqual([originals(), history()], untouched);
});

test("A failed decision leaves both the transaction and its queue item unchanged, and retryable", async t => {
  const { proposals, ids, store, ledger, db } = await setup(t);
  proposals.stage({ changes: [{ id: ids[0], ...expense }, { id: ids[1], kind: "income" }] });
  const view = store.reviewClassification(), before = ledger();
  const decision = { token: view.item!.token, action: "approve" };
  db.exec(`CREATE TRIGGER synthetic_failure BEFORE UPDATE ON classification_proposals
    BEGIN SELECT RAISE(ABORT, 'fixture-only diagnostic'); END;`);
  assert.throws(() => store.decideClassification(decision), { message: /^Could not save this decision/ });
  assert.deepEqual(ledger(), before, "the row update rolls back if recording its decision fails");
  assert.deepEqual(store.reviewClassification(), view);
  db.exec("DROP TRIGGER synthetic_failure");
  store.decideClassification(decision);
  assert.deepEqual(store.reviewClassification().counts, { ...empty, pending: 1, approved: 1 });
  assert.equal(store.reviewClassification().item!.id, 2);
});

test("Manual edit and rule application stale only overlapping labels; replacement cannot retarget old requests", async t => {
  const { ids, store, proposals, ledger } = await setup(t);
  const suggestions = { changes: [{ id: ids[0], merchant: "First suggestion" }, { id: ids[1], merchant: "Second suggestion" },
    { id: ids[2], merchant: "Third suggestion" }] };
  proposals.stage(suggestions);
  const a = store.reviewClassification().item!;
  // Two revisions, even though this ends with the same fields as the original.
  edit(store, 1, { kind: "transfer" });
  edit(store, 1, { kind: "unassigned" });
  const b = store.reviewClassification().item!;
  assert.equal(b.id, 2);
  proposals.stageRules({ rules: [{ matchMode: "exact", exampleId: ids[1], applyExisting: true, saveForFuture: false,
    classification: { kind: "income", category: "Income", subcategory: "Other", merchant: "Synthetic Rule" } }] });
  proposals.decide({ token: proposals.review().proposal!.token, action: "approve" });
  const before = ledger();
  const c = store.reviewClassification();
  assert.equal(c.item!.id, 3);
  assert.deepEqual(c.counts, { ...empty, pending: 1, outdated: 2 });
  for (const item of [a, b]) for (const action of ["approve", "reject"]) {
    assert.throws(() => store.decideClassification({ token: item.token, action }), /outdated.*No changes/);
  }
  assert.deepEqual(ledger(), before);
  assert.equal(proposals.stage(suggestions).queued, 0);
  assert.throws(() => proposals.stage({ changes: [suggestions.changes[0]], refreshStale: true }), /Include the current SQL revision/);
  const refresh = { changes: [{ ...suggestions.changes[0], revision: before[0].revision }], refreshStale: true };
  assert.throws(() => proposals.stage(refresh), /explicit request/);
  assert.equal(proposals.stage({ ...refresh, includeClassified: true }).queued, 1);
  assert.equal(proposals.stage({ ...refresh, includeClassified: true }).queued, 0);
  assert.equal(store.reviewClassification().item!.id, 3, "replacement joins the back of the queue");
  store.decideClassification({ token: c.item!.token, action: "approve" });
  const fresh = store.reviewClassification();
  assert.deepEqual(fresh.counts, { ...empty, approved: 1, pending: 1, outdated: 1 });
  assert.equal(fresh.item!.id, 1);
  assert.notEqual(fresh.item!.token, a.token);
  for (const action of ["approve", "reject"]) assert.throws(() => store.decideClassification({ token: a.token, action }), /no longer available/);
  assert.deepEqual(store.reviewClassification(), fresh);
  edit(store, 1, { kind: "unassigned", merchant: "Another manual change" });
  assert.throws(() => proposals.stage({ ...refresh, includeClassified: true }), /changed since it was queried/,
    "the same refresh request cannot requeue a suggestion after an intervening edit");
  assert.deepEqual(store.reviewClassification(), { item: null, counts: { ...empty, approved: 1, outdated: 2 } });
});

test("Thousands of suggestions accumulate across calls, and a restart resumes queue and decision progress", async t => {
  const dir = await fixture(t);
  const count = 2_431;
  const rows = Array.from({ length: count }, (_, i) => `2026-01-07,Example row ${i + 1},Card,-1.00,synthetic-${i}`);
  const store = openAccountsStore(dir);
  let reviewed: ReturnType<AccountsStore["reviewClassification"]>;
  let rejected: string;
  try {
    importRows(store, rows.slice(0, 1_500));
    importRows(store, rows.slice(1_500));
    const prefix = fixtureProposalId(store.path, 1).slice(0, -1);
    const input = Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i + 1}`, ...expense }));
    for (let i = 0; i < input.length; i += maxProposalRows) {
      const changes = input.slice(i, i + maxProposalRows);
      assert.deepEqual(store.queueClassification({ changes }), { queued: changes.length, skipped: 0 });
    }
    rejected = store.reviewClassification().item!.token;
    store.decideClassification({ token: rejected, action: "reject" });
    reviewed = store.reviewClassification();
    assert.deepEqual(reviewed.counts, { ...empty, pending: count - 1, rejected: 1 });
    assert.equal(reviewed.item!.id, 2);
    assert.equal(reviewed.item!.details, "Example row 2");
    assert.ok(JSON.stringify(reviewed).length < 1_000, "return only one row, not the whole queue");
  } finally { store.close(); }
  const restarted = openAccountsStore(dir);
  try {
    assert.deepEqual(restarted.reviewClassification(), reviewed);
    assert.deepEqual(restarted.decideClassification({ token: rejected, action: "reject" }), { status: "rejected" });
    assert.deepEqual(restarted.decideClassification({ token: reviewed.item!.token, action: "approve" }), { status: "approved" });
    assert.deepEqual(restarted.reviewClassification().counts, { ...empty, pending: count - 2, rejected: 1, approved: 1 });
    assert.equal(restarted.reviewClassification().item!.id, 3);
  } finally { restarted.close(); }
});

test("Migration preserves an existing ledger; current and older resets clear decisions and protect reused IDs", async t => {
  const dir = await fixture(t);
  const prior = openAccountsStore(dir);
  importRows(prior, exampleRows);
  edit(prior, 1, { ...expense, saveRule: true });
  const oldSnapshot = [prior.ledger({}), prior.rules("0")];
  const oldId = fixtureProposalId(prior.path, 1);
  prior.close();
  using db = new DatabaseSync(prior.path);
  db.exec("DROP TABLE classification_proposals"); // Synthetic pre-queue schema.
  const store = openAccountsStore(dir);
  t.after(() => store.close());
  assert.deepEqual([store.ledger({}), store.rules("0")], oldSnapshot);
  assert.equal(fixtureProposalId(store.path, 1), oldId);
  assert.deepEqual(store.reviewClassification(), { item: null, counts: empty });
  for (const reset of [() => store.reset(), () => {
    // Legacy release deletes transactions but does not know the queue table. FK cascade still removes its rows.
    const legacy = new DatabaseSync(store.path);
    try { legacy.exec(`BEGIN IMMEDIATE; DELETE FROM rules; DELETE FROM regex_rules; DELETE FROM batches;
      DELETE FROM transactions; DELETE FROM accounts; UPDATE ledger_identity SET generation = lower(hex(randomblob(16))); COMMIT;`); }
    finally { legacy.close(); }
  }]) {
    const id = fixtureProposalId(store.path, 1), nextId = fixtureProposalId(store.path, 2);
    const change = { id, merchant: "Synthetic suggestion" };
    store.queueClassification({ includeClassified: true, changes: [change, { id: nextId, kind: "income" }] });
    const decided = store.reviewClassification().item!.token;
    store.decideClassification({ token: decided, action: "reject" });
    const token = store.reviewClassification().item!.token;
    reset();
    importRows(store, exampleRows);
    assert.equal(store.ledger({}).rows.at(-1)!.id, 1);
    assert.deepEqual(store.reviewClassification(), { counts: empty, item: null });
    assert.throws(() => store.queueClassification({ changes: [change] }), /not in the current ledger/);
    const fresh = fixtureProposalId(store.path, 1);
    store.queueClassification({ changes: [{ ...change, id: fresh }] });
    for (const oldToken of [token, decided]) for (const action of ["approve", "reject"]) {
      assert.throws(() => store.decideClassification({ token: oldToken, action }), /no longer available/);
    }
    assert.equal(store.reviewClassification().item!.id, 1);
    assert.ok(store.ledger({}).rows.every(row => row.revision === 0));
    // Keep the next reset fixture independent.
    store.reset();
    importRows(store, exampleRows);
  }
});
