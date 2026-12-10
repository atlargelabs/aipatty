import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AccountsError, currencies, currency } from "./model.ts";
import { maxQueryBytes, maxQueryInputBytes, maxSqlBytes, queryDeadlineMs, queryErrors, type QueryFailure } from "./query-spec.ts";
import type { AccountsStore } from "./store.ts";

const executor = fileURLToPath(new URL("./query-executor.ts", import.meta.url));

function run(payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // The OS CPU limit also covers a child whose server dies. Disable core files; a snapshot is memory-only.
    // This fixed POSIX script sees no SQL or scope arguments; the payload travels only on stdin.
    const child = execFile("/bin/sh", ["-c", 'ulimit -c 0 && ulimit -t "$1" && shift && exec "$@"', "accounts-sql",
      String(Math.ceil(queryDeadlineMs / 1000)), process.execPath, "--max-old-space-size=96", executor], {
      env: {}, timeout: queryDeadlineMs, killSignal: "SIGKILL", maxBuffer: maxQueryBytes,
    }, (error, stdout) => {
      // Never surface child diagnostics, including stderr or process paths.
      if (error) {
        reject(new AccountsError(error.killed || error.signal || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          ? queryErrors.work : queryErrors.unavailable));
      } else {
        try {
          const result = JSON.parse(stdout);
          if (Object.hasOwn(queryErrors, result.error)) reject(new AccountsError(queryErrors[result.error as QueryFailure]));
          else if (Array.isArray(result.rows)) resolve(stdout);
          else reject(new AccountsError(queryErrors.unavailable));
        } catch { reject(new AccountsError(queryErrors.unavailable)); }
      }
    });
    child.stdin!.on("error", () => {}); // A killed or failed child may close stdin mid-write.
    child.stdin!.end(payload);
  });
}

export function accountsQuery(store: AccountsStore) {
  let running = false;
  return async (input: Record<string, unknown>) => {
    const { sql } = input;
    if (typeof sql !== "string" || !sql.isWellFormed() || sql.includes("\0") || !sql.trim() || Buffer.byteLength(sql) > maxSqlBytes) {
      throw new AccountsError(`Supply SQLite SQL text of 1–${maxSqlBytes} UTF-8 bytes, without NUL characters.`);
    }
    if (running) throw new AccountsError("Another Accounts SQL query is running. Try again in a moment.");
    running = true;
    try {
      const code = currency(input.currency);
      const snapshot = store.querySnapshot(input);
      const payload = JSON.stringify({ sql: sql.trim(), currency: code, minorDigits: currencies[code], snapshot });
      if (Buffer.byteLength(payload) > maxQueryInputBytes) {
        throw new AccountsError("The Accounts SQL snapshot is too large. Choose a narrower date or account scope.");
      }
      return await run(payload);
    } catch (error) {
      throw error instanceof AccountsError ? error : new AccountsError(queryErrors.unavailable);
    } finally { running = false; }
  };
}