// One-shot release worker. The chat process never imports Puppeteer or loads a page.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "puppeteer";
import {
  fetchProxy, fetchUrl, isExecutable, MAX_FETCH_URL, MAX_MARKDOWN, MAX_REDIRECTS, WORKER_TIMEOUT_MS,
  type FetchReply,
} from "./web-fetch-contract.ts";

const MAX_REQUESTS = 80;
const MAX_PAGE_BYTES = 12 * 1024 * 1024;
const MAX_HTML_BYTES = 1024 * 1024;
const isolatedPath = "/usr/bin:/bin";
const hostGone = new AbortController();
const deadline = AbortSignal.timeout(WORKER_TIMEOUT_MS);
process.stdin.on("end", () => hostGone.abort());
process.stdin.on("error", () => hostGone.abort());
process.on("SIGTERM", () => hostGone.abort());

function receiveUrl(signal: AbortSignal): Promise<string | undefined> {
  return new Promise(resolve => {
    let line = "";
    const finish = (url?: string) => {
      process.stdin.off("data", receive);
      signal.removeEventListener("abort", stop);
      resolve(url);
    };
    const receive = (chunk: string) => {
      if (Buffer.byteLength(line + chunk) > 6 * MAX_FETCH_URL + 8) return finish();
      line += chunk;
      if (!line.endsWith("\n")) return;
      try { finish(fetchUrl(JSON.parse(line))); } catch { finish(); }
    };
    const stop = () => finish();
    signal.addEventListener("abort", stop, { once: true });
    process.stdin.setEncoding("utf8").on("data", receive);
  });
}

function extract(html: string, path: string, dir: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  return new Promise<{ markdown: string; truncated: boolean } | { error: "timeout" | "extract" }>(resolve => {
    const timeout = AbortSignal.timeout(8_000);
    const child = spawn(path, ["--markdown", "--formatting"], {
      cwd: dir, env: { ...env, PYTHONIOENCODING: "utf-8" }, stdio: ["pipe", "pipe", "ignore"],
      signal: AbortSignal.any([signal, timeout]), killSignal: "SIGKILL",
    });
    let size = 0, truncated = false;
    const chunks: Buffer[] = [];
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    child.stdin.end(html);
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const retain = Math.min(MAX_MARKDOWN - size, chunk.length);
      chunks.push(chunk.subarray(0, retain));
      size += retain;
      if (retain < chunk.length) {
        truncated = true;
        child.kill("SIGKILL");
      }
    });
    child.once("close", code => {
      if (timeout.aborted) return resolve({ error: "timeout" });
      if (!(code === 0 || truncated) || signal.aborted) return resolve({ error: "extract" });
      try {
        // Trafilatura emits UTF-8. Drop a partial final code point only when the byte cap cut it.
        const markdown = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size), { stream: truncated }).trim();
        resolve(markdown ? { markdown, truncated } : { error: "extract" });
      } catch { resolve({ error: "extract" }); }
    });
  });
}

