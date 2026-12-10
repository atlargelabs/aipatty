import { needsReviewSQL } from "./model.ts";

// The only columns copied to the SQL executor. Keep their order for snapshot inserts.
export const projection = {
  id: ["'tx_' || identity.generation || '_' || t.id", "TEXT PRIMARY KEY"],
  datetime: ["t.datetime", "TEXT"],
  day: ["t.day", "TEXT"],
  account: ["a.name", "TEXT"],
  currency: ["a.currency", "TEXT"],
  amount_in_minor: ["t.amount_in", "INTEGER"],
  amount_out_minor: ["t.amount_out", "INTEGER"],
  amount_net_minor: ["t.amount_in - t.amount_out", "INTEGER"],
  kind: ["t.kind", "TEXT"],
  category: ["t.category", "TEXT"],
  subcategory: ["t.subcategory", "TEXT"],
  provenance: ["t.provenance", "TEXT"],
  needs_review: [needsReviewSQL, "INTEGER"],
} as const;

export const queryFunctions = ["abs", "avg", "coalesce", "count", "glob", "ifnull", "length", "like", "lower", "max", "min",
  "nullif", "round", "substr", "sum", "total", "trim", "upper"] as const;
export const maxSqlBytes = 4096;
export const maxQueryRows = 100;
export const maxQueryColumns = 24;
export const maxQueryCells = 1200;
export const maxQueryCellBytes = 4096;
export const maxQueryBytes = 64 * 1024;
export const maxQueryInputBytes = 32 * 1024 * 1024;
export const queryDeadlineMs = 2000;
export const queryMemoryBytes = 32 * 1024 * 1024;

export const queryErrors = {
  invalid: "Use one SQLite SELECT or nonrecursive WITH … SELECT on ledger with supported columns and functions. No parameters or statements after the query.",
  size: "Accounts SQL result exceeds a row, column, cell or byte limit. Select fewer columns, narrow the filters or add an explicit LIMIT. No partial results returned.",
  value: "Accounts SQL results must be text, null, finite numbers or safe integers. Use CAST(… AS TEXT) if you need to return a large integer exactly.",
  work: "Accounts SQL exceeded its time or memory limit. Try a narrower date or account scope or a simpler query. No partial results returned.",
  unavailable: "Accounts SQL could not run in the isolated executor. Try again or use the Accounts app.",
} as const;
export type QueryFailure = keyof typeof queryErrors;
