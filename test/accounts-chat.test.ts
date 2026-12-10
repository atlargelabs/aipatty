import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { classificationProposals, maxProposalRows, proposalLifetimeSeconds } from "../src/apps/accounts/proposal.ts";
import { accountsQuery } from "../src/apps/accounts/query.ts";
import { maxQueryColumns, maxQueryRows, maxSqlBytes } from "../src/apps/accounts/query-spec.ts";
import { openAccountsStore, type AccountsStore } from "../src/apps/accounts/store.ts";
import { fixture } from "./helpers.ts";

function importRows(store: AccountsStore, rows: string[], account = "Example account", currency = "GBP") {
  const input = { account, currency, csv: "date,details,payment_type,amount,transaction_id\n" + rows.join("\n") };
  const preview = store.previewImport(input);
  assert.deepEqual(preview.errors, []);
  store.commitImport({ ...input, token: preview.token });
}
const exampleRows = [
  "2026-01-01T10:00:00+00:00,Original first fixture,Card fixture,-2.10,Bank fixture one",
  "2026-01-02,Original second fixture,Credit fixture,7.25,Bank fixture two",
  "2026-01-03,Original third fixture,Card fixture,-1.09,",
];
const classifications = { kind: "expense", category: "Household", subcategory: "Groceries", merchant: "Original first fixture" } as const;
function save(store: AccountsStore, id: number, fields: object, extra = {}) {
  store.edit(id, { ...fields, token: store.editPreview(id).token, ...extra });
}
async function setup(t: TestContext, now?: () => number) {
  const dir = await fixture(t);
  const store = openAccountsStore(dir);
  importRows(store, exampleRows);
  const proposals = classificationProposals(store, now);
  t.after(() => { proposals.clear(); store.close(); });
  // The first column is the SQL tool's opaque ID, not the existing editor's integer ID.
  const ids = store.querySnapshot({ currency: "GBP" }).map(row => row[0] as string).sort();
  return { dir, store, proposals, ids, ledger: () => store.ledger({}).rows.sort((a, b) => a.id - b.id) };
}

test("Accounts SQL runs real aggregates, filters and nonrecursive CTEs on a scoped projection", async t => {
  const { store, ids, ledger } = await setup(t);
  importRows(store, ["2026-01-01,Euro fixture,Card fixture,-9.00,fixture-eur"], "Example EUR", "EUR");
  importRows(store, ["2026-01-01,Other account fixture,Card fixture,-0.05,fixture-other"], "Other example");
  save(store, 1, classifications);
  const query = accountsQuery(store);
  const before = ledger();
  const scope = { currency: "GBP", from: "2026-01-01", to: "2026-01-02", account: "  example  ACCOUNT " };
  const result = JSON.parse(await query({ ...scope, sql: `WITH scoped AS (
    SELECT kind, amount_net_minor, currency FROM ledger WHERE currency = 'GBP' AND day < '2026-01-03'
  ) SELECT kind, SUM(amount_net_minor) AS net, COUNT(*) AS n FROM scoped GROUP BY kind ORDER BY net DESC;` }));
  assert.deepEqual(result, { currency: "GBP", minorDigits: 2, columns: ["kind", "net", "n"], rows: [["unassigned", 725, 1], ["expense", -210, 1]] });
  const text = await query({ ...scope, sql: "SELECT * FROM ledger ORDER BY day LIMIT 1;" });
  assert.doesNotMatch(text, /Original first|Card fixture|Bank fixture|merchant|details|payment_type|source_id|descriptor|digest/);
  assert.deepEqual(JSON.parse(text), { currency: "GBP", minorDigits: 2,
    columns: ["id", "datetime", "day", "account", "currency", "amount_in_minor", "amount_out_minor", "amount_net_minor",
      "kind", "category", "subcategory", "provenance", "needs_review"],
    rows: [[ids[0], "2026-01-01T10:00:00+00:00", "2026-01-01", "Example account", "GBP", 0, 210, -210,
      "expense", "Household", "Groceries", "approved", 0]],
  });
  assert.deepEqual(JSON.parse(await query({ currency: "GBP", sql: "SELECT COUNT(*) AS n, SUM(amount_out_minor) AS n FROM ledger" })).rows, [[4, 324]]);
  assert.deepEqual(JSON.parse(await query({ currency: "KWD", sql: "SELECT * FROM ledger" })).rows, []);
  assert.deepEqual(ledger(), before);
});

