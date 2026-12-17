import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { maxProposalRows, StaleLabelSnapshot } from "../src/apps/accounts/proposal.ts";
import { openAccountsStore } from "../src/apps/accounts/store.ts";
import { editLedgerRow, fixtureProposalId, importLedgerRows, setupExampleLedger } from "./fixtures/accounts-sql.ts";
import { fixture } from "./helpers.ts";

const expense = { kind: "expense", category: "Household", subcategory: "Groceries", merchant: "Example merchant" } as const;
const empty = { pending: 0, approved: 0, rejected: 0, outdated: 0 };
const bulk = (snapshot: string | null) => ({ action: "approve-all", snapshot });

async function setup(t: TestContext) {
  const example = await setupExampleLedger(t);
  const db = new DatabaseSync(example.store.path);
  t.after(() => db.close());
  const records = () => db.prepare("SELECT * FROM classification_proposals ORDER BY position").all();
  return { ...example, db, records };
}

test("Labels validate all targets atomically and protect classified and Operator-approved rows by default", async t => {
  const { store, proposals, ids, ledger, records } = await setup(t);
  editLedgerRow(store, 1, { ...expense, saveRule: true });
  editLedgerRow(store, 3, { kind: "unassigned" });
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
  ]) assert.throws(() => proposals.stage(input));
  assert.deepEqual(ledger(), originalLedger);
  assert.deepEqual(records(), originalQueue, "invalid staging cannot leave partial inserts or affect previously queued items");
});

