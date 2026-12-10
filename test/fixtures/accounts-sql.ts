import { DatabaseSync } from "node:sqlite";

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