test("Accounts SQL rejects reads outside the projection and non-read operations without SQLite diagnostics", async t => {
  const { store, ledger } = await setup(t);
  const query = accountsQuery(store);
  const before = ledger();
  for (const sql of [
    "SELECT merchant FROM ledger", "SELECT details FROM ledger", "SELECT rowid FROM ledger", "SELECT * FROM accounts",
    "SELECT name FROM sqlite_schema", "SELECT count(*) FROM pragma_table_info('ledger')", "SELECT * FROM json_each('[1]')",
    "SELECT sqlite_version()", "SELECT load_extension('fixture')", "PRAGMA query_only", "ATTACH DATABASE ':memory:' AS example",
    "EXPLAIN SELECT * FROM ledger", "WITH r(x) AS (VALUES (1) UNION ALL SELECT x + 1 FROM r WHERE x < 2) SELECT * FROM r",
    "WITH ids AS (SELECT id FROM ledger) DELETE FROM ledger WHERE id IN ids RETURNING id",
    "SELECT id FROM ledger; SELECT 2", "SELECT id FROM ledger; /* trailing comment is unsupported */", "SELECT ? FROM ledger",
  ]) await assert.rejects(query({ currency: "GBP", sql }), { message: /^Use one SQLite SELECT/ }, sql);
  await assert.rejects(query({ currency: "GBP", sql: "SELECT 1\0; SELECT 2" }), /without NUL/);
  await assert.rejects(query({ sql: "SELECT * FROM ledger" }), /supported currency/);
  const valid = query({ currency: "GBP", sql: "SELECT 'fixture; text' AS sample /* before semicolon */;" });
  await assert.rejects(query({ currency: "GBP", sql: "SELECT 2" }), /Another Accounts SQL query/);
  assert.deepEqual(JSON.parse(await valid).rows, [["fixture; text"]]);
  assert.deepEqual(ledger(), before);
});

test("Accounts SQL rejects oversized input, rows, cells and encoded results instead of returning a prefix", async t => {
  const { store } = await setup(t);
  const account = "例".repeat(80);
  importRows(store, Array.from({ length: maxQueryRows + 1 }, (_, i) => `2026-01-01,Example item,Card fixture,-0.01,bound-${i}`), account);
  const query = accountsQuery(store);
  const run = (sql: string) => query({ currency: "GBP", account, sql });
  await assert.rejects(run(`SELECT '${"例".repeat(maxSqlBytes / 2)}'`), /UTF-8 bytes/);
  for (const sql of ["SELECT id FROM ledger", `SELECT ${Array(maxQueryColumns + 1).fill("day").join(",")} FROM ledger LIMIT 1`,
    `SELECT * FROM ledger LIMIT ${maxQueryRows}`, `SELECT ${Array(6).fill("account").join(",")} FROM ledger LIMIT ${maxQueryRows}`,
    `SELECT ${Array(18).fill("account").join(" || ")} FROM ledger LIMIT 1`,
  ]) await assert.rejects(run(sql), /No partial results returned/, sql);
  assert.equal(JSON.parse(await run(`SELECT id FROM ledger ORDER BY id LIMIT ${maxQueryRows}`)).rows.length, maxQueryRows);
});

