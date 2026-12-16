import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { accountsProposals } from "../../src/apps/accounts/proposal.ts";
import { openAccountsStore, type AccountsStore } from "../../src/apps/accounts/store.ts";
import { fixture } from "../helpers.ts";

export const sqliteMemoryAccounting = (() => {
  using db = new DatabaseSync(":memory:");
  return !db.prepare("PRAGMA compile_options").all().some(row => row.compile_options === "DEFAULT_MEMSTATUS=0");
})();
export const accountsSqlAvailable = sqliteMemoryAccounting || process.platform === "linux";

/** For synthetic approval tests, independently of whether this runtime supports chat SQL. */
export function fixtureProposalId(path: string, id: number) {
  using db = new DatabaseSync(path, { readOnly: true });
  const { generation } = db.prepare("SELECT generation FROM ledger_identity WHERE singleton = 1").get()!;
  return `tx_${generation}_${id}`;
}

const exampleRows = [
  "2026-01-01T10:00:00+00:00,Original first fixture,Card fixture,-2.10,Bank fixture one",
  "2026-01-02,Original second fixture,Credit fixture,7.25,Bank fixture two",
  "2026-01-03,Original third fixture,Card fixture,-1.09,",
];

export function importLedgerRows(store: AccountsStore, rows = exampleRows, account = "Example account", currency = "GBP") {
  const input = { account, currency, csv: "date,details,payment_type,amount,transaction_id\n" + rows.join("\n") };
  const preview = store.previewImport(input);
  assert.deepEqual(preview.errors, []);
  assert.equal(store.commitImport({ ...input, token: preview.token }).added, rows.length);
}

export function editLedgerRow(store: AccountsStore, id: number, input: Record<string, unknown>) {
  store.edit(id, { ...input, token: store.editPreview(id, input).token });
}

export async function setupExampleLedger(t: TestContext) {
  const dir = await fixture(t);
  const store = openAccountsStore(dir);
  const proposals = accountsProposals(store);
  t.after(() => { proposals.clear(); store.close(); });
  importLedgerRows(store);
  const ledger = () => store.ledger({}).rows.sort((a, b) => a.id - b.id).map(row => ({ ...row }));
  const ids = ledger().map(row => fixtureProposalId(store.path, row.id));
  return { dir, store, proposals, ids, ledger };
}