test("Approve A and Reject B are isolated, preserve originals and rules, and retain decisions across retries", async t => {
  const { ids, store, proposals, db, ledger, records } = await setup(t);
  editLedgerRow(store, 1, { ...expense, saveRule: true });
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

test("Pending amendments merge corrections in place, persist, and only invalidate review on effective changes", async t => {
  const { dir, store, ids, proposals, ledger, records } = await setup(t);
  editLedgerRow(store, 1, { ...expense, saveRule: true });
  const before = ledger(), savedRules = store.rules("0");
  const original = { id: ids[0], revision: before[0].revision, category: "Personal", subcategory: "Other", merchant: "Synthetic suggestion" };
  proposals.stage({ includeClassified: true, changes: [{ id: ids[1], kind: "income", category: "Income" }, original] });
  const view = store.reviewClassificationList(), queue = records();
  proposals.stageRules({ rules: [{ exampleId: ids[0], matchMode: "exact", applyExisting: true, saveForFuture: false, classification: expense }] });
  const rule = proposals.review();
  const correction = { id: original.id, revision: original.revision, merchant: null };
  assert.equal(proposals.stage({ includeClassified: true, changes: [correction] }).queued, 0);
  assert.deepEqual(store.reviewClassificationList(), view);

  assert.deepEqual(proposals.stage({ updatePending: true, changes: [correction, { id: ids[2], revision: 0, ...expense }] }),
    { status: "private_label_queue", review: "/apps/accounts/", tab: "Proposals", updated: 1, skipped: 1 });
  const amended = store.reviewClassificationList();
  assert.deepEqual(amended.items[1].after, { ...expense, category: "Personal", subcategory: "Other", merchant: null, provenance: "approved" });
  assert.notEqual(amended.items[1].token, view.items[1].token);
  assert.notEqual(amended.snapshot, view.snapshot);

  // Another writer using the same ledger revision merges against the latest patch, not the first review's values.
  const other = openAccountsStore(dir);
  try {
    assert.deepEqual(other.queueClassification({ updatePending: true,
      changes: [{ id: original.id, revision: original.revision, subcategory: null, category: null }] }), { updated: 1, skipped: 0 });
  } finally { other.close(); }
  const latest = store.reviewClassificationList();
  assert.deepEqual(latest.items.map(row => row.id), [2, 1]);
  assert.deepEqual(latest.items[0], view.items[0]);
  assert.deepEqual(latest.items[1].after, { ...expense, category: null, subcategory: null, merchant: null, provenance: "approved" });
  assert.equal(records()[1].position, queue[1].position);
  assert.deepEqual(latest.counts, view.counts);
  assert.deepEqual(ledger(), before);
  assert.deepEqual(store.rules("0"), savedRules);
  assert.deepEqual(proposals.review().proposal?.token, rule.proposal?.token);

  const reopened = openAccountsStore(dir);
  try {
    const saved = records();
    assert.deepEqual(reopened.queueClassification({ updatePending: true, changes: [
      { ...correction, category: null, subcategory: null, kind: "expense" }, // Same outcome; includes an unchanged ledger field.
    ] }), { updated: 0, skipped: 1 });
    assert.deepEqual(records(), saved, "no-op replay preserves the patch and token, regardless of property order or redundant fields");
    assert.deepEqual(reopened.reviewClassificationList(), latest);
    for (const previous of [view, amended]) {
      for (const action of ["approve", "reject"]) {
        assert.throws(() => reopened.decideClassification({ token: previous.items[1].token, action }), /no longer available/);
      }
      assert.throws(() => reopened.approveClassificationList(bulk(previous.snapshot)), StaleLabelSnapshot);
    }
    assert.deepEqual(ledger(), before);
    assert.deepEqual(records(), saved);
    assert.deepEqual(reopened.decideClassification({ token: latest.items[1].token, action: "approve" }), { status: "approved" });
    assert.deepEqual(ledger()[0], { ...before[0], category: null, subcategory: null, merchant: null, revision: before[0].revision + 1, needsReview: 1 });
    const restore = { id: ids[1], revision: before[1].revision, kind: "unassigned", category: null };
    assert.deepEqual(reopened.queueClassification({ updatePending: true, changes: [restore] }), { updated: 1, skipped: 0 });
    const reverted = reopened.reviewClassification().item!;
    assert.equal(reverted.after.kind, before[1].kind);
    assert.notEqual(reverted.token, latest.items[0].token, "returning to ledger values changes the reviewed suggestion, not its decision");
    assert.deepEqual(ledger()[1], before[1]);
  } finally { reopened.close(); }
});

test("Pending amendment batches roll back invalid corrections and cannot refresh stale or reopen decided rows", async t => {
  const { store, ids, ledger, records } = await setup(t);
  importLedgerRows(store, syntheticRows(2));
  const [approved, rejected, outdated, ...eligible] = [...ids, ...[4, 5].map(id => fixtureProposalId(store.path, id))];
  store.queueClassification({ changes: [approved, rejected, outdated, ...eligible].map(id => ({ id, ...expense, kind: id === rejected ? "refund" : "expense" })) });
  const view = store.reviewClassificationList();
  store.decideClassification({ token: view.items[0].token, action: "approve" });
  store.decideClassification({ token: view.items[1].token, action: "reject" });
  for (const rowId of [1, 2, 3]) editLedgerRow(store, rowId, { kind: "unassigned" });
  const before = [ledger(), records()] as const;
  const changes = [approved, rejected, outdated].map((id, i) => ({ id, revision: before[0][i].revision, merchant: null }));
  assert.deepEqual(store.queueClassification({ updatePending: true, changes }), { updated: 0, skipped: 3 });
  const valid = { id: eligible[0], revision: 0, merchant: "Corrected synthetic label" };
  const second = { id: eligible[1], revision: 0 };
  for (const invalid of [
    { id: eligible[1], merchant: null }, // No revision.
    { ...second, kind: "income" }, // Wrong direction.
    { ...second, category: "Personal" }, // Incompatible with omitted, still-proposed subcategory.
    { ...second, merchant: " " },
    { ...second, merchant: null, revision: 1 },
    { ...second, merchant: null, id: eligible[1].replace(/_5$/u, "_99") },
    { ...second, merchant: null, id: "tx_00000000000000000000000000000000_5" },
    { ...second, merchant: null, id: "5" }, second, valid,
  ]) {
    assert.throws(() => store.queueClassification({ updatePending: true, changes: [valid, invalid] }));
    assert.deepEqual([ledger(), records()], before);
  }
  for (const conflict of [{ includeClassified: true }, { refreshStale: true }, { refreshStale: false }]) {
    assert.throws(() => store.queueClassification({ ...conflict, updatePending: true, changes: [valid] }), /Omit includeClassified and refreshStale/);
    assert.deepEqual([ledger(), records()], before);
  }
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
  editLedgerRow(store, 1, { kind: "transfer" });
  editLedgerRow(store, 1, { kind: "unassigned" });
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
  editLedgerRow(store, 1, { kind: "unassigned", merchant: "Another manual change" });
  assert.throws(() => proposals.stage({ ...refresh, includeClassified: true }), /changed since it was queried/,
    "the same refresh request cannot requeue a suggestion after an intervening edit");
  assert.deepEqual(store.reviewClassification(), { item: null, counts: { ...empty, approved: 1, outdated: 2 } });
});

test("Bulk approval binds ordered targets and revisions, rolls back a mid-batch failure, and isolates the rule lane", async t => {
  const { db, ids, store, proposals, ledger, records } = await setup(t);
  importLedgerRows(store, ["2026-01-07,Synthetic stale row,Card,-1.00,synthetic-extra"]);
  const extra = fixtureProposalId(store.path, 4);
  const stage = (id: string, merchant: string) => store.queueClassification({ changes: [{ id, merchant }] });
  stage(ids[1], "Rejected label");
  stage(ids[0], "Old synthetic label");
  stage(extra, "Outdated label");
  editLedgerRow(store, 4, { kind: "unassigned" });
  const beforeArrival = store.reviewClassificationList();
  assert.deepEqual(beforeArrival.items.map(row => row.id), [2, 1], "show only actionable rows in queue order");
  stage(ids[2], "Later arrival");
  const beforeReject = store.reviewClassificationList();
  const unchangedBy = (decision: ReturnType<typeof bulk>, error: typeof StaleLabelSnapshot | RegExp) => {
    const before = [ledger(), records()];
    assert.throws(() => store.approveClassificationList(decision), error);
    assert.deepEqual([ledger(), records()], before);
  };
  unchangedBy(bulk(beforeArrival.snapshot), StaleLabelSnapshot);
  store.decideClassification({ token: beforeReject.items[0].token, action: "reject" });
  unchangedBy(bulk(beforeReject.snapshot), StaleLabelSnapshot);

  const beforeEdit = store.reviewClassificationList();
  editLedgerRow(store, 1, { ...expense, saveRule: true });
  unchangedBy(bulk(beforeEdit.snapshot), StaleLabelSnapshot);
  store.queueClassification({ includeClassified: true, refreshStale: true,
    changes: [{ id: ids[0], revision: ledger()[0].revision, merchant: "Updated synthetic label" }] });
  unchangedBy(bulk(beforeEdit.snapshot), StaleLabelSnapshot); // Same count; old token/revision replaced.
  assert.throws(() => store.decideClassification({ token: beforeEdit.items[0].token, action: "approve" }), /no longer available/);
  proposals.stageRules({ rules: [{ exampleId: ids[2], matchMode: "exact", applyExisting: true, saveForFuture: true, classification: expense }] });
  const rule = proposals.review().proposal!;
  const view = store.reviewClassificationList();
  assert.deepEqual(view.items.map(row => row.id), [3, 1]);
  const input = bulk(view.snapshot);
  assert.throws(() => proposals.decide(input), /no longer pending/);
  assert.throws(() => store.approveClassificationList(bulk(rule.token)), /Choose Approve all/);

  db.exec(`CREATE TRIGGER synthetic_late_failure BEFORE UPDATE ON classification_proposals WHEN new.transaction_id = 1
    BEGIN SELECT RAISE(ABORT, 'fixture-only diagnostic'); END;`);
  unchangedBy(input, /Could not save this decision/);
  db.exec("DROP TRIGGER synthetic_late_failure");
  const before = ledger(), savedRules = store.rules("0");
  const decisions = records();
  assert.deepEqual(store.approveClassificationList(input), { approved: 2, status: "approved" });
  assert.deepEqual(ledger(), [
    { ...before[0], merchant: "Updated synthetic label", revision: before[0].revision + 1 }, before[1],
    { ...before[2], merchant: "Later arrival", revision: before[2].revision + 1, provenance: "approved" }, before[3],
  ]);
  assert.deepEqual(store.reviewClassificationList(), { counts: { ...empty, approved: 2, rejected: 1, outdated: 1 }, items: [], snapshot: null });
  assert.deepEqual(records().filter(item => item.status !== "approved"), decisions.filter(item => item.transaction_id === 2 || item.transaction_id === 4));
  assert.equal(proposals.review().proposal?.token, rule.token);
  assert.deepEqual(store.rules("0"), savedRules);
  unchangedBy(input, StaleLabelSnapshot);
});

test("A single decision returns compact review metadata only when the tab already has the remaining list", async t => {
  const { store, ids } = await setup(t);
  const change = (id: string) => ({ id, merchant: "Example label" });
  store.queueClassification({ changes: ids.slice(0, 2).map(change) });
  const { items: [a, b], snapshot } = store.reviewClassificationList();
  const { status, review } = store.decideClassification({ token: a.token, action: "reject", snapshot });
  assert.equal(status, "rejected");
  assert.ok(review);
  assert.deepEqual({ ...review, items: [b] }, store.reviewClassificationList());
  store.queueClassification({ changes: [change(ids[2])] });
  assert.deepEqual(store.decideClassification({ token: b.token, action: "approve", snapshot: review.snapshot }), { status: "approved" },
    "decide the selected row, but require a full review to see the later arrival");
  assert.throws(() => store.approveClassificationList(bulk(review.snapshot)), StaleLabelSnapshot);
  assert.equal(store.reviewClassificationList().items[0].id, 3);
});

const syntheticRows = (count: number) => Array.from({ length: count }, (_, i) => `2026-01-07,Example row ${i + 1},Card,-1.00,synthetic-${i}`);

test("Only actionable additions use capacity; overflow rolls back stale replacements and new suggestions", async t => {
  const dir = await fixture(t);
  const store = openAccountsStore(dir);
  t.after(() => store.close());
  importLedgerRows(store, syntheticRows(maxProposalRows + 2));
  const prefix = fixtureProposalId(store.path, 1).slice(0, -1);
  const change = (id: number, revision = 0) => ({ id: `${prefix}${id}`, revision, merchant: "Capacity example" });
  let queued = 0;
  while (queued < maxProposalRows) {
    const changes = Array.from({ length: Math.min(75, maxProposalRows - queued) }, (_, i) => change(queued + i + 1));
    assert.deepEqual(store.queueClassification({ changes }), { queued: changes.length, skipped: 0 });
    queued += changes.length;
  }
  assert.deepEqual(store.queueClassification({ changes: [change(1)] }), { queued: 0, skipped: 1 });
  editLedgerRow(store, 1, { kind: "unassigned" });
  const prior = store.reviewClassificationList();
  assert.deepEqual(prior.counts, { ...empty, pending: maxProposalRows - 1, outdated: 1 });
  const changes = [change(2), change(1, 1), change(maxProposalRows + 1)];
  const input = { includeClassified: true, refreshStale: true, changes };
  using db = new DatabaseSync(store.path, { readOnly: true });
  const records = () => db.prepare("SELECT * FROM classification_proposals ORDER BY position").all();
  const before = records();
  assert.throws(() => store.queueClassification(input), /at most 1000 actionable.*Nothing was queued/);
  assert.deepEqual(records(), before);
  assert.deepEqual(store.reviewClassificationList(), prior);
  assert.deepEqual(store.queueClassification({ ...input, changes: changes.slice(0, 2) }), { queued: 1, skipped: 1 });
  const full = store.reviewClassificationList();
  assert.deepEqual(full.counts, { ...empty, pending: maxProposalRows });
  assert.equal(full.items.at(-1)!.id, 1);
  store.decideClassification({ token: full.items[0].token, action: "reject" });
  assert.deepEqual(store.queueClassification({ changes: [change(2), change(maxProposalRows + 1)] }), { queued: 1, skipped: 1 });
  assert.deepEqual(store.reviewClassificationList().counts, { ...empty, pending: maxProposalRows, rejected: 1 });
});

test("A grandfathered queue is preserved across restarts and drains in bounded reviewed windows", async t => {
  const dir = await fixture(t);
  const count = maxProposalRows + 25;
  const store = openAccountsStore(dir);
  try {
    importLedgerRows(store, syntheticRows(count + 1));
    // Synthetic pre-cap queue, constructed without bypassing the tool limits in the running app.
    using db = new DatabaseSync(store.path);
    db.prepare(`INSERT INTO classification_proposals (transaction_id, generation, revision, token, status, patch)
      SELECT t.id, i.generation, t.revision, lower(hex(randomblob(16))), 'pending', ?
      FROM transactions t CROSS JOIN ledger_identity i WHERE t.id <= ? ORDER BY t.id`).run(JSON.stringify(expense), count);
  } finally { store.close(); }

  const restarted = openAccountsStore(dir);
  try {
    const view = restarted.reviewClassificationList();
    assert.deepEqual(view.counts, { ...empty, pending: count });
    assert.deepEqual(view.items.map(row => row.id), Array.from({ length: maxProposalRows }, (_, i) => i + 1));
    const change = (id: number) => ({ id: fixtureProposalId(restarted.path, id), merchant: "Legacy window" });
    assert.deepEqual(restarted.queueClassification({ changes: [change(1)] }), { queued: 0, skipped: 1 });
    assert.throws(() => restarted.queueClassification({ changes: [change(count + 1)] }), /at most 1000 actionable/);
    const hidden = { id: fixtureProposalId(restarted.path, count - 1), revision: 0, merchant: "Corrected overflow label" };
    assert.deepEqual(restarted.queueClassification({ updatePending: true, changes: [hidden] }), { updated: 1, skipped: 0 });
    assert.throws(() => restarted.approveClassificationList(bulk(view.snapshot)), StaleLabelSnapshot, "an amendment beyond the displayed prefix stales the snapshot");
    const amended = restarted.reviewClassificationList();
    assert.deepEqual(amended.items, view.items, "old bulk request did not approve any visible rows");
    assert.deepEqual(amended.counts, view.counts);
    editLedgerRow(restarted, count, { kind: "unassigned" });
    assert.throws(() => restarted.approveClassificationList(bulk(amended.snapshot)), StaleLabelSnapshot, "an edit beyond the displayed prefix also stales the snapshot");
    const refreshed = restarted.reviewClassificationList();
    assert.deepEqual(refreshed.items, view.items);
    assert.deepEqual(restarted.approveClassificationList(bulk(refreshed.snapshot)), { status: "approved", approved: maxProposalRows });
    assert.throws(() => restarted.approveClassificationList(bulk(refreshed.snapshot)), StaleLabelSnapshot);
  } finally { restarted.close(); }

  const resumed = openAccountsStore(dir);
  try {
    const remaining = resumed.reviewClassificationList();
    assert.deepEqual(remaining.counts, { ...empty, pending: 24, approved: maxProposalRows, outdated: 1 });
    assert.deepEqual(remaining.items.map(row => row.id), Array.from({ length: 24 }, (_, i) => maxProposalRows + 1 + i));
    assert.equal(remaining.items.at(-1)!.after.merchant, "Corrected overflow label");
    assert.deepEqual(resumed.approveClassificationList(bulk(remaining.snapshot)), { status: "approved", approved: 24 });
    assert.deepEqual(resumed.reviewClassificationList(), { counts: { ...empty, approved: count - 1, outdated: 1 }, items: [], snapshot: null });
  } finally { resumed.close(); }
});

test("Migration preserves an existing ledger; current and older resets clear decisions and protect reused IDs", async t => {
  const dir = await fixture(t);
  const prior = openAccountsStore(dir);
  importLedgerRows(prior);
  editLedgerRow(prior, 1, { ...expense, saveRule: true });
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
    const oldList = store.reviewClassificationList();
    reset();
    importLedgerRows(store);
    assert.equal(store.ledger({}).rows.at(-1)!.id, 1);
    assert.deepEqual(store.reviewClassification(), { counts: empty, item: null });
    assert.throws(() => store.queueClassification({ changes: [change] }), /not in the current ledger/);
    assert.throws(() => store.queueClassification({ updatePending: true, changes: [{ ...change, revision: 0 }] }), /not in the current ledger/);
    const fresh = fixtureProposalId(store.path, 1);
    assert.deepEqual(store.queueClassification({ updatePending: true, changes: [{ ...change, id: fresh, revision: 0 }] }), { updated: 0, skipped: 1 });
    store.queueClassification({ changes: [{ ...change, id: fresh }] });
    for (const oldToken of [token, decided]) for (const action of ["approve", "reject"]) {
      assert.throws(() => store.decideClassification({ token: oldToken, action }), /no longer available/);
    }
    assert.equal(store.reviewClassification().item!.id, 1);
    assert.throws(() => store.approveClassificationList(bulk(oldList.snapshot)), StaleLabelSnapshot);
    assert.ok(store.ledger({}).rows.every(row => row.revision === 0));
    // Keep the next reset fixture independent.
    store.reset();
    importLedgerRows(store);
  }
});