test("Classification proposals validate typed patches, preserve omitted fields and only change approved rows", async t => {
  const { dir, ids, store, proposals, ledger } = await setup(t);
  save(store, 1, classifications, { saveRule: true });
  using db = new DatabaseSync(join(dir, "accounts.sqlite"), { readOnly: true });
  const original = () => db.prepare(`SELECT id, account_id, datetime, day, statement_time, details, payment_type, source_id,
    amount_in, amount_out, descriptor_key FROM transactions ORDER BY id`).all();
  const history = () => ["accounts", "batches", "rules", "regex_rules"].map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const untouched = [original(), history(), ledger()[2]];
  const invalid = [
    { changes: [{ id: ids[0] }] }, { changes: [{ id: ids[0], kind: null, merchant: "Fixture" }] },
    { changes: [{ id: ids[0], kind: "transfer" }] }, { changes: [{ id: ids[0], category: null }] },
    { changes: [{ id: ids[0], category: "Personal" }] }, { changes: [{ id: ids[1], kind: "expense" }] },
    { changes: [{ id: ids[0], merchant: " " }] }, { changes: [{ id: ids[0], merchant: null, amountIn: 7 }] },
    { changes: [{ id: ids[0], merchant: null }], confirmed: true },
    { changes: [{ id: ids[0], merchant: null }, { id: ids[0], category: null }] },
    { changes: Array.from({ length: maxProposalRows + 1 }, () => ({ id: ids[0], merchant: null })) },
  ];
  const before = ledger();
  for (const input of invalid) assert.throws(() => proposals.stage(input));
  assert.deepEqual(proposals.review(), { proposal: null });
  assert.deepEqual(ledger(), before);
  const input = { changes: [{ id: ids[0], merchant: null }, { id: ids[1], kind: "income", category: "Income", subcategory: "Other" }] };
  assert.deepEqual(proposals.stage(input), { status: "pending_private_approval", expiresInSeconds: 600, review: "/apps/accounts/", tab: "Proposals" });
  assert.throws(() => proposals.stage(input), /already pending/);
  const view = proposals.review().proposal!;
  assert.equal(view.rows[0].details, "Original first fixture");
  assert.deepEqual(view.rows[0].before, { ...classifications, provenance: "approved" });
  assert.deepEqual(view.rows[0].after, { ...classifications, merchant: null, provenance: "approved" });
  assert.deepEqual(ledger(), before);
  assert.throws(() => proposals.decide({ token: view.token, action: "approve", changes: input.changes }), /Choose Approve or Reject/);
  assert.deepEqual(proposals.decide({ token: view.token, action: "approve" }), { status: "approved" });
  assert.throws(() => proposals.decide({ token: view.token, action: "approve" }), /no longer pending/);
  const [first, second, third] = ledger();
  assert.deepEqual([first.kind, first.category, first.subcategory, first.merchant], ["expense", "Household", "Groceries", null]);
  assert.deepEqual([second.kind, second.category, second.subcategory, second.merchant], ["income", "Income", "Other", null]);
  assert.deepEqual([first, second].map((row, i) => [row.provenance, row.revision - before[i].revision]), [["approved", 1], ["approved", 1]]);
  assert.deepEqual([original(), history(), third], untouched);
  proposals.stage({ changes: [{ id: ids[0], kind: "transfer", category: null, subcategory: null }] });
  const next = proposals.review().proposal!;
  assert.deepEqual(next.rows[0].after, { kind: "transfer", category: null, subcategory: null, merchant: null, provenance: "approved" });
  assert.deepEqual(proposals.decide({ token: next.token, action: "reject" }), { status: "rejected" });
  assert.deepEqual(ledger(), [first, second, third]);
});

test("Classification approval rolls back the entire batch on a revision conflict or SQLite failure", async t => {
  const { dir, ids, store, proposals, ledger } = await setup(t);
  const input = { changes: ids.slice(0, 2).map(id => ({ id, merchant: "Batch example" })) };
  const stage = () => { proposals.stage(input); return proposals.review().proposal!.token; };
  const stale = stage();
  save(store, 2, { kind: "income", merchant: "Manual example" });
  const before = ledger();
  assert.throws(() => proposals.decide({ token: stale, action: "approve" }), /stale.*No changes/);
  assert.deepEqual(ledger(), before);
  assert.throws(() => proposals.decide({ token: stale, action: "approve" }), /no longer pending/);
  using db = new DatabaseSync(join(dir, "accounts.sqlite"));
  db.exec(`CREATE TRIGGER synthetic_failure BEFORE UPDATE ON transactions WHEN OLD.id = 2
    BEGIN SELECT RAISE(ABORT, 'fixture-only diagnostic'); END;`);
  const failed = stage();
  assert.throws(() => proposals.decide({ token: failed, action: "approve" }), { message: /^Could not save the proposal/ });
  assert.deepEqual(ledger(), before);
  assert.deepEqual(proposals.review(), { proposal: null });
});

test("Classification proposals expire and cannot retarget reused IDs after reset or replay", async t => {
  let time = 0;
  const { dir, ids, store, proposals, ledger } = await setup(t, () => time);
  const patch = (id: string) => ({ changes: [{ id, kind: "transfer" }] });
  const stage = (id: string) => { proposals.stage(patch(id)); return proposals.review().proposal!.token; };
  const first = stage(ids[0]);
  time += proposalLifetimeSeconds * 1000;
  assert.throws(() => proposals.decide({ token: first, action: "approve" }), /no longer pending/);
  const second = stage(ids[0]);
  store.reset();
  importRows(store, exampleRows);
  assert.equal(ledger()[0].id, 1);
  assert.throws(() => proposals.decide({ token: second, action: "approve" }), /stale/);
  assert.throws(() => stage(ids[0]), /not in the current ledger/);
  const fresh = store.querySnapshot({ currency: "GBP" })[0][0] as string;
  stage(fresh);
  assert.throws(() => proposals.decide({ token: first, action: "reject" }), /no longer pending/);
  assert.ok(proposals.review().proposal);
  // Open a new app session on the same fixture: IDs persist, proposals are only in process memory.
  const reopened = openAccountsStore(dir);
  try {
    assert.equal(reopened.querySnapshot({ currency: "GBP" })[0][0], fresh);
    assert.deepEqual(classificationProposals(reopened).review(), { proposal: null });
  } finally { reopened.close(); }
  assert.ok(ledger().every(row => row.revision === 0 && row.kind === "unassigned"));
});
