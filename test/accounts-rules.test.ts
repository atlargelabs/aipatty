import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { matchLimit, openAccountsStore, type AccountsStore } from "../src/apps/accounts/store.ts";
import { fixture } from "./helpers.ts";

const header = "date,details,payment_type,amount,transaction_id\n";
const example = (suffix: string) => `AMAZON MKTPLACE EXAMPLE${suffix}`;
const tx = (details: string, id: string, amount = -1, paymentType = "Card") =>
  `2026-04-01,"${details}",${paymentType},${amount},${id}\n`;
const input = (rows: string, account = "Example current") => ({ account, currency: "GBP", csv: header + rows });
const fields = (merchant: string) => ({ kind: "expense", category: "Household", subcategory: "Other", merchant });
const draft = (pattern: string) => ({ matchMode: "regex", pattern });
const anchored = draft("^AMAZON MKTPLACE EXAMPLE[0-9]+$");
const broader = draft("MKTPLACE EXAMPLE[0-9]+");

function commit(store: AccountsStore, args: ReturnType<typeof input>) {
  const plan = store.previewImport(args);
  assert.deepEqual(plan.errors, []);
  return store.commitImport({ ...args, token: plan.token });
}
function allRows(store: AccountsStore) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const page = store.ledger({ offset: String(offset) });
    rows.push(...page.rows.map(row => ({ ...row })));
    if (page.next === null) return rows;
    offset = page.next;
  }
}
function row(store: AccountsStore, sourceId: string) {
  const found = allRows(store).find(row => row.sourceId === sourceId);
  assert.ok(found, `missing synthetic row ${sourceId}`);
  return found;
}
function teach(store: AccountsStore, id: number, merchant: string, matcher = {}) {
  const { token } = store.editPreview(id, matcher);
  return store.edit(id, { ...matcher, ...fields(merchant), token, saveRule: true });
}
async function open(t: TestContext) {
  const store = openAccountsStore(await fixture(t));
  t.after(store.close);
  return store;
}

test("Accounts import preview and commit prefer active exact, then the oldest active regex on original details", async t => {
  const store = await open(t);
  commit(store, input(tx(example("123"), "seed") + tx(example("456"), "second")));
  const seed = row(store, "seed").id;
  teach(store, seed, "Oldest regex", anchored);
  teach(store, row(store, "second").id, "Newer regex", broader);
  teach(store, seed, "Exact first");
  const firstRegex = store.rules(undefined).rows.find(rule => rule.pattern === anchored.pattern)!;
  const exact = store.editPreview(seed).rule!;
  assert.equal(store.rules(undefined).rows.length, 3);

  const args = input(tx("  amazon   mktplace example123  ", "exact") + tx(example("456").toLowerCase(), "regex") +
    tx(`Posted ${example("789")} pending`, "fallback") + tx("AMAZON MKTPLACE  EXAMPLE456", "original-spaces") +
    tx(example("456"), "credit", 1) + tx("Other details", "payment-type", -1, example("456")));
  const plan = store.previewImport(args);
  assert.deepEqual(plan.sample.map(line => line.classification?.merchant ?? null), [
    "Exact first", "Oldest regex", "Newer regex", null, null, null,
  ]);
  assert.equal(row(store, "second").merchant, "Newer regex", "preview does not change an existing approved row");
  assert.equal(store.previewImport({ ...args, account: "Example savings" }).automatic, 0);
  assert.equal(store.commitImport({ ...args, token: plan.token }).added, 6);
  assert.equal(row(store, "regex").provenance, "automatic");
  assert.equal(row(store, "regex").merchant, "Oldest regex");
  assert.equal(row(store, "regex").details, example("456").toLowerCase());
  assert.equal(row(store, "original-spaces").provenance, "review");

  const page = input(Array.from({ length: 12 }, (_, i) => tx("Unrelated fixture", `filler-${i}`)).join("") + tx(example("789"), "after-sample"));
  const batch = { account: page.account, currency: page.currency, files: [page.csv] };
  const before = store.previewBatchImport(batch);
  assert.equal(before.files[0].automatic, 1);
  assert.ok(before.files[0].sample.every(row => row.classification === null));
  store.pauseRule(Number(firstRegex.id), { paused: true }, "regex");
  assert.throws(() => store.commitBatchImport({ ...batch, token: before.token }), /no longer current/, "a winner changed outside the sample");
  assert.ok(!store.ledger({}).rows.some(row => row.sourceId === "after-sample" || row.sourceId?.startsWith("filler-")));
  const after = store.previewBatchImport(batch);
  assert.equal(store.commitBatchImport({ ...batch, token: after.token }).added, 13);
  assert.equal(row(store, "after-sample").merchant, "Newer regex");
  assert.equal(store.commitBatchImport({ ...batch, token: after.token }).repeated, true);

  store.pauseRule(exact.id, { paused: true });
  store.pauseRule(Number(firstRegex.id), { paused: false }, "regex");
  assert.equal(store.previewImport(input(tx(example("123"), "paused-exact"))).sample[0].classification?.merchant, "Oldest regex");
  assert.equal(row(store, "exact").merchant, "Exact first", "pause/resume never rewrites imported rows");
});

