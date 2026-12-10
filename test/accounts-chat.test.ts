import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { accountsProposals, maxProposalRows, proposalIdSelect, proposalLifetimeSeconds } from "../src/apps/accounts/proposal.ts";
import { accountsQuery } from "../src/apps/accounts/query.ts";
import { maxQueryColumns, maxQueryRows, maxSqlBytes, maxSqliteValueBytes, queryErrors,
  queryLinuxDataKiB, queryMemoryBytes } from "../src/apps/accounts/query-spec.js";
import { openAccountsStore, type AccountsStore } from "../src/apps/accounts/store.ts";
import { accountsSqlAvailable, fixtureProposalId, sqliteMemoryAccounting } from "./fixtures/accounts-sql.ts";
import { fixture } from "./helpers.ts";

const sqlTests = { skip: accountsSqlAvailable ? false : "This build has no enforceable chat SQL allocator limit" };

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
  const input = { ...fields, ...extra };
  store.edit(id, { ...input, token: store.editPreview(id, input).token });
}
async function setup(t: TestContext, now?: () => number) {
  const dir = await fixture(t);
  const store = openAccountsStore(dir);
  importRows(store, exampleRows);
  const proposals = accountsProposals(store, now);
  t.after(() => { proposals.clear(); store.close(); });
  const query = accountsQuery(store.path);
  const run = async (sql: string) => JSON.parse(await query({ sql }));
  const ids = [1, 2, 3].map(id => fixtureProposalId(store.path, id));
  return { dir, store, proposals, query, run, ids, ledger: () => store.ledger({}).rows.sort((a, b) => a.id - b.id) };
}

test("Accounts SQL fails closed when no allocator limit is enforceable", { skip: accountsSqlAvailable }, async t => {
  const { query } = await setup(t);
  await assert.rejects(query({ sql: "SELECT 1" }), { message: queryErrors.allocator });
});

test("Accounts SQL reads the private fields, rules and schema from the actual ledger", sqlTests, async t => {
  const { store, run, ids, ledger } = await setup(t);
  save(store, 1, { ...classifications, merchant: "Example saved merchant" }, { saveRule: true });
  save(store, 3, classifications, { saveRule: true, matchMode: "regex", pattern: "^Original third fixture$" });
  const before = ledger();
  assert.deepEqual(await run(`SELECT t.details, t.payment_type, t.merchant, t.source_id, t.descriptor_key, t.revision, a.name, a.currency
    FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id = 1`), {
    columns: ["details", "payment_type", "merchant", "source_id", "descriptor_key", "revision", "name", "currency"],
    rows: [["Original first fixture", "Card fixture", "Example saved merchant", "Bank fixture one", "original first fixture", 1, "Example account", "GBP"]],
  });
  assert.deepEqual((await run(`SELECT r.descriptor_key, r.merchant, t.details, a.currency
    FROM rules r JOIN transactions t ON r.example_id = t.id JOIN accounts a ON r.account_id = a.id`)).rows,
    [["original first fixture", "Example saved merchant", "Original first fixture", "GBP"]]);
  assert.deepEqual((await run("SELECT pattern, paused FROM regex_rules")).rows, [["^Original third fixture$", 0]]);
  assert.deepEqual((await run("SELECT length(digest) FROM batches")).rows, [[64]]);
  assert.deepEqual((await run("SELECT name FROM main.sqlite_schema WHERE type = 'table' ORDER BY name")).rows.flat(),
    ["accounts", "batches", "ledger_identity", "regex_rules", "rules", "sqlite_sequence", "transactions"]);
  assert.match((await run("SELECT sql FROM sqlite_schema WHERE name = 'transactions'")).rows[0][0], /source_id TEXT/);
  const columns = await run("SELECT * FROM transactions LIMIT 0");
  assert.ok(columns.columns.includes("statement_time") && columns.columns.includes("revision"));
  assert.deepEqual(columns.rows, []);
  assert.deepEqual((await run(`${proposalIdSelect} ORDER BY t.id LIMIT 10`)).rows.flat(), ids);
  assert.deepEqual(ledger(), before);
});

