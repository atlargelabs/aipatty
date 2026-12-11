import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { safeWebLink } from "./web/shared.ts";

export { MAX_WEB_URL as MAX_FETCH_URL } from "./web/shared.ts";
export const MAX_REDIRECTS = 5;
export const MAX_MARKDOWN = 96 * 1024;
export const FETCH_PREVIEW_BYTES = 4096;
export const WORKER_TIMEOUT_MS = 24_000;

export const fetchProblems = {
  browser: "Install sandboxed Chrome/Chromium in the web fetch runner or set PUPPETEER_EXECUTABLE_PATH to its absolute executable path there.",
  extractor: "Set PI_WEB_FETCH_TRAFILATURA to the absolute path of preinstalled trafilatura in the web fetch runner.",
  navigation: "Chrome could not load that public HTML page. Check the URL and the filtering proxy; no direct fallback was attempted.",
  html: "The page did not return a successful HTML document.",
  limit: "The page exceeded the web fetch request, redirect, or HTML size limit.",
  extract: "Trafilatura failed or found no readable content. Check the runner's trafilatura installation or try another page.",
  timeout: "Web fetch timed out.",
  worker: "The isolated web fetch runner did not complete. Check its Chrome sandbox, proxy and release setup in docs/INSTALL.md.",
} as const;
export type FetchProblem = keyof typeof fetchProblems;
export type FetchedPage = { finalUrl: string; redirects: string[]; markdown: string; truncated: boolean };
export type FetchReply = { page: FetchedPage } | { error: FetchProblem };

/** Local prefilter only. The mandatory proxy must classify the addresses it actually connects to. */
export function fetchUrl(value: unknown): string | undefined {
  const href = safeWebLink(value);
  if (href && !new URL(href).port) return href;
}

/** A single HTTP(S) proxy origin, not a Chrome proxy rule list, bypass rule or PAC script. */
export function fetchProxy(value: string | undefined): string | undefined {
  if (!value || !/^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]{1,5})?\/?$/i.test(value)) return;
  const url = URL.parse(value);
  if (url && url.port !== "0") return url.origin;
}

export function isExecutable(path: string | undefined): path is string {
  if (!path || !isAbsolute(path)) return false;
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
  catch { return false; }
}

/** Cut at UTF-8 boundaries; the next offset is also a valid boundary. */
export function utf8Chunk(bytes: Buffer, offset: number, max: number): { text: string; next: number } | undefined {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length || (bytes[offset] & 0xc0) === 0x80) return;
  let next = Math.min(offset + max, bytes.length);
  while ((bytes[next] & 0xc0) === 0x80) next--;
  return { text: bytes.toString("utf8", offset, next), next };
}