test("Accounts regex past previews bind the pattern and rows, and only explicit visible selections are written", async t => {
  const store = await open(t);
  commit(store, input(tx(example("123"), "seed") + tx(example("789"), "protected") +
    tx(example("456"), "inflow", 1) + tx("AMAZON  MKTPLACE EXAMPLE456", "not-original-match") +
    Array.from({ length: 30 }, (_, i) => tx(example(`${500 + i}`), `past-${i}`)).join("")));
  commit(store, input(tx(example("456"), "outside-account"), "Example savings"));
  const seed = row(store, "seed").id;
  const human = row(store, "protected").id;
  store.edit(human, { ...fields("Operator exception"), token: store.editPreview(human).token });
  const before = store.ledger({});
  const exact = store.editPreview(seed);
  assert.equal(exact.eligible, 0);
  const preview = store.editPreview(seed, anchored);
  assert.deepEqual([preview.eligible, preview.protected, preview.automatic, preview.matches.length], [30, 1, 0, matchLimit]);
  assert.deepEqual(store.rules(undefined).rows, []);
  assert.deepEqual(store.ledger({}), before, "preview does not approve or backfill a single row");
  const selected = preview.matches[0].id;
  const hidden = row(store, "past-0").id;
  assert.ok(!preview.matches.some(row => row.id === hidden));
  const change = { ...anchored, ...fields("Regex backfill"), token: preview.token };
  assert.throws(() => store.edit(seed, { ...change, ...broader, past: [selected] }), /preview has changed/);
  assert.throws(() => store.edit(seed, { ...change, past: "all" }), /Reopen transaction review/);
  for (const id of [human, hidden, row(store, "inflow").id, row(store, "outside-account").id, row(store, "not-original-match").id]) {
    assert.throws(() => store.edit(seed, { ...change, past: [id], saveRule: true }), /eligible transactions/);
  }
  assert.throws(() => store.edit(seed, { ...change, ...draft("(x+)+"), saveRule: true }), /Groups/);
  assert.throws(() => store.editPreview(seed, draft("^NONMATCH$")), /does not match the original details/);
  assert.throws(() => store.editPreview(seed, { matchMode: "glob" }), /Select Exact details or Regex/);
  assert.deepEqual(store.ledger({}), before);
  assert.deepEqual(store.rules(undefined).rows, []);

  // A concurrent change to an eligible row outside the displayed sample stales the preview too.
  store.edit(hidden, { ...fields("Another operator exception"), token: store.editPreview(hidden).token });
  assert.throws(() => store.edit(seed, { ...change, past: [selected] }), /preview has changed/);
  const fresh = store.editPreview(seed, anchored);
  assert.deepEqual(store.edit(seed, { ...change, token: fresh.token, past: [selected] }), { updated: 1, savedRule: false });
  assert.equal(row(store, "past-29").provenance, "automatic");
  assert.equal(row(store, "past-28").provenance, "review");
  assert.equal(row(store, "protected").merchant, "Operator exception");
  assert.equal(row(store, "past-0").merchant, "Another operator exception");
  assert.equal(store.previewImport(input(tx(example("999"), "future"))).automatic, 0, "backfilling alone did not teach a rule");
});

