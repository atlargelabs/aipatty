import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { FETCH_PREVIEW_BYTES, fetchProxy, fetchUrl, MAX_MARKDOWN, utf8Chunk } from "../src/web-fetch-contract.ts";
import { fetchWeb } from "../src/web-fetch.ts";
import { article, blocked, canonicalArticle, chrome, denied, hanging, redirect, syntheticMarkdown, webFetchFixture, withHistory } from "./fixtures/web-fetch.ts";
import { until } from "./helpers.ts";

if (process.env.WEB_FETCH_TEST_REQUIRE_CHROME === "1") assert.ok(chrome, "Install Chrome or set CHROME_PATH");
const realChrome = { skip: !chrome && "no Chrome found; set CHROME_PATH", timeout: 45_000 };

test("public URL prefilter and isolated fetch prerequisites fail closed", async () => {
  for (const url of ["file:///etc/passwd", "https://@example.invalid/", "https://x:y@example.invalid/", "chrome://settings/",
    "http://127.1", "http://0x7f000001", "http://[::ffff:127.0.0.1]", "http://printer", "https://host.internal",
    "https://localhost.", "https://a.home.arpa", "https://example.invalid:8888", "https://x.invalid/" + "a".repeat(2048)]) {
    assert.equal(fetchUrl(url), undefined, url);
    await assert.rejects(fetchWeb(url, undefined, {}), /public HTTP/);
  }
  assert.equal(fetchUrl("https://EXAMPLE.invalid:443/path"), "https://example.invalid/path");
  for (const value of ["direct://", "http://host:99;direct://", "http://x/#y", "http://x/path", "http://x@y/", "http://x/?", "http://x:0"]) {
    assert.equal(fetchProxy(value), undefined, value);
  }
  assert.equal(fetchProxy("https://proxy.invalid:8443/"), "https://proxy.invalid:8443");
  await assert.rejects(fetchWeb(article, undefined, {}), /PATTY_WEB_FETCH_RUNNER/);
  const env = { PATTY_WEB_FETCH_RUNNER: process.execPath, PI_WEB_FETCH_EGRESS_PROXY: "http://127.0.0.1:9" };
  // Managed Pi settings must not provision the native worker.
  await assert.rejects(fetchWeb(article, undefined, env), /PATTY_WEB_FETCH_PROXY/);
  await assert.rejects(fetchWeb(article, undefined, { ...env, PATTY_WEB_FETCH_PROXY: "http://127.0.0.1:9" }), /PATTY_WEB_FETCH_TRAFILATURA/);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(fetchWeb(article, abort.signal, env), /cancelled/);
});

test("sandboxed Chrome renders JS through the fixture proxy and extracts bounded Markdown", realChrome, async t => {
  const fixture = await webFetchFixture(t);
  const result = await fetchWeb(redirect, undefined, fixture.env);
  assert.equal(result.finalUrl, article);
  assert.deepEqual(result.redirects, [article]);
  assert.ok(result.truncated);
  assert.ok(syntheticMarkdown.startsWith(result.markdown));
  assert.ok(Buffer.byteLength(result.markdown) <= MAX_MARKDOWN);
  assert.ok(Buffer.byteLength(result.markdown) > MAX_MARKDOWN - 32);
  assert.ok(!result.markdown.includes("�"));
  const page = utf8Chunk(Buffer.from(result.markdown), 0, FETCH_PREVIEW_BYTES)!;
  assert.equal(Buffer.byteLength(page.text), page.next);
  assert.ok(page.next <= FETCH_PREVIEW_BYTES);
  assert.ok(!page.text.includes("�"));
  const recorded = fixture.calls.filter(call => call.url.startsWith("http://article.invalid/"));
  assert.deepEqual(recorded.slice(0, 3).map(call => call.url), [redirect, article, "http://article.invalid/data"]);
  for (const call of recorded) {
    assert.ok(!call.headers.authorization);
    assert.ok(!call.headers.cookie);
    assert.ok(!call.headers["proxy-authorization"]);
  }
  const args = await fixture.browserArgs();
  assert.ok(args.includes(`--proxy-server=${fixture.env.PATTY_WEB_FETCH_PROXY}`));
  assert.ok(args.includes("--proxy-bypass-list=<-loopback>"));
  assert.ok(args.includes("--remote-debugging-pipe"));
  assert.ok(!args.some(arg => /--(?:no-sandbox|disable-setuid-sandbox|ignore-certificate-errors|remote-debugging-port)/.test(arg)));
  const profile = args.find(arg => arg.startsWith("--user-data-dir="))!.split("=", 2)[1];
  assert.ok(profile.includes("aipatty-fetch-"));
  assert.equal(fixture.trapHits(), 0);
});

