// Entry point for a disposable process. stdin contains a scoped, sanitized snapshot, never a file path.
import { readFileSync } from "node:fs";
import { DatabaseSync, constants as c, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { maxQueryBytes, maxQueryCellBytes, maxQueryCells, maxQueryColumns, maxQueryRows, projection,
  queryFunctions, queryMemoryBytes, type QueryFailure } from "./query-spec.ts";

class QueryError extends Error {
  readonly reason: QueryFailure;
  constructor(reason: QueryFailure) { super(reason); this.reason = reason; }
}

function sqliteCode(error: unknown) {
  return typeof error === "object" && error !== null && "errcode" in error ? error.errcode : undefined;
}

function execute({ sql, currency, minorDigits, snapshot }: {
  sql: string; currency: string; minorDigits: number; snapshot: SQLInputValue[][];
}) {
  using db = new DatabaseSync(":memory:", { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  if (typeof db.setAuthorizer !== "function") throw new QueryError("unavailable");
  // SQLite's process-wide native allocator limit must not affect the ledger connection in the server.
  if (db.prepare(`PRAGMA hard_heap_limit = ${queryMemoryBytes}`).get()?.hard_heap_limit !== queryMemoryBytes) {
    throw new QueryError("unavailable");
  }
  db.exec("PRAGMA temp_store = MEMORY; PRAGMA trusted_schema = OFF;");
  if (db.prepare("PRAGMA temp_store").get()?.temp_store !== 2) throw new QueryError("unavailable");
  const columns = Object.entries(projection);
  db.exec(`CREATE TABLE ledger (${columns.map(([name, [, type]]) => `${name} ${type}`).join(", ")}) STRICT, WITHOUT ROWID;
    BEGIN;`);
  const insert = db.prepare(`INSERT INTO ledger VALUES (${columns.map(() => "?").join(", ")})`);
  for (const row of snapshot) insert.run(...row);
  db.exec("COMMIT; PRAGMA query_only = ON;");
  if (db.prepare("PRAGMA query_only").get()?.query_only !== 1) throw new QueryError("unavailable");

  const functions = new Set<string>(queryFunctions);
  db.setAuthorizer((action, table, column, database) => {
    if (action === c.SQLITE_SELECT) return c.SQLITE_OK;
    if (action === c.SQLITE_FUNCTION && column !== null && functions.has(column)) return c.SQLITE_OK;
    if (action === c.SQLITE_READ && table === "ledger" &&
      ((database === "main" && column !== null && Object.hasOwn(projection, column)) ||
        ((database === null || database === "main") && column === ""))) return c.SQLITE_OK; // count(*) can read no column.
    return c.SQLITE_DENY;
  });

  try { return read(db, sql, currency, minorDigits); }
  catch (error) {
    switch (sqliteCode(error)) {
      case 1: // SQLITE_ERROR: syntax, unknown column/function, invalid arithmetic, etc.
      case 20: // SQLITE_MISMATCH
      case 23: // SQLITE_AUTH
        throw new QueryError("invalid");
      case 18: // SQLITE_TOOBIG
        throw new QueryError("size");
      default: throw error;
    }
  }
}

function read(db: DatabaseSync, sql: string, currency: string, minorDigits: number) {
  // The caller's SQL is never passed to exec(). Reject EXPLAIN and check SQLite's own parsed boundary for stacked SQL.
  if (!/^(?:SELECT|WITH)\b/iu.test(sql)) throw new QueryError("invalid");
  const stmt = db.prepare(sql);
  if (sql !== stmt.sourceSQL || stmt.expandedSQL !== stmt.sourceSQL) throw new QueryError("invalid");
  const labels = stmt.columns().map(col => col.name);
  if (!labels.length || labels.length > maxQueryColumns || labels.some(label => Buffer.byteLength(label) > maxQueryCellBytes)) {
    throw new QueryError("size");
  }
  stmt.setReturnArrays(true);
  stmt.setReadBigInts(true);
  // Encode only bounded rows, then send the complete JSON on success. Never stream partial SQL results.
  const header = JSON.stringify({ currency, minorDigits, columns: labels }).slice(0, -1) + ',"rows":[';
  let bytes = Buffer.byteLength(header) + 2;
  if (bytes > maxQueryBytes) throw new QueryError("size");
  const lines: string[] = [];
  for (const row of stmt.iterate() as unknown as Iterable<SQLOutputValue[]>) {
    if (lines.length >= maxQueryRows || (lines.length + 1) * labels.length > maxQueryCells) throw new QueryError("size");
    const line = JSON.stringify(row.map(value => {
      if (typeof value === "string") {
        if (Buffer.byteLength(value) > maxQueryCellBytes) throw new QueryError("size");
        return value;
      }
      if (value === null) return null;
      if (typeof value === "bigint" && Number.isSafeInteger(Number(value))) return Number(value);
      if (typeof value === "number" && Number.isFinite(value)) return value;
      throw new QueryError("value");
    }));
    bytes += Buffer.byteLength(line) + Number(lines.length > 0);
    if (bytes > maxQueryBytes) throw new QueryError("size");
    lines.push(line);
  }
  return header + lines.join(",") + "]}";
}

try {
  process.stdout.write(execute(JSON.parse(readFileSync(0, "utf8"))));
} catch (error) {
  // Do not propagate SQLite messages, SQL text, values, or paths.
  const reason = error instanceof QueryError ? error.reason : sqliteCode(error) === 7 /* SQLITE_NOMEM */ ? "work" : "unavailable";
  process.stdout.write(JSON.stringify({ error: reason }));
}