for (const mode of ["exact", "regex"] as const) {
  test(`Accounts ${mode} bulk assignment uses only the draft on all matching non-approved Unassigned rows`, async t => {
    const store = await open(t);
    const details = example("123");
    commit(store, input(tx(details, "seed") + tx(details, "teacher") + tx(details, "approved-unassigned") +
      tx(details, "inflow", 1) + tx("Another shop", "other-teacher") + tx("Another shop", "other-match") +
      Array.from({ length: 44 }, (_, i) => tx(i % 2 ? details : mode === "regex" ? example("456") : " amazon  mktplace example123 ", `past-${i}`)).join("")));
    commit(store, input(tx(details, "other-account"), "Example savings"));
    const seed = row(store, "seed").id;
    const teacher = row(store, "teacher").id;
    const approved = row(store, "approved-unassigned").id;
    store.edit(approved, { kind: "unassigned", token: store.editPreview(approved).token });
    teach(store, teacher, "Oldest regex", anchored);
    teach(store, teacher, "Newer regex", broader);
    teach(store, row(store, "other-teacher").id, "Unrelated rule");
    teach(store, teacher, "Exact winner");
    commit(store, input(tx(details, "automatic")));
    const exact = { matchMode: "exact", id: store.editPreview(teacher).rule!.id } as const;
    store.editRule(exact, { ...fields("Partial automatic"), subcategory: "", token: store.rulePreview(exact).token });
    commit(store, input(tx(details, "partial")));
    teach(store, teacher, "Exact winner");

    const matcher = mode === "regex" ? draft("^AMAZON MKTPLACE EXAMPLE[1-4][0-9]+$") : {};
    const before = allRows(store);
    const savedRules = store.rules(undefined).rows;
    const preview = store.editPreview(seed, matcher);
    assert.deepEqual([preview.unassignedMatches, preview.automatic, preview.protected, preview.matches.length], [44, 2, 2, matchLimit]);
    assert.deepEqual(allRows(store), before, "even the full-scope preview is read-only");
    const change = { ...matcher, ...fields("One-time draft"), token: preview.token, past: "unassigned" };
    const legacy = { ...change, past: "all", saveRule: true };
    assert.throws(() => store.edit(seed, legacy), /Reopen transaction review/, "the transaction endpoint cannot run the broader legacy backfill");
    assert.throws(() => store.edit(seed, { ...change, past: ["unassigned", approved] }), /Select only eligible/);
    assert.throws(() => store.edit(seed, { ...change, kind: "refund" }), /must be money in/);
    assert.throws(() => store.edit(seed, { ...change, subcategory: "Flights" }), /belonging to the category/);
    assert.throws(() => store.edit(seed, { ...change, kind: "unassigned", category: null, subcategory: null }), /Choose a transaction kind/);
    assert.throws(() => store.edit(seed, { ...change, subcategory: "", saveRule: true }), /Choose both a category and a subcategory/);
    assert.deepEqual(allRows(store), before);
    assert.deepEqual(store.rules(undefined).rows, savedRules);

    assert.deepEqual(store.edit(seed, change), { updated: 44, savedRule: false });
    assert.deepEqual(allRows(store), before.map(previous => {
      const isSeed = previous.id === seed;
      return isSeed || previous.sourceId?.startsWith("past-") ? {
        ...previous, ...fields("One-time draft"), provenance: isSeed ? "approved" : "automatic", revision: previous.revision + 1, needsReview: 0,
      } : previous;
    }));
    assert.deepEqual(store.rules(undefined).rows, savedRules, "applying to existing matches neither enables nor reprioritizes rules");
    const future = store.previewImport(input(tx(details, "future-exact") + tx(example("456"), "future-regex")));
    assert.deepEqual(future.sample.map(row => row.classification?.merchant), ["Exact winner", "Oldest regex"]);
    assert.equal(store.editPreview(seed, matcher).unassignedMatches, 0, "the same draft no longer finds rows to backfill");
  });
}