test("Accounts SQL supports joins, aggregates, CTEs, windows, subqueries, set operations and built-ins", sqlTests, async t => {
  const { store, run } = await setup(t);
  importRows(store, ["2026-01-01,Euro fixture,Card fixture,-9.00,fixture-eur"], "Example EUR", "EUR");
  importRows(store, ["2026-01-01,Other account fixture,Card fixture,-0.05,fixture-other"], "Other example");
  const result = await run(`WITH flows AS (
    SELECT a.currency, t.amount_in - t.amount_out AS net FROM transactions t JOIN accounts a ON a.id = t.account_id
  ) SELECT currency, SUM(net) AS value, COUNT(net) AS value FROM flows GROUP BY currency ORDER BY currency;`);
  assert.deepEqual(result, { columns: ["currency", "value", "value"], rows: [["EUR", -900, 1], ["GBP", 401, 4]] });
  assert.deepEqual((await run(`SELECT strftime('%Y-%m', day) AS month, lower(substr(details, 1, 8)) AS prefix,
    json_extract(json_object('type', payment_type), '$.type'), row_number() OVER (ORDER BY id) AS n
    FROM transactions WHERE account_id IN (SELECT id FROM accounts WHERE name = 'Example account') ORDER BY id LIMIT 2`)).rows,
    [["2026-01", "original", "Card fixture", 1], ["2026-01", "original", "Credit fixture", 2]]);
  assert.deepEqual((await run("SELECT name FROM accounts WHERE currency = 'EUR' UNION SELECT 'Other example' ORDER BY name")).rows,
    [["Example EUR"], ["Other example"]]);
  assert.deepEqual((await run("SELECT count(*) FROM transactions")).rows, [[5]]);
  assert.deepEqual((await run(`WITH RECURSIVE series(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM series WHERE n < 5)
    SELECT sum(n) FROM series`)).rows, [[15]]);
});

test("Accounts SQL sees committed WAL changes, not an uncommitted writer or an immutable copy", sqlTests, async t => {
  const { dir, run } = await setup(t);
  const path = join(dir, "accounts.sqlite");
  assert.ok((await stat(path + "-wal")).size > 0);
  using writer = new DatabaseSync(path);
  writer.exec("BEGIN IMMEDIATE; UPDATE transactions SET merchant = 'Fixture pending' WHERE id = 1;");
  assert.deepEqual((await run("SELECT merchant FROM transactions WHERE id = 1")).rows, [[null]]);
  writer.exec("COMMIT");
  assert.deepEqual((await run("SELECT merchant FROM transactions WHERE id = 1")).rows, [["Fixture pending"]]);
});

test("Accounts SQL rejects writes, external sources and multiple statements without SQLite diagnostics", sqlTests, async t => {
  const { dir, query, ledger } = await setup(t);
  const other = join(dir, "external-fixture.sqlite");
  const output = join(dir, "no-output.sqlite");
  using external = new DatabaseSync(other);
  external.exec("CREATE TABLE external_data (text); INSERT INTO external_data VALUES ('Synthetic external data');");
  using schema = new DatabaseSync(join(dir, "accounts.sqlite"));
  schema.exec("CREATE VIRTUAL TABLE fixture_search USING fts5(body); CREATE VIEW fixture_view AS SELECT id FROM transactions;");
  const before = ledger();
  for (const sql of [
    "UPDATE transactions SET merchant = NULL", "CREATE TEMP TABLE scratch (id)", "INSERT INTO accounts VALUES (42, 'Q', 'q', 'GBP')",
    "WITH ids AS (SELECT id FROM transactions) DELETE FROM transactions WHERE id IN ids RETURNING id",
    `ATTACH DATABASE '${other}' AS external`, "DETACH DATABASE main", `VACUUM INTO '${output}'`,
    "SELECT * FROM temp.sqlite_schema", "SELECT * FROM external.external_data", "SELECT * FROM fixture_view",
    "SELECT count(*) FROM fixture_search", "SELECT * FROM fixture_search_data", "SELECT * FROM dbstat", "SELECT count(*) FROM dbstat",
    "PRAGMA query_only = OFF", "SELECT * FROM pragma_table_info('transactions')", "SELECT count(*) FROM pragma_database_list()",
    "SELECT * FROM json_each('[1]')", "SELECT count(*) FROM json_each('[1]')",
    `SELECT readfile('${other}')`, `SELECT writefile('${output}', 'fixture')`, "SELECT load_extension('fixture')",
    "EXPLAIN SELECT * FROM transactions", "SELECT id FROM transactions; SELECT 2", "SELECT 1; UPDATE transactions SET revision = 9",
    "SELECT id FROM transactions; /* trailing comment is unsupported */", "SELECT ? FROM transactions",
  ]) await assert.rejects(query({ sql }), { message: queryErrors.invalid }, sql);
  await assert.rejects(query({ sql: "SELECT 1\0; SELECT 2" }), /without NUL/);
  await assert.rejects(query({}), /Supply SQLite SQL text/);
  const valid = query({ sql: "SELECT 'fixture; text' AS sample /* before semicolon */;" });
  await assert.rejects(query({ sql: "SELECT 2" }), /Another Accounts SQL query/);
  assert.deepEqual(JSON.parse(await valid).rows, [["fixture; text"]]);
  assert.deepEqual(ledger(), before);
  assert.deepEqual(external.prepare("SELECT text FROM external_data").get()?.text, "Synthetic external data");
  await assert.rejects(stat(output), { code: "ENOENT" });
  const missing = join(dir, "missing.sqlite");
  await assert.rejects(accountsQuery(missing)({ sql: "SELECT 1" }), { message: queryErrors.unavailable });
  await assert.rejects(stat(missing), { code: "ENOENT" });
});

