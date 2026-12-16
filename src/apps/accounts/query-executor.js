// @ts-check
// Disposable process. Plain JS lets it run without V8's JIT (Node's TS loader requires WebAssembly).
// stdin carries SQL and the database path chosen by the Accounts app, not the model.
import { readFileSync } from "node:fs";
import { DatabaseSync, constants as c } from "node:sqlite";
import { maxQueryBytes, maxQueryCellBytes, maxQueryCells, maxQueryColumns, maxQueryRows, maxSqliteValueBytes,
  queryFunctions, queryLinuxDataKiB, queryMemoryBytes } from "./query-spec.js";

class QueryError extends Error {
  /** @param {keyof typeof import("./query-spec.js").queryErrors} reason */
  constructor(reason) { super(reason); this.reason = reason; }
}

/** @param {unknown} error */
function sqliteCode(error) {
  return typeof error === "object" && error !== null && "errcode" in error ? error.errcode : undefined;
}

function hasLinuxDataLimit() {
  if (process.platform !== "linux") return false;
  // Check the kernel's inherited soft and hard limits before relying on this fallback.
  try {
    const match = /^Max data size[ \t]+(\d+)[ \t]+(\d+)[ \t]+bytes\b/mu.exec(readFileSync("/proc/self/limits", "utf8"));
    const bytes = queryLinuxDataKiB * 1024;
    return Number(match?.[1]) === bytes && Number(match?.[2]) === bytes;
  } catch { return false; }
}

/** @param {{ sql: string, path: string }} input */
function execute({ sql, path }) {
  using db = new DatabaseSync(path, {
    readOnly: true, defensive: true, allowExtension: false, enableDoubleQuotedStringLiterals: false,
    limits: { length: maxSqliteValueBytes, attach: 0, variableNumber: 0 },
  });
  if (typeof db.setAuthorizer !== "function") throw new QueryError("unavailable");
  // SQLite's process-wide native allocator limit must not affect the ledger connection in the server.
  if (db.prepare(`PRAGMA hard_heap_limit = ${queryMemoryBytes}`).get()?.hard_heap_limit !== queryMemoryBytes) {
    throw new QueryError("unavailable");
  }
  db.exec("PRAGMA temp_store = MEMORY; PRAGMA trusted_schema = OFF; PRAGMA mmap_size = 0; PRAGMA threads = 0; PRAGMA query_only = ON;");
  const options = db.prepare("PRAGMA compile_options").all().map(row => String(row.compile_options));
  // SQLite reports the configured hard_heap_limit even if memory accounting is disabled.
  // Only the Linux launcher has an independent native heap cap for those builds.
  if (options.includes("DEFAULT_MEMSTATUS=0") && !hasLinuxDataLimit()) throw new QueryError("allocator");
  // TEMP_STORE=0 ignores temp_store even when the readback says MEMORY.
  if (!options.some(option => /^TEMP_STORE=[123]$/u.test(option)) ||
      db.prepare("PRAGMA temp_store").get()?.temp_store !== 2 ||
      db.prepare("PRAGMA trusted_schema").get()?.trusted_schema !== 0 ||
      db.prepare("PRAGMA query_only").get()?.query_only !== 1) throw new QueryError("unavailable");

  // The authorizer also reports eponymous virtual tables (including table-valued PRAGMAs) as READ on main.
  // Use SQLite's catalog to identify ordinary tables. The private review queue is app-only: its contents
  // (including decision tokens and suggestions) are not ledger query results. Keep this catalog and the
  // model's query in one WAL read snapshot. No temp schema or attached databases are allowed.
  db.exec("BEGIN");
  const tables = new Set(db.prepare("PRAGMA main.table_list").all()
    .filter(row => row.schema === "main" && row.type === "table" && row.name !== "classification_proposals").map(row => row.name));
  if (!tables.has("sqlite_schema")) throw new QueryError("unavailable");
  tables.add("sqlite_master"); // SQLite can report this alias in READ actions on sqlite_schema.
  db.setAuthorizer((action, table, column, database) => {
    if (action === c.SQLITE_SELECT || action === c.SQLITE_RECURSIVE) return c.SQLITE_OK;
    if (action === c.SQLITE_FUNCTION && column !== null && queryFunctions.has(column)) return c.SQLITE_OK;
    // A bare count(*) (or SELECT 1 FROM a table) can omit the database name in the callback.
    if (action === c.SQLITE_READ && tables.has(table) && column !== null &&
      (database === "main" || (database === null && column === ""))) return c.SQLITE_OK;
    return c.SQLITE_DENY;
  });

  try { return read(db, sql); }
  catch (error) {
    switch (sqliteCode(error)) {
      case 1: // SQLITE_ERROR: syntax, unknown column/function, invalid arithmetic, etc.
      case 8: // SQLITE_READONLY
      case 20: // SQLITE_MISMATCH
      case 25: // SQLITE_RANGE
      case 23: // SQLITE_AUTH
        throw new QueryError("invalid");
      case 18: // SQLITE_TOOBIG
        throw new QueryError("size");
      default: throw error;
    }
  }
}

/** @param {DatabaseSync} db @param {string} sql */
function read(db, sql) {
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
  const header = JSON.stringify({ columns: labels }).slice(0, -1) + ',"rows":[';
  let bytes = Buffer.byteLength(header) + 2;
  if (bytes > maxQueryBytes) throw new QueryError("size");
  const lines = [];
  const rows = /** @type {Iterable<import("node:sqlite").SQLOutputValue[]>} */ (/** @type {unknown} */ (stmt.iterate()));
  for (const row of rows) {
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
  const reason = error instanceof QueryError ? error.reason : sqliteCode(error) === 7 /* SQLITE_NOMEM */ ? "memory" : "unavailable";
  process.stdout.write(JSON.stringify({ error: reason }));
}