test("Accounts rolls back approval, bulk assignment, and rule creation together if a write fails", async t => {
  const dir = await fixture(t);
  const store = openAccountsStore(dir);
  t.after(store.close);
  const details = example("123");
  commit(store, input(tx(details, "oldest") + tx(details, "newer") + tx(details, "seed")));
  const seed = row(store, "seed").id;
  const before = allRows(store);
  const preview = store.editPreview(seed);
  assert.equal(preview.unassignedMatches, 2);
  // Abort on the last match, after approval, rule creation, and at least one bulk update.
  const db = new DatabaseSync(join(dir, "accounts.sqlite"));
  try {
    db.exec(`CREATE TRIGGER reject_bulk_update BEFORE UPDATE ON transactions
      WHEN OLD.source_id = 'oldest' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;`);
  } finally { db.close(); }
  assert.throws(() => store.edit(seed, { ...fields("Changes roll back"), token: preview.token, past: "unassigned", saveRule: true }), /fixture write failure/);
  assert.deepEqual(allRows(store), before);
  assert.deepEqual(store.rules(undefined).rows, []);
});

test("Accounts bulk previews protect matches outside the sample, even across a reset with reused IDs", async t => {
  const store = await open(t);
  const rows = tx(example("456"), "outside-sample") + Array.from({ length: matchLimit }, (_, i) => tx(example("456"), `past-${i}`)).join("") +
    tx(example("123"), "seed");
  commit(store, input(rows));
  const seed = row(store, "seed").id;
  const preview = store.editPreview(seed, anchored);
  assert.equal(preview.unassignedMatches, matchLimit + 1);
  const change = { ...anchored, kind: "transfer", token: preview.token, past: "unassigned", saveRule: true };
  store.reset();
  commit(store, input(rows.replace(",-1,outside-sample", ",-2,outside-sample")));
  const fresh = store.editPreview(seed, anchored);
  assert.deepEqual(fresh.matches, preview.matches);
  assert.equal(fresh.unassignedMatches, preview.unassignedMatches);
  assert.throws(() => store.edit(seed, change), /preview has changed/);
  assert.equal(row(store, "seed").provenance, "review");
  assert.deepEqual(store.rules(undefined).rows, []);
  assert.deepEqual(store.edit(seed, { ...change, token: fresh.token }), { updated: matchLimit + 1, savedRule: true });
  assert.equal(row(store, "outside-sample").kind, "transfer", "transfers do not require a category");
  assert.equal(row(store, "outside-sample").needsReview, 0);
});

test("Accounts rejects a backfill if reset and re-import replace a previewed row under the same ID", async t => {
  const store = await open(t);
  commit(store, input(tx(example("123"), "seed") + tx(example("456"), "past")));
  const seed = row(store, "seed").id;
  const preview = store.editPreview(seed, anchored);
  assert.equal(preview.matches.length, 1);
  store.reset();
  commit(store, input(tx(example("123"), "seed") + tx(example("456"), "past", -2)));
  const past = row(store, "past");
  assert.equal(past.id, preview.matches[0].id);
  assert.throws(() => store.edit(seed, { ...anchored, ...fields("Stale"), token: preview.token, past: [past.id] }), /preview has changed/);
  assert.equal(row(store, "past").provenance, "review");
});