test("Accounts SQL has typed, bounded results and no partial replies on output or work limits", { ...sqlTests, timeout: 15_000 }, async t => {
  const { dir, store, query, run } = await setup(t);
  const account = "例".repeat(80);
  importRows(store, Array.from({ length: maxQueryRows + 1 }, (_, i) => `2026-01-01,Example item,Card fixture,-0.01,bound-${i}`), account);
  using db = new DatabaseSync(join(dir, "accounts.sqlite"));
  db.exec("CREATE TABLE fixture_blob (value BLOB) STRICT; INSERT INTO fixture_blob VALUES (x'00FF42');");
  await assert.rejects(query({ sql: `SELECT '${"例".repeat(maxSqlBytes / 2)}'` }), /UTF-8 bytes/);
  for (const sql of ["SELECT id FROM transactions", `SELECT ${Array(maxQueryColumns + 1).fill("day").join(",")} FROM transactions LIMIT 1`,
    `SELECT * FROM transactions LIMIT ${maxQueryRows}`,
    `SELECT ${Array(6).fill("a.name").join(",")} FROM transactions t JOIN accounts a ON a.id = t.account_id LIMIT ${maxQueryRows}`,
    `SELECT ${Array(18).fill("name").join(" || ")} FROM accounts ORDER BY length(name) DESC LIMIT 1`,
    `SELECT 'first row' UNION ALL SELECT hex(zeroblob(${maxSqliteValueBytes + 1}))`,
  ]) await assert.rejects(query({ sql }), { message: queryErrors.size }, sql);
  for (const sql of ["SELECT 'first row' UNION ALL SELECT value FROM fixture_blob", "SELECT 9007199254740993", "SELECT 1e999"]) {
    await assert.rejects(query({ sql }), { message: queryErrors.value }, sql);
  }
  assert.deepEqual((await run(`SELECT hex(value), CAST(9007199254740993 AS TEXT), NULL, 1.5, 7 FROM fixture_blob`)).rows,
    [["00FF42", "9007199254740993", null, 1.5, 7]]);
  // Store real bytes (not lazy zero BLOBs) in memory above the applicable SQLite or Linux allocator ceiling.
  const heapLimit = sqliteMemoryAccounting ? queryMemoryBytes : queryLinuxDataKiB * 1024;
  const cellBytes = 128 * 1024;
  await assert.rejects(query({ sql: `WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < ${2 * heapLimit / cellBytes}),
    buffers AS MATERIALIZED (SELECT n, hex(zeroblob(${cellBytes / 2})) AS text FROM seq)
    SELECT 'first row' UNION ALL SELECT sum(length(text)) FROM buffers` }), { message: queryErrors.memory });
  await assert.rejects(query({ sql: `WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq)
    SELECT 'first row' UNION ALL SELECT sum(n) FROM seq` }), { message: queryErrors.work });
  assert.equal((await run(`SELECT id FROM transactions ORDER BY id LIMIT ${maxQueryRows}`)).rows.length, maxQueryRows);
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
  assert.ok("rows" in view);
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
  assert.ok("rows" in next);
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
  const fresh = fixtureProposalId(store.path, 1);
  stage(fresh);
  assert.throws(() => proposals.decide({ token: first, action: "reject" }), /no longer pending/);
  assert.ok(proposals.review().proposal);
  // Open a new app session on the same fixture: IDs persist, proposals are only in process memory.
  const reopened = openAccountsStore(dir);
  try {
    assert.equal(fixtureProposalId(reopened.path, 1), fresh);
    assert.deepEqual(accountsProposals(reopened).review(), { proposal: null });
  } finally { reopened.close(); }
  assert.ok(ledger().every(row => row.revision === 0 && row.kind === "unassigned"));
});
