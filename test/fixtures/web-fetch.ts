import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { isExecutable } from "../../src/web-fetch-contract.ts";
import { fixture } from "../helpers.ts";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export const chrome = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium"].find(isExecutable);
export const article = "http://article.invalid/story";
export const redirect = "http://article.invalid/redirect";
export const withHistory = "http://article.invalid/redirect-history";
export const canonicalArticle = "http://article.invalid/story#rendered";
export const blocked = "http://article.invalid/blocked";
export const hanging = "http://article.invalid/hanging";
export const denied = "http://denied.invalid/story";

export const syntheticMarkdown = "# Rendered fixture\n\n" + "🌿 synthetic sentence.\n".repeat(5_000);

/** No external requests: this stand-in proxy generates all responses and refuses every CONNECT. */
export async function webFetchFixture(t: TestContext, { slowExtractor = false } = {}) {
  const dir = await fixture(t);
  const args = join(dir, "chrome-args");
  const calls: { url: string; headers: IncomingMessage["headers"] }[] = [];
  const tunnels: string[] = [];
  let trapHits = 0;
  const trap = createServer((_req, res) => { trapHits++; res.end("Should not be reached"); });
  const proxy = createServer((req, res) => {
    calls.push({ url: req.url ?? "", headers: req.headers });
    const url = URL.parse(req.url ?? "");
    if (url?.hostname !== "article.invalid") { res.writeHead(403).end(); return; }
    if (url.pathname === "/redirect") { res.writeHead(302, { Location: article }).end(); return; }
    if (url.pathname === "/redirect-history") { res.writeHead(302, { Location: `${article}?tracking=fixture` }).end(); return; }
    if (url.pathname === "/blocked") {
      res.writeHead(302, { Location: `http://127.0.0.1:${port(trap)}/trap` }).end();
      return;
    }
    if (url.pathname === "/hanging") return;
    if (url.pathname === "/data") { res.end("Rendered fixture"); return; }
    if (url.pathname === "/story") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": "from_fixture=yes; Path=/" });
      res.end(`<!doctype html><html><body><article><h1 id="title"></h1><script>
        fetch('/data', {headers: {Authorization: 'Bearer fixture-site-token'}}).then(r => r.text()).then(text => {
          document.querySelector('#title').textContent = text;
          if (location.search) history.replaceState({}, '', '/story#rendered');
          Object.defineProperty(Element.prototype, 'outerHTML', { get() { return 'wrong realm'; } });
        });
      </script></article></body></html>`);
      return;
    }
    res.writeHead(404).end();
  });
  proxy.on("connect", (req, socket) => {
    // Chrome may close in-flight background CONNECTs when the one-shot browser exits.
    socket.on("error", () => { socket.destroy(); });
    tunnels.push(req.url ?? "");
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  for (const server of [trap, proxy]) {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
  }
  const runner = join(dir, "runner"), browser = join(dir, "browser"), extractor = join(dir, "extractor");
  // Test-only process passthrough: the recording proxy NEVER forwards and the only origins are fixtures.
  // This is deliberately not a production runner or proof of an OS-level egress boundary.
  await writeFile(runner, `#!/bin/sh
[ -z "$FIXTURE_SECRET$HTTP_PROXY$NODE_OPTIONS$PUPPETEER_DANGEROUS_NO_SANDBOX" ] || exit 7
exec ${quote(process.execPath)} "$@"
`, { mode: 0o700 });
  await writeFile(browser, `#!/bin/sh
printf '%s\n' "$$" "$@" > ${quote(args)}
exec ${quote(chrome ?? "/missing-browser")} "$@"
`, { mode: 0o700 });
  await writeFile(extractor, `#!/bin/sh
exec ${quote(process.execPath)} --input-type=module -e ${quote(`
    import { readFileSync } from 'node:fs';
    const html = readFileSync(0, 'utf8');
    if (!html.includes('<h1 id="title">Rendered fixture</h1>') || !process.env.HOME.includes('aipatty-fetch-')) process.exit(3);
    ${slowExtractor ? "setInterval(() => {}, 60_000);" : "process.stdout.write('# Rendered fixture\\n\\n' + '🌿 synthetic sentence.\\n'.repeat(5_000));"}
  `)}
`, { mode: 0o700 });
  const env = {
    PATTY_WEB_FETCH_RUNNER: runner, PATTY_WEB_FETCH_TRAFILATURA: extractor,
    PATTY_WEB_FETCH_PROXY: `http://127.0.0.1:${port(proxy)}`, PATTY_WEB_FETCH_CHROME: browser,
    FIXTURE_SECRET: "synthetic service token", HTTP_PROXY: "http://malicious.invalid", NODE_OPTIONS: "--invalid-flag",
    PUPPETEER_DANGEROUS_NO_SANDBOX: "true",
  };
  return { env, calls, tunnels, trapHits: () => trapHits, browserArgs: async () => (await readFile(args, "utf8")).trim().split("\n") };
}

function port(server: ReturnType<typeof createServer>): number {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}