test("Accounts edits the chosen rule independently of its example and retains regex priority and pause state", async t => {
  const store = await open(t);
  commit(store, input(tx(example("123"), "seed") + tx(example("456"), "old")));
  const seed = row(store, "seed").id;
  teach(store, seed, "Original rule", anchored);
  teach(store, seed, "Another regex", broader);
  teach(store, seed, "Exact rule");
  const id = Number(store.rules(undefined).rows.find(rule => rule.pattern === anchored.pattern)!.id);
  const ref = { matchMode: "regex", id } as const;
  const exact = { matchMode: "exact", pattern: null };
  const narrowed = draft("^AMAZON MKTPLACE EXAMPLE[14][0-9]+$");
  const pre = store.rulePreview(ref, anchored);
  store.edit(seed, { ...fields("Individual edit"), token: store.editPreview(seed).token });
  assert.throws(() => store.editRule(ref, { ...anchored, ...fields("New rule"), token: pre.token }), /preview has changed/);
  store.pauseRule(id, { paused: true }, "regex");
  assert.equal(store.rulePreview(ref).target?.merchant, "Original rule", "rule fields still differ from its example");
  const collide = store.rulePreview(ref, exact);
  assert.throws(() => store.editRule(ref, { ...exact, ...fields("Conflicting"), token: collide.token }), /Another rule/);
  const preview = store.rulePreview(ref, narrowed);
  assert.deepEqual(store.editRule(ref, { ...narrowed, ...fields("Narrow regex"), token: preview.token,
    past: [row(store, "old").id] }), { updated: 1, savedRule: true });
  assert.equal(store.rulePreview(ref).target?.paused, 1);
  assert.equal(store.rulePreview(ref).target?.pattern, narrowed.pattern);
  assert.equal(row(store, "seed").merchant, "Individual edit", "editing a rule never re-approves its example");
  assert.equal(row(store, "old").merchant, "Narrow regex", "explicit backfill is independent of the pause for imports");
  const future = input(tx(example("456"), "future"));
  assert.equal(store.previewImport(future).sample[0].classification?.merchant, "Another regex");
  store.pauseRule(id, { paused: false }, "regex");
  assert.equal(store.previewImport(future).sample[0].classification?.merchant, "Narrow regex", "in-place regex edit retains its priority");

  // Switch a different existing exact rule to regex, then back, without touching its approved example.
  commit(store, input(tx("FIXTURE CAFE REF1", "cafe")));
  const cafe = row(store, "cafe").id;
  teach(store, cafe, "Exact cafe");
  const cafeExact = { matchMode: "exact", id: store.editPreview(cafe).rule!.id } as const;
  store.pauseRule(cafeExact.id, { paused: true });
  const cafeMatcher = draft("^FIXTURE CAFE REF[0-9]+$");
  const switchMode = (ref: Parameters<typeof store.rulePreview>[0], matcher: typeof exact | ReturnType<typeof draft>) => {
    const { token } = store.rulePreview(ref, matcher);
    store.editRule(ref, { ...matcher, ...fields("Cafe rule"), token });
  };
  switchMode(cafeExact, cafeMatcher);
  assert.equal(store.editPreview(cafe).rule, undefined);
  const cafeRegex = store.rules(undefined).rows.find(rule => rule.pattern === cafeMatcher.pattern)!;
  assert.equal(cafeRegex.paused, 1);
  assert.ok(Number(cafeRegex.id) > id);
  switchMode({ matchMode: "regex", id: Number(cafeRegex.id) }, exact);
  assert.equal(store.editPreview(cafe).rule?.paused, 1);
  assert.notEqual(store.editPreview(cafe).rule?.id, cafeExact.id);
  assert.throws(() => store.pauseRule(cafeExact.id, { paused: false }), /not found/, "an open tab cannot pause a replacement under a recycled ID");
  assert.equal(row(store, "cafe").merchant, "Exact cafe");
});