async function render(url: string, proxy: string, executablePath: string, extractor: string, dir: string): Promise<FetchReply> {
  const budget = new AbortController();
  const signal = AbortSignal.any([hostGone.signal, deadline, budget.signal]);
  const env = { PATH: isolatedPath, HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir };
  // Puppeteer reads launcher environment as well as the env passed to Chrome. In particular, never let a
  // parent switch off the browser sandbox. Keep only disposable directories and a fixed system PATH.
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, env);
  process.chdir(dir);
  const { launch, TimeoutError } = await import("puppeteer"); // release-pinned puppeteer-core; no config or browser downloads
  let browser: Browser | undefined;
  try {
    const profile = join(dir, "chrome");
    const preferences = join(profile, "Default");
    await mkdir(preferences, { recursive: true });
    // Chrome can attach site-set cookies after request interception. Block cookie storage in the fresh profile.
    await writeFile(join(preferences, "Preferences"), JSON.stringify({ profile: { default_content_setting_values: { cookies: 2 } } }));
    browser = await launch({
      executablePath, env, headless: true, pipe: true, userDataDir: profile,
      ignoreDefaultArgs: ["--disable-popup-blocking", "--disable-ipc-flooding-protection"],
      // Keep the CDP cap above goto's deadline so a pending Page.navigate reports a navigation timeout.
      timeout: 8_000, protocolTimeout: 15_000, signal,
      args: [
        "--proxy-server=" + proxy, "--proxy-bypass-list=<-loopback>", "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-component-update",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE " + new URL(proxy).hostname,
      ],
    });
    const context = await browser.createBrowserContext({ downloadBehavior: { policy: "deny" } });
    const page = await context.newPage();
    await page.setBypassServiceWorker(true);
    await page.setRequestInterception(true);
    const cdp = await page.createCDPSession();
    await cdp.send("Network.enable");
    const { frameTree: initialFrame } = await cdp.send("Page.getFrameTree");
    const mainFrameId = initialFrame.frame.id;
    let mainDocument: { requestId: string; loaderId: string } | undefined;
    cdp.on("Network.responseReceived", ({ type, frameId, loaderId, requestId }) => {
      if (type === "Document" && frameId === mainFrameId) mainDocument = { requestId, loaderId };
    });
    let pageBytes = 0;
    cdp.on("Network.dataReceived", ({ dataLength }) => {
      if ((pageBytes += dataLength) > MAX_PAGE_BYTES) budget.abort();
    });
    let requests = 0, snapshot = false;
    page.on("popup", popup => { void popup?.close().catch(() => {}); });
    page.on("request", request => {
      const tooMany = ++requests > MAX_REQUESTS || request.redirectChain().length > MAX_REDIRECTS;
      if (tooMany) budget.abort();
      const blocked = signal.aborted || !fetchUrl(request.url()) || !["GET", "HEAD"].includes(request.method())
        || (snapshot && request.isNavigationRequest() && request.frame() === page.mainFrame());
      // Defense in depth for this target, not a browser-wide method/header policy. The unit has no caller state.
      const headers = request.headers();
      for (const name of ["authorization", "cookie", "proxy-authorization"]) delete headers[name];
      void (blocked ? request.abort() : request.continue({ headers })).catch(() => {});
    });
    const response = await page.goto(url, { waitUntil: "networkidle2", timeout: 13_000, signal });
    snapshot = true;
    const responseUrl = fetchUrl(response?.url());
    if (!response?.ok() || !responseUrl || !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(response.headers()["content-type"] ?? "")) {
      return { error: "html" };
    }
    const chain = response.request().redirectChain();
    const redirects = chain.length ? [...chain.slice(1).map(request => request.url()), responseUrl] : [];
    if (redirects.length > MAX_REDIRECTS || redirects.some(value => !fetchUrl(value))) return { error: "limit" };
    // Bind the isolated-world capture to the HTTP response's document loader, not its URL. History and
    // fragment updates keep the loader, but a different document must not inherit the response metadata.
    const loadedDocument = mainDocument;
    const request = response.request();
    // The pinned CDP implementation carries the CDP request ID. Refuse a response we can't bind.
    if (!loadedDocument?.loaderId || !("id" in request) || request.id !== loadedDocument.requestId) return { error: "navigation" };
    const stillLoaded = async () => {
      const { frameTree: { frame } } = await cdp.send("Page.getFrameTree");
      return frame.id === mainFrameId && frame.loaderId === loadedDocument.loaderId;
    };
    if (!await stillLoaded()) return { error: "navigation" };
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: mainFrameId, worldName: "aipatty-extract" });
    const readDocument = (limit: number) => {
      const source = document.documentElement?.outerHTML ?? "";
      // Capture the source URL with the DOM, and do not send a giant DOM back over CDP.
      return { url: location.href, html: source.length <= limit && new TextEncoder().encode(source).length <= limit ? source : null };
    };
    const { result } = await cdp.send("Runtime.evaluate", {
      contextId: executionContextId, expression: `(${readDocument})(${MAX_HTML_BYTES})`, returnByValue: true, timeout: 2_000,
    });
    if (!await stillLoaded()) return { error: "navigation" };
    const captured = result.value as { url?: unknown; html?: unknown } | undefined;
    const finalUrl = fetchUrl(captured?.url);
    if (!finalUrl || new URL(finalUrl).origin !== new URL(responseUrl).origin) return { error: "navigation" };
    const html = captured?.html;
    if (html === null) return { error: "limit" };
    if (typeof html !== "string") return { error: "navigation" };
    await browser.close();
    browser = undefined;
    signal.throwIfAborted();
    const extracted = await extract(html, extractor, dir, env, signal);
    signal.throwIfAborted();
    return "error" in extracted ? extracted : { page: { finalUrl, redirects, ...extracted } };
  } catch (error) {
    if (budget.signal.aborted) return { error: "limit" };
    if (deadline.aborted || error instanceof TimeoutError) return { error: "timeout" };
    return { error: browser ? "navigation" : "worker" };
  } finally {
    await browser?.close().catch(() => {});
  }
}

async function main(): Promise<FetchReply> {
  const [proxyArg, chrome, extractor] = process.argv.slice(2);
  const proxy = fetchProxy(proxyArg);
  if (!proxy) return { error: "worker" };
  const url = await receiveUrl(AbortSignal.any([hostGone.signal, deadline]));
  if (!url) return { error: "worker" };
  if (!isExecutable(extractor)) return { error: "extractor" };
  const browser = chrome || (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : ["/usr/bin/google-chrome", "/usr/bin/chromium"].find(isExecutable));
  if (!isExecutable(browser)) return { error: "browser" };
  const dir = await mkdtemp(join(tmpdir(), "aipatty-fetch-"));
  try { return await render(url, proxy, browser, extractor, dir); }
  finally {
    process.chdir("/");
    await rm(dir, { recursive: true, force: true });
  }
}

const reply = await main().catch((): FetchReply => ({ error: "worker" }));
process.stdin.destroy();
process.stdout.write(JSON.stringify(reply) + "\n");