test("Chrome accepts same-document history changes and keeps the network redirect distinct", realChrome, async t => {
  const fixture = await webFetchFixture(t);
  const result = await fetchWeb(withHistory, undefined, fixture.env);
  assert.equal(result.finalUrl, canonicalArticle);
  assert.deepEqual(result.redirects, [`${article}?tracking=fixture`]);
  assert.match(result.markdown, /^# Rendered fixture/);
  assert.ok(fixture.calls.some(call => call.url === `${article}?tracking=fixture`));
  assert.ok(!fixture.calls.some(call => call.url === article));
});

test("the runner reports missing tools and Chrome does not follow blocked redirects or bypass the proxy", realChrome, async t => {
  const fixture = await webFetchFixture(t);
  await assert.rejects(fetchWeb(article, undefined, { ...fixture.env, PATTY_WEB_FETCH_TRAFILATURA: join("/", "missing", "trafilatura") }), /preinstalled trafilatura/);
  await assert.rejects(fetchWeb(article, undefined, { ...fixture.env, PATTY_WEB_FETCH_CHROME: join("/", "missing", "chrome") }), /Install sandboxed Chrome/);
  await assert.rejects(fetchWeb(blocked, undefined, fixture.env), /Chrome could not load/);
  assert.ok(fixture.calls.some(call => call.url === blocked));
  assert.ok(!fixture.calls.some(call => call.url.includes("/trap")));
  assert.equal(fixture.trapHits(), 0);
  // Even a syntactically public hostname is subject to the filtering proxy's decision.
  await assert.rejects(fetchWeb(denied, undefined, fixture.env), /successful HTML/);
  assert.ok(fixture.calls.some(call => call.url === denied));
  await assert.rejects(fetchWeb("https://article.invalid/story", undefined, fixture.env), /Chrome could not load/);
  assert.ok(fixture.tunnels.includes("article.invalid:443"));
  await assert.rejects(fetchWeb(article, undefined, { ...fixture.env, PATTY_WEB_FETCH_PROXY: "http://127.0.0.1:0" }), /PATTY_WEB_FETCH_PROXY/);
});

test("navigation and extractor stage deadlines are reported as timeouts", realChrome, async t => {
  const fixture = await webFetchFixture(t, { slowExtractor: true });
  await Promise.all([
    assert.rejects(fetchWeb(hanging, undefined, fixture.env), /Web fetch timed out/),
    assert.rejects(fetchWeb(article, undefined, fixture.env), /Web fetch timed out/),
  ]);
  assert.ok(fixture.calls.some(call => call.url === hanging));
  assert.ok(fixture.calls.some(call => call.url === "http://article.invalid/data"));
});

test("cancellation stops a live Chrome fetch; the runner deadline also bounds startup", realChrome, async t => {
  const fixture = await webFetchFixture(t);
  const abort = new AbortController();
  const result = assert.rejects(fetchWeb(hanging, abort.signal, fixture.env), /cancelled/);
  await until(() => fixture.calls.some(call => call.url === hanging), Boolean, 12_000);
  const [pid] = await fixture.browserArgs();
  abort.abort();
  await result;
  await until(() => {
    try { process.kill(Number(pid), 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  });
  await assert.rejects(fetchWeb(article, undefined, fixture.env, 20), /timed out/);
});