test("Accounts validates shared regex work and rule-count limits without partial writes", async t => {
  const store = await open(t);
  commit(store, input(tx("AB", "seed")));
  const seed = row(store, "seed").id;
  const heavy = draft("a*".repeat(75) + "b$");
  teach(store, seed, "Broad", heavy);
  const many = input(Array.from({ length: 89 }, (_, i) => tx("a".repeat(1_000), `heavy-${i}`)).join("") + tx("AB", "bulk-match"));
  assert.throws(() => store.previewImport(many), /work limit/);
  assert.throws(() => store.commitImport({ ...many, token: "not-a-current-preview" }), /work limit/);
  assert.equal(store.ledger({}).rows.length, 1);
  const first = store.rules(undefined).rows[0];
  const ref = { matchMode: "regex", id: Number(first.id) } as const;
  store.pauseRule(ref.id, { paused: true }, "regex");
  const oldBulkPreview = store.editPreview(seed, heavy);
  assert.equal(commit(store, many).added, 90);
  const before = allRows(store);
  assert.throws(() => store.editPreview(seed, heavy), /work limit/);
  assert.throws(() => store.edit(seed, { ...heavy, ...fields("Do not save"), token: oldBulkPreview.token, past: "unassigned", saveRule: true }), /work limit/);
  assert.deepEqual(allRows(store), before, "a matching row scanned before the budget was exhausted is not partially saved");
  assert.equal(store.rules(undefined).rows[0].paused, 1);
  assert.throws(() => store.rulePreview(ref, heavy), /work limit/);
  assert.equal(store.rulePreview(ref).token, null, "the editor can still open so the offending pattern can be changed");
  const atCapacity = /already have 100 active regex rules/;
  const hundredth = draft("^AB$");
  const extra = draft("^A[B]$");
  for (let i = 1; i < 100; i++) teach(store, seed, "Bounded example", draft(`^A[B${i}]$`));
  assert.equal(teach(store, seed, "Hundredth", hundredth).savedRule, true);
  assert.throws(() => teach(store, seed, "Not saved", extra), atCapacity);
  assert.throws(() => store.pauseRule(ref.id, { paused: false }, "regex"), atCapacity);
  teach(store, seed, "Updated existing", hundredth);
  assert.equal(store.editPreview(seed).row.merchant, "Updated existing");
  store.pauseRule(store.editPreview(seed, hundredth).rule!.id, { paused: true }, "regex");
  assert.equal(teach(store, seed, "Replacement", extra).savedRule, true);
  assert.throws(() => teach(store, seed, "Not re-enabled", hundredth), atCapacity);
  store.pauseRule(store.editPreview(seed, extra).rule!.id, { paused: true }, "regex");
  assert.deepEqual(store.pauseRule(ref.id, { paused: false }, "regex"), { paused: false });
  let active = 0;
  for (let page = store.rules(undefined); ; page = store.rules(String(page.next))) {
    active += page.rows.filter(rule => !rule.paused).length;
    if (page.next === null) break;
  }
  assert.equal(active, 100);
  assert.deepEqual(store.reset(), { deleted: 91 });
  assert.deepEqual(store.rules(undefined).rows, []);
});

