import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { accountsProposals, maxProposalRules, proposalLifetimeSeconds, ruleProposalSampleSize } from "../src/apps/accounts/proposal.ts";
import { openAccountsStore, regexRuleLimit } from "../src/apps/accounts/store.ts";
import { fixtureProposalId } from "./fixtures/accounts-sql.ts";
import { fixture } from "./helpers.ts";

const expense = (merchant: string) => ({ kind: "expense", category: "Household", subcategory: "Groceries", merchant });
const tx = (details: string, id: string, amount = -1, day = "2026-02-10") => `${day},"${details}",${amount},${id}`;
const file = (rows: string[], account = "Example household") => ({ account, currency: "GBP", csv: "date,details,amount,transaction_id\n" + rows.join("\n") });
const shopPattern = "^Fixture Shop [0-9]+$";

async function setup(t: TestContext, now?: () => number) {
  const dir = await fixture(t);
  const store = openAccountsStore(dir);
  const db = new DatabaseSync(store.path);
  const proposals = accountsProposals(store, now);
  t.after(() => { proposals.clear(); db.close(); store.close(); });
  const add = (rows: string[], account?: string) => {
    const input = file(rows, account), preview = store.previewImport(input);
    assert.deepEqual(preview.errors, []);
    assert.equal(store.commitImport({ ...input, token: preview.token }).added, rows.length);
  };
  const rowId = (source: string) => Number(db.prepare("SELECT id FROM transactions WHERE source_id = ?").get(source)!.id);
  const id = (source: string) => fixtureProposalId(store.path, rowId(source));
  const exact = (source: string, applyExisting = true, saveForFuture = false) => ({
    exampleId: id(source), matchMode: "exact", applyExisting, saveForFuture, classification: expense("Example Market"),
  });
  const regex = (source: string, pattern = shopPattern, applyExisting = true, saveForFuture = false) => ({
    ...exact(source, applyExisting, saveForFuture), matchMode: "regex", pattern, classification: expense("Example Shop"),
  });
  const edit = (source: string, input: Record<string, unknown>) => {
    const id = rowId(source);
    store.edit(id, { ...input, token: store.editPreview(id, input).token });
  };
  const review = () => {
    const { proposal } = proposals.review();
    assert.ok(proposal && "type" in proposal && proposal.type === "rules");
    return proposal;
  };
  const stage = (...rules: unknown[]) => { proposals.stageRules({ rules }); return review(); };
  const ledger = () => db.prepare("SELECT * FROM transactions ORDER BY id").all().map(row => ({ ...row }));
  const saved = () => ["rules", "regex_rules"].flatMap(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  const approve = (token: string) => proposals.decide({ token, action: "approve" });
  return { dir, store, db, proposals, add, id, rowId, exact, regex, edit, stage, ledger, saved, approve };
}

test("Rule batch previews and atomically applies all dates: exact Apply, future-only and regex Apply + Save", async t => {
  const { store, add, exact, regex, edit, stage, ledger, saved, approve } = await setup(t);
  const market = "Fixture Market";
  add([tx(market, "anchor", -1, "2001-01-01"), tx(market, "operator"), tx(market, "teacher"),
    tx(market, "wrong-direction", 1), tx("Fixture Payroll", "payroll", 1), tx("Fixture Payroll", "old-payroll", 1),
    tx("Fixture Shop 000", "shop"), tx("Fixture  Shop 000", "different-original"),
    tx("Fixture Other", "other-teacher"), tx("Fixture Other", "other-match"),
    ...Array.from({ length: 31 }, (_, i) => tx(" fixture   MARKET ", `market-${i}`)),
    ...Array.from({ length: 29 }, (_, i) => tx(`Fixture Shop ${i + 1}`, `shop-${i}`))]);
  add([tx(market, "wrong-account"), tx("Fixture Shop 001", "shop-wrong-account")], "Example second account");
  edit("operator", { kind: "unassigned" });
  edit("teacher", { ...expense("Earlier rule"), subcategory: null, saveRule: true });
  edit("other-teacher", { ...expense("Unrelated rule"), saveRule: true });
  add([tx(market, "partial-automatic"), tx("Fixture Shop 1", "shop-wrong-direction", 1)]);
  const payroll = { ...exact("payroll", false, true), classification: {
    kind: "income", category: "Income", subcategory: "Salary & wages", merchant: null,
  } };
  const before = ledger(), savedBefore = saved();
  const plan = stage(exact("anchor"), payroll, regex("shop", shopPattern, true, true));
  assert.deepEqual(ledger(), before, "staging writes nothing");
  assert.deepEqual(saved(), savedBefore);
  assert.deepEqual([plan.affected, plan.futureWrites], [62, 2]);
  assert.deepEqual(plan.rules.map(rule => [rule.applyExisting, rule.future, rule.affected, rule.approved, rule.classified, rule.exampleAppliedBy]), [
    [true, "none", 32, 2, 1, 1], [false, "create", 0, 0, 0, null], [true, "create", 30, 0, 0, 3],
  ]);
  assert.equal(plan.rules[0].matcher, "fixture market");
  assert.equal(plan.rules[0].example.datetime, "2001-01-01");
  assert.equal(plan.rules[1].incoming, true);
  assert.equal(plan.rules[2].samples.length, ruleProposalSampleSize);
  assert.ok(!plan.rules[0].samples.some(row => row.id === plan.rules[0].example.id));
  assert.deepEqual(approve(plan.token), { status: "approved" });
  assert.deepEqual(ledger(), before.map(row => {
    const source = String(row.source_id);
    const merchant = source === "anchor" || /^market-\d+$/u.test(source) ? "Example Market" :
      source === "shop" || /^shop-\d+$/u.test(source) ? "Example Shop" : null;
    return merchant ? { ...row, ...expense(merchant), provenance: "automatic", revision: 1 } : row;
  }));
  assert.deepEqual(saved().filter(rule => savedBefore.some(prior => prior.merchant === rule.merchant)), savedBefore,
    "Apply alone neither re-teaches the same matcher nor runs unrelated saved rules");
  const future = store.previewImport(file([tx(market, "new-market"), tx("Fixture Payroll", "new-payroll", 1), tx("Fixture Shop 900", "new-shop")]));
  assert.deepEqual(future.sample.map(row => [row.classification?.kind, row.classification?.merchant]),
    [["expense", "Earlier rule"], ["income", null], ["expense", "Example Shop"]]);
});

test("Rule inputs are typed and explicit; conflicts reject the batch without a pending plan", async t => {
  const { proposals, add, exact, regex, stage, ledger, saved } = await setup(t);
  add([tx("Fixture Shop 1", "anchor"), tx("Fixture Shop 1", "second")]);
  const base = exact("anchor"), both = { ...base, saveForFuture: true };
  const invalid: [unknown, RegExp][] = [
    [{ rules: [] }, /1–10 typed rules/],
    [{ rules: Array.from({ length: maxProposalRules + 1 }, () => base) }, /1–10 typed rules/],
    [{ rules: [base], sql: "SELECT 1" }, /typed rules/],
    [{ rules: [{ ...base, accountId: 1 }] }, /typed rules/],
    [{ rules: [{ ...base, exampleId: "1" }] }, /typed rules/],
    [{ rules: [{ ...base, exampleId: base.exampleId.replace(/_1$/, "_99") }] }, /not found/],
    [{ rules: [{ ...base, applyExisting: "true" }] }, /typed rules/],
    [{ rules: [{ ...base, saveForFuture: undefined }] }, /typed rules/],
    [{ rules: [{ ...base, applyExisting: false }] }, /Set applyExisting or saveForFuture/],
    [{ rules: [{ ...base, pattern: "Fixture" }] }, /pattern for regex only/],
    [{ rules: [{ ...base, matchMode: "regex" }] }, /pattern for regex only/],
    [{ rules: [regex("anchor", "(Fixture)+")] }, /Groups/],
    [{ rules: [regex("anchor", "^Unrelated$")] }, /must match the example/],
    [{ rules: [{ ...base, classification: { ...base.classification, kind: "refund" } }] }, /must be money in/],
    [{ rules: [{ ...base, classification: { ...base.classification, subcategory: "Flights" } }] }, /belonging to the category/],
    [{ rules: [{ ...base, classification: { ...base.classification, subcategory: null } }] }, /both a category and a subcategory/],
    [{ rules: [{ ...base, classification: { ...base.classification, merchant: " " } }] }, /Merchant must be/],
  ];
  const before = ledger();
  for (const [input, message] of invalid) assert.throws(() => proposals.stageRules(input), message);
  assert.throws(() => stage(base, regex("anchor")), /Rules \d and \d would update the same transaction.*Narrow a matcher/);
  assert.throws(() => stage(both, exact("second", false, true)), /same matcher.*only one future save/);
  assert.deepEqual(proposals.review(), { proposal: null });
  assert.deepEqual(ledger(), before);
  assert.deepEqual(saved(), []);
});

test("Rule batch saving preserves same active rules and normal future priority; paused or divergent same-matcher saves fail", async t => {
  const { store, add, exact, regex, edit, stage, ledger, saved, approve } = await setup(t);
  add([tx("Fixture Shop 1", "exact"), tx("Fixture Shop 2", "older"), tx("Fixture Shop 3", "anchor"), tx("Fixture Shop 3", "second")]);
  edit("exact", { ...expense("Existing exact"), saveRule: true });
  const older = "^Fixture Shop [12]$";
  edit("older", { ...expense("Existing oldest"), saveRule: true, matchMode: "regex", pattern: older });
  const existing = { ...regex("exact", older, false, true), classification: expense("Existing oldest") };
  const before = ledger(), savedBefore = saved();
  assert.throws(() => stage(regex("older", older, false, true)), /different classification.*Edit or resume/);
  const hold = stage(existing);
  assert.equal(hold.rules[0].future, "keep");
  assert.equal(hold.futureWrites, 0);
  approve(hold.token);
  assert.deepEqual(saved(), savedBefore, "no-op save keeps example, state and ID");
  const olderId = Number(savedBefore[1].id);
  store.pauseRule(olderId, { paused: true }, "regex");
  assert.throws(() => stage(existing), /paused.*Edit or resume/);
  store.pauseRule(olderId, { paused: false }, "regex");
  const draft = stage(regex("anchor", shopPattern, false, true),
    { ...regex("second", "^Fixture Shop [0-9]$", false, true), classification: expense("Newest regex") });
  approve(draft.token);
  assert.deepEqual(ledger(), before, "future-only never updates an example or any of its past matches");
  const imported = file([1, 2, 3].map(i => tx(`Fixture Shop ${i}`, `imported-${i}`)));
  const winners = () => store.previewImport(imported).sample.map(row => row.classification?.merchant);
  assert.deepEqual(winners(), ["Existing exact", "Existing oldest", "Example Shop"]);
  store.pauseRule(olderId, { paused: true }, "regex");
  assert.deepEqual(winners(), ["Existing exact", "Example Shop", "Example Shop"]);
  store.pauseRule(Number(saved().find(rule => rule.pattern === shopPattern)!.id), { paused: true }, "regex");
  assert.deepEqual(winners(), ["Existing exact", "Newest regex", "Newest regex"]);
});

test("Active regex capacity is reserved for the whole scope at staging and checked again at approval", async t => {
  const { db, add, regex, stage, rowId, ledger, saved, approve } = await setup(t);
  add([tx("Fixture Shop 1", "anchor"), tx("Fixture Shop 1", "incoming", 1)]);
  const insert = db.prepare(`INSERT INTO regex_rules (account_id, incoming, pattern, example_id, kind, category, subcategory)
    VALUES (1, 0, ?, ?, 'expense', 'Household', 'Groceries')`);
  const seed = (i: number) => insert.run(`^Fixture Shop ${[...String(i)].map(digit => `[${digit}]?`).join("")}`, rowId("anchor"));
  for (let i = 0; i < regexRuleLimit - 1; i++) seed(i);
  const one = regex("anchor", shopPattern, true, true);
  const two = regex("anchor", "^Fixture Shop [0-9]$", false, true);
  assert.throws(() => stage(one, two), /exceed 100 active regex/);
  const incoming = { ...regex("incoming", shopPattern, false, true), classification: {
    kind: "refund", category: "Household", subcategory: "Groceries", merchant: null,
  } };
  const plan = stage(one, incoming);
  seed(regexRuleLimit - 1);
  const before = ledger(), future = saved();
  assert.throws(() => approve(plan.token), /stale.*exceed 100 active regex/);
  assert.deepEqual(ledger(), before);
  assert.deepEqual(saved(), future);
  approve(stage(incoming).token); // Same matcher, separate money direction.
  assert.equal(saved().length, regexRuleLimit + 1);
});

test("One regex work budget covers the whole plan; save-only does not scan past rows", async t => {
  const { proposals, add, regex, stage, saved } = await setup(t);
  add(Array.from({ length: 500 }, (_, i) => tx("Fixture " + "a".repeat(500) + (i % 2 ? "z" : "x"), `work-${i}`)));
  const left = regex("work-0", ".+".repeat(12) + "x$");
  const right = regex("work-1", ".+".repeat(12) + "z$");
  for (const rule of [left, right]) {
    const view = stage(rule);
    assert.equal(view.affected, 250);
    proposals.decide({ token: view.token, action: "reject" });
  }
  assert.throws(() => stage(left, right), /work limit/);
  assert.deepEqual(proposals.review(), { proposal: null });
  assert.equal(stage(left, { ...right, applyExisting: false, saveForFuture: true }).affected, 250);
  assert.deepEqual(saved(), []);
});

test("Rule approval rejects new and lost matches, off-sample revisions, changed anchors and future rule context", async t => {
  const { store, add, regex, edit, stage, ledger, saved, approve, db } = await setup(t);
  add([tx("Fixture Shop 1", "anchor"), tx("Fixture Shop 7", "old", -1, "2001-01-01"),
    tx("Fixture Shop 9", "new-history-test", -1, "2001-01-01"), tx("Fixture Other", "nonmatch"),
    ...Array.from({ length: 28 }, (_, i) => tx(`Fixture Shop ${i + 10}`, `newer-${i}`))]);
  const input = regex("anchor", shopPattern, true, true);
  function stale(change: () => void, rule = input) {
    const plan = stage(rule);
    assert.ok(plan.rules[0].samples.every(row => row.datetime !== "2001-01-01"));
    change();
    const before = ledger(), future = saved();
    assert.throws(() => approve(plan.token), /stale.*No changes/);
    assert.throws(() => approve(plan.token), /no longer pending/);
    assert.deepEqual(ledger(), before);
    assert.deepEqual(saved(), future);
  }
  stale(() => add([tx("Fixture Shop 8", "new-off-sample", -1, "2000-01-01")]));
  stale(() => edit("old", { kind: "unassigned" })); // Now Operator-approved, so no longer eligible.
  stale(() => db.exec("UPDATE transactions SET revision = revision + 1 WHERE source_id = 'new-history-test'")); // Same count and sample.
  stale(() => edit("anchor", expense("Changed example")), { ...input, applyExisting: false });
  stale(() => edit("nonmatch", { ...expense("New priority context"), saveRule: true, matchMode: "regex", pattern: "^Fixture" }));
  stale(() => edit("newer-0", { ...expense("Exact takes priority"), saveRule: true }));
  stale(() => store.pauseRule(Number(saved().find(rule => rule.pattern === "^Fixture")!.id), { paused: true }, "regex"));
  stale(() => edit("anchor", { ...expense("New same matcher"), saveRule: true, matchMode: "regex", pattern: shopPattern }));
});

test("Rule proposals have a separate slot, expire, cannot replay and roll back all writes", async t => {
  let now = 0;
  const { dir, store, db, proposals, add, id, rowId, exact, regex, stage, ledger, saved, approve } = await setup(t, () => now);
  const rows = [tx("Fixture Market", "market"), tx("Fixture Shop 2", "shop")];
  add(rows);
  const first = exact("market", true, true), second = regex("shop", shopPattern, true, true);
  const label = (source: string) => ({ changes: [{ id: id(source), merchant: "Synthetic individual" }] });
  assert.equal(proposals.stage(label("market")).queued, 1);
  const { token } = stage(first, second);
  assert.throws(() => stage(first), /already pending/);
  assert.equal(proposals.stage(label("shop")).queued, 1, "a pending rule does not block new labels");
  const labelToken = store.reviewClassification().item!.token;
  assert.throws(() => store.decideClassification({ token, action: "approve" }), /no longer available/);
  assert.throws(() => approve(labelToken), /no longer pending/);
  assert.deepEqual(store.decideClassification({ token: labelToken, action: "reject" }), { status: "rejected" });
  assert.deepEqual(proposals.decide({ token, action: "reject" }), { status: "rejected" });
  assert.throws(() => approve(token), /no longer pending/);
  const expiring = stage(first);
  const reopened = openAccountsStore(dir);
  try {
    assert.deepEqual(accountsProposals(reopened).review(), { proposal: null }, "new app session has no staged rule batch");
    assert.deepEqual(reopened.reviewClassification(), store.reviewClassification());
  } finally { reopened.close(); }
  now += proposalLifetimeSeconds * 1000;
  assert.throws(() => approve(expiring.token), /no longer pending/);
  assert.equal(store.reviewClassification().item!.id, rowId("shop"), "rule expiry does not expire labels");
  const beforeReset = stage(first);
  store.reset();
  add(rows);
  assert.throws(() => approve(beforeReset.token), /stale.*not in the current ledger/);
  assert.throws(() => stage(first), /not in the current ledger/);
  const retry = stage(exact("market", true, true), regex("shop", shopPattern, true, true));
  const before = ledger();
  db.exec(`CREATE TRIGGER fixture_reject_rule BEFORE INSERT ON regex_rules
    BEGIN SELECT RAISE(ABORT, 'fixture should not appear in the response'); END;`);
  assert.throws(() => approve(retry.token), { message: "Could not save the proposal. Check the ledger before staging again." });
  assert.deepEqual(ledger(), before, "the earlier exact rule and historical update both rolled back");
  assert.deepEqual(saved(), []);
  assert.deepEqual(proposals.review(), { proposal: null });
});
