import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchProblems, fetchProxy, fetchUrl, isExecutable, MAX_FETCH_URL, MAX_MARKDOWN, MAX_REDIRECTS, WORKER_TIMEOUT_MS,
  type FetchProblem, type FetchedPage,
} from "./web-fetch-contract.ts";

const worker = fileURLToPath(new URL("./web-fetch-worker.ts", import.meta.url));
// JSON can escape a single input byte as six ASCII bytes. Apply a transport cap before parsing.
const stdoutLimit = 6 * (MAX_MARKDOWN + (MAX_REDIRECTS + 1) * MAX_FETCH_URL) + 1024;
const cleanupMs = 1_500;

export class WebFetchError extends Error {
  readonly code: FetchProblem | "unconfigured" | "url" | "cancelled";

  constructor(message: string, code: WebFetchError["code"] = "worker") {
    super(message);
    this.code = code;
  }
}

function unconfigured(action: string): WebFetchError {
  return new WebFetchError(`Web fetch is not configured. ${action} See 'Native web tools in chat' in docs/INSTALL.md. `
    + "For public information, use web_search if configured, or ask the user to paste the relevant page text.", "unconfigured");
}

function runWorker(runner: string, args: string[], url: string, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    // No shell, checkout cwd, credentials, ambient proxies, NODE_OPTIONS, or Puppeteer overrides.
    const proc = spawn(runner, args, {
      cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"], detached: true,
    });
    let size = 0, stopTimer: NodeJS.Timeout | undefined;
    const chunks: Buffer[] = [];
    const failure = new WebFetchError(fetchProblems.worker);
    const stop = () => {
      if (stopTimer) return;
      // EOF cancels the worker (including Chrome's separate process group). The isolation runner must also
      // destroy the whole isolated unit on disconnect or kill, even when the worker itself can't clean up.
      proc.stdin.destroy();
      stopTimer = setTimeout(() => {
        try { if (proc.pid) process.kill(-proc.pid, "SIGKILL"); } catch { /* Already exited. */ }
        proc.stdout.destroy();
        reject(failure);
      }, cleanupMs);
    };
    signal.addEventListener("abort", stop, { once: true });
    proc.stdin.on("error", stop);
    proc.stdout.on("error", stop);
    proc.stdout.on("data", (chunk: Buffer) => {
      if (stopTimer) return;
      size += chunk.length;
      if (size > stdoutLimit) stop();
      else chunks.push(chunk);
    });
    proc.on("error", stop);
    proc.once("close", code => {
      clearTimeout(stopTimer);
      signal.removeEventListener("abort", stop);
      if (code === 0 && !stopTimer) resolve(Buffer.concat(chunks, size));
      else reject(failure);
    });
    // Keep stdin open after the single JSON line: EOF also covers owner crashes and server shutdown.
    proc.stdin.write(JSON.stringify(url) + "\n");
  });
}

function parseReply(payload: Buffer): FetchedPage {
  const failure = new WebFetchError(fetchProblems.worker);
  let reply: { page?: Partial<FetchedPage>; error?: FetchProblem };
  try { reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)); }
  catch { throw failure; }
  if (reply?.error && Object.hasOwn(fetchProblems, reply.error)) {
    const problem = reply.error;
    throw problem === "browser" || problem === "extractor"
      ? unconfigured(fetchProblems[problem]) : new WebFetchError(fetchProblems[problem], problem);
  }
  const page = reply?.page;
  const finalUrl = fetchUrl(page?.finalUrl);
  if (!finalUrl || !Array.isArray(page?.redirects) || page.redirects.length > MAX_REDIRECTS
    || typeof page.markdown !== "string" || !page.markdown.trim() || Buffer.byteLength(page.markdown) > MAX_MARKDOWN
    || typeof page.truncated !== "boolean") throw failure;
  const redirects = page.redirects.map(value => fetchUrl(value));
  if (redirects.some(value => !value)) throw failure;
  // The last HTTP redirect can differ from the captured same-document URL, but not its origin.
  const lastRedirect = redirects.at(-1);
  if (lastRedirect && new URL(lastRedirect).origin !== new URL(finalUrl).origin) throw failure;
  return { finalUrl, redirects: redirects as string[], markdown: page.markdown, truncated: page.truncated };
}

/** Fetch only via a separately provisioned egress-isolated runner. This function has no local Chrome fallback. */
export async function fetchWeb(
  requested: string, signal?: AbortSignal, env: NodeJS.ProcessEnv = process.env,
  timeoutMs = WORKER_TIMEOUT_MS + 4_000,
): Promise<FetchedPage> {
  const url = fetchUrl(requested);
  if (!url) throw new WebFetchError("Enter a public HTTP(S) URL with a DNS hostname, default port and no credentials.", "url");
  if (signal?.aborted) throw new WebFetchError("Web fetch was cancelled.", "cancelled");
  const runner = env.PATTY_WEB_FETCH_RUNNER;
  if (!isExecutable(runner)) {
    throw unconfigured("Set PATTY_WEB_FETCH_RUNNER to an absolute executable that runs Chrome in a proxy-only isolated environment.");
  }
  // Native runner paths may be inside a VM. Never read/export the managed Pi browser or proxy settings.
  const proxy = fetchProxy(env.PATTY_WEB_FETCH_PROXY);
  if (!proxy) throw unconfigured("Set PATTY_WEB_FETCH_PROXY to the HTTP(S) origin of a trusted proxy that blocks private destinations at connection time.");
  const extractor = env.PATTY_WEB_FETCH_TRAFILATURA;
  if (!extractor || !isAbsolute(extractor)) throw unconfigured(fetchProblems.extractor);
  const browser = env.PATTY_WEB_FETCH_CHROME ?? "";
  if (browser && !isAbsolute(browser)) throw unconfigured(fetchProblems.browser);
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    return parseReply(await runWorker(runner, [worker, proxy, browser, extractor], url,
      signal ? AbortSignal.any([signal, deadline]) : deadline));
  } catch (error) {
    if (signal?.aborted) throw new WebFetchError("Web fetch was cancelled.", "cancelled");
    if (deadline.aborted) throw new WebFetchError(fetchProblems.timeout, "timeout");
    throw error instanceof WebFetchError ? error : new WebFetchError(fetchProblems.worker);
  }
}