test("Accounts migrates an exact-only ledger without changing records or breaking old exact SQL", async t => {
  const dir = await fixture(t);
  const path = join(dir, "accounts.sqlite");
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`CREATE TABLE accounts (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, currency TEXT NOT NULL
    ) STRICT;
    CREATE TABLE transactions (
      id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id),
      datetime TEXT NOT NULL, day TEXT NOT NULL, statement_time TEXT, details TEXT NOT NULL, payment_type TEXT NOT NULL,
      descriptor_key TEXT NOT NULL, source_id TEXT, amount_in INTEGER NOT NULL, amount_out INTEGER NOT NULL,
      kind TEXT NOT NULL, category TEXT, subcategory TEXT, merchant TEXT,
      provenance TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, UNIQUE (account_id, source_id)
    ) STRICT;
    CREATE TABLE batches (account_id INTEGER NOT NULL REFERENCES accounts(id), digest TEXT NOT NULL,
      PRIMARY KEY (account_id, digest)) STRICT;
    CREATE TABLE rules (
      id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id),
      descriptor_key TEXT NOT NULL, incoming INTEGER NOT NULL, example_id INTEGER NOT NULL REFERENCES transactions(id),
      kind TEXT NOT NULL, category TEXT, subcategory TEXT, merchant TEXT, paused INTEGER NOT NULL DEFAULT 0,
      UNIQUE (account_id, descriptor_key, incoming)
    ) STRICT;
    INSERT INTO accounts VALUES (1, 'Example current', 'example current', 'GBP');
    INSERT INTO transactions VALUES (7, 1, '2026-01-01', '2026-01-01', NULL,
      'AMAZON MKTPLACE EXAMPLE123', 'Card', 'amazon mktplace example123', 'legacy-example', 0, 100,
      'expense', 'Household', 'Other', 'Approved classification', 'approved', 3);
    INSERT INTO batches VALUES (1, 'synthetic-legacy-batch');
    INSERT INTO rules VALUES (9, 1, 'amazon mktplace example123', 0, 7, 'expense', 'Household', 'Other', 'Legacy exact', 0);
    INSERT INTO rules VALUES (10, 1, 'paused fixture', 0, 7, 'expense', 'Household', 'Other', 'Legacy paused', 1);`);
  } finally { legacy.close(); }

  let store = openAccountsStore(dir);
  try {
    const initial = row(store, "legacy-example");
    assert.deepEqual([initial.id, initial.details, initial.merchant, initial.provenance, initial.revision],
      [7, example("123"), "Approved classification", "approved", 3]);
    assert.equal(store.previewImport(input(tx("  AMAZON  mktplace example123", "normalized"))).sample[0].classification?.merchant, "Legacy exact");
    assert.equal(store.previewImport(input(tx("PAUSED fixture", "held"))).automatic, 0);
    assert.equal(store.editPreview(initial.id).rule?.id, 9);
    assert.equal(store.rules(undefined).rows.find(rule => rule.id === 10)?.paused, 1);
    teach(store, initial.id, "New regex", anchored);
  } finally { store.close(); }

  store = openAccountsStore(dir);
  try {
    assert.equal(store.previewImport(input(tx(example("456"), "new-match"))).sample[0].classification?.merchant, "New regex");
    assert.equal(store.rules(undefined).rows.length, 3);
  } finally { store.close(); }
  const rolledBack = new DatabaseSync(path);
  try {
    assert.equal(rolledBack.prepare("SELECT digest FROM batches").get()?.digest, "synthetic-legacy-batch");
    assert.equal(rolledBack.prepare("SELECT count(*) AS n FROM rules").get()?.n, 2, "no regex can look like an exact rule to an older release");
    rolledBack.exec(`INSERT INTO rules (account_id, descriptor_key, incoming, example_id, kind, merchant)
      VALUES (1, 'amazon mktplace example123', 0, 7, 'expense', 'Edited by old release')
      ON CONFLICT (account_id, descriptor_key, incoming) DO UPDATE SET merchant = excluded.merchant;
      DELETE FROM rules; DELETE FROM batches; DELETE FROM transactions; DELETE FROM accounts;`);
    assert.equal(rolledBack.prepare("SELECT count(*) AS n FROM regex_rules").get()?.n, 0, "old Reset cascades to regex rules");
    assert.ok(Number(rolledBack.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'rules'").get()?.seq) >= 10,
      "the copied exact IDs are not reused even after an old release resets the ledger");
  } finally { rolledBack.close(); }
});
