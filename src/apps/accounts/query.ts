import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AccountsError } from "./model.ts";
import { maxQueryBytes, maxSqlBytes, queryDeadlineMs, queryErrors, queryLinuxDataKiB } from "./query-spec.js";

type QueryFailure = keyof typeof queryErrors;
const executor = fileURLToPath(new URL("./query-executor.js", import.meta.url));
// Stock Node can disable SQLite memory accounting. On supported Linux kernels RLIMIT_DATA also
// caps native heap allocations made with mmap, without counting V8's reserved address space.
const linuxLimit = process.platform === "linux" ? `ulimit -d ${queryLinuxDataKiB} && ` : "";

function run(payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // The OS CPU limit also covers a child whose server dies. Disable core files.
    // The fixed POSIX wrapper sees no SQL or database path; the payload travels only on stdin.
    // This worker doesn't need JIT code space, which can exceed the Linux data limit at startup.
    const child = execFile("/bin/sh", ["-c", `${linuxLimit}ulimit -c 0 && ulimit -t "$1" && shift && exec "$@"`, "accounts-sql",
      String(Math.ceil(queryDeadlineMs / 1000)), process.execPath, "--jitless", "--max-old-space-size=96", executor], {
      // Don't inherit credentials, loader settings or the host's timezone.
      env: { TZ: "UTC0" }, timeout: queryDeadlineMs, killSignal: "SIGKILL", maxBuffer: maxQueryBytes,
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

export function accountsQuery(path: string) {
  let running = false;
  return async (input: Record<string, unknown>) => {
    const { sql } = input;
    if (typeof sql !== "string" || !sql.isWellFormed() || sql.includes("\0") || !sql.trim() || Buffer.byteLength(sql) > maxSqlBytes) {
      throw new AccountsError(`Supply SQLite SQL text of 1–${maxSqlBytes} UTF-8 bytes, without NUL characters.`);
    }
    if (running) throw new AccountsError("Another Accounts SQL query is running. Try again in a moment.");
    running = true;
    try {
      return await run(JSON.stringify({ path, sql: sql.trim() }));
    } catch (error) {
      throw error instanceof AccountsError ? error : new AccountsError(queryErrors.unavailable);
    } finally { running = false; }
  };
}