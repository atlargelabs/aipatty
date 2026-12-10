// Reviewed SQLite built-ins only. No extension, shell, file I/O or virtual-table functions.
export const queryFunctions = new Set([
  // Values, text and formatting.
  "abs", "char", "coalesce", "concat", "concat_ws", "format", "glob", "hex", "if", "ifnull", "iif", "instr", "length",
  "like", "likelihood", "likely", "lower", "ltrim", "max", "min", "nullif", "octet_length", "printf", "quote", "random",
  "randomblob", "replace", "round", "rtrim", "sign", "substr", "substring", "trim", "typeof", "unhex", "unicode", "unistr",
  "unistr_quote", "unlikely", "upper", "zeroblob", "sqlite_version",
  // Dates and optional math functions (availability depends on the SQLite build).
  "current_date", "current_time", "current_timestamp", "date", "datetime", "julianday", "strftime", "time", "timediff", "unixepoch",
  "acos", "acosh", "asin", "asinh", "atan", "atan2", "atanh", "ceil", "ceiling", "cos", "cosh", "degrees", "exp", "floor",
  "ln", "log", "log10", "log2", "mod", "pi", "pow", "power", "radians", "sin", "sinh", "sqrt", "tan", "tanh", "trunc",
  // Aggregates and windows.
  "avg", "count", "cume_dist", "dense_rank", "first_value", "group_concat", "lag", "last_value", "lead", "median", "nth_value",
  "ntile", "percent_rank", "percentile", "percentile_cont", "percentile_disc", "rank", "row_number", "string_agg", "sum", "total",
  // JSON expressions/aggregates, not JSON table-valued sources.
  "->", "->>", "json", "json_array", "json_array_length", "json_error_position", "json_extract", "json_group_array",
  "json_group_object", "json_insert", "json_object", "json_patch", "json_pretty", "json_quote", "json_remove", "json_replace",
  "json_set", "json_type", "json_valid", "jsonb", "jsonb_array", "jsonb_extract", "jsonb_group_array", "jsonb_group_object",
  "jsonb_insert", "jsonb_object", "jsonb_patch", "jsonb_remove", "jsonb_replace", "jsonb_set",
]);

export const maxSqlBytes = 4096;
export const maxQueryRows = 100;
export const maxQueryColumns = 24;
export const maxQueryCells = 1200;
export const maxQueryCellBytes = 4096;
export const maxQueryBytes = 64 * 1024;
export const maxSqliteValueBytes = 1024 * 1024;
export const queryDeadlineMs = 2000;
export const queryMemoryBytes = 32 * 1024 * 1024;
export const queryLinuxDataKiB = 256 * 1024;

export const queryErrors = {
  invalid: "Use one SQLite SELECT or WITH … SELECT on Accounts tables, with supported functions, no bind parameters and no statements after the query.",
  size: "Accounts SQL exceeds a value, row, column, cell or byte limit. Select fewer columns, narrow the filters or add an explicit LIMIT. No partial results returned.",
  value: "Accounts SQL results must be text, null, finite numbers or safe integers. Use hex(…) for BLOBs or CAST(… AS TEXT) for large integers.",
  memory: "Accounts SQL exceeded its memory limit. Try a narrower date or account scope or a simpler query. No partial results returned.",
  work: "Accounts SQL exceeded its time or memory limit. Try a narrower date or account scope or a simpler query. No partial results returned.",
  allocator: "Accounts SQL is unavailable because this runtime cannot enforce its memory limit. Use the private Accounts app or see the Accounts setup in docs/INSTALL.md.",
  unavailable: "Accounts SQL could not run in the isolated executor. Try again or use the Accounts app.",
};
