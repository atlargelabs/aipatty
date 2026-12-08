import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { CODEMODE_TOOL_NAME, type CodemodeToolDetails } from "@earendil-works/pi-durable/codemode";
import assert from "node:assert/strict";
import { mkdir, stat } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { startApi } from "../src/api.ts";
import { openHost } from "../src/host.ts";
import { pagePath, pagesLibraryApi, pagesPath, pagesPreviewScript, publishedPagesField, publishPageTool, type PageDetails, type PageSection } from "../src/pages/shared.ts";
import { maxHtmlBytes } from "../src/pages/store.ts";
import { messageText, type ConversationPage } from "../src/protocol.ts";
import { brandStylePath } from "../src/web/brand.ts";
import { fauxPages } from "./fixtures/pages.ts";
import { fauxConfig, fixture } from "./helpers.ts";

const health = { ok: true as const, commit: "test", startedAt: "now", version: "0" };

test("Pages is available in every branch, with durable in-place edits and a separate library", { timeout: 30_000 }, async t => {
  const dir = await fixture(t);
  const config = fauxConfig(dir);
  const faux = fauxPages();
  let host = await openHost(config, { models: faux.models });
  const start = () => startApi(host, health, 0, { tailscaleOrigin: "https://mini.example.ts.net:8443" });
  let api = await start();
  const base = () => `http://127.0.0.1:${api.port}`;
  const request = (path: string, init?: RequestInit) => fetch(base() + path, init);
  const close = async () => { await api.close(); await host.close(); };
  t.after(close);
  const restart = async () => {
    await close();
    host = await openHost(config, { models: faux.models });
    api = await start();
  };
  const sections = async () => {
    const response = await request(pagesLibraryApi);
    assert.equal(response.status, 200);
    return (await response.json() as { sections: PageSection[] }).sections;
  };
  const edit = (body: object, method = "POST", headers?: Record<string, string>) => request(pagesLibraryApi, {
    method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers },
  });
  const raw = (path: string, headers?: Record<string, string>) => new Promise<{ status?: number; csp?: string }>((resolve, reject) => {
    get({ host: "127.0.0.1", port: api.port, path, headers }, res => {
      res.resume();
      resolve({ status: res.statusCode, csp: res.headers["content-security-policy"] as string | undefined });
    }).on("error", reject);
  });
  const fontPaths = ["/web/fonts/SourceCodePro-Regular.ttf", "/web/fonts/SourceCodePro-Semibold.ttf"];
  const stylePolicy = (origin: string) => `style-src 'unsafe-inline' ${origin}${brandStylePath}`;
  const fontPolicy = (origin: string) => `font-src ${fontPaths.map(path => origin + path).join(" ")}`;

  assert.ok((await stat(join(dir, "pages.sqlite"))).isFile());
  assert.deepEqual(await sections(), [{ id: 1, name: "Unsorted", pages: [] }]);
  const chat = await request("/");
  assert.match(await chat.text(), /href="\/pages">Pages</);
  assert.match(chat.headers.get("content-security-policy")!, /frame-src 'self'/);
  assert.equal((await request(pagesPath)).status, 200);
  assert.equal((await request(pagesPreviewScript)).status, 200);
  for (const path of fontPaths) {
    const font = await request(path, { headers: { Origin: "null" } });
    assert.equal(font.status, 200);
    assert.equal(font.headers.get("content-type"), "font/ttf");
    assert.equal(font.headers.get("x-content-type-options"), "nosniff");
    assert.equal(font.headers.get("access-control-allow-origin"), "null");
    assert.equal(font.headers.get("access-control-allow-credentials"), null);
    assert.equal(new DataView(await font.arrayBuffer()).getUint32(0), 0x00010000);
  }
  const font = fontPaths[0];
  assert.equal((await raw(font, { Host: "other.example.ts.net:8443", Origin: "null" })).status, 403);
  assert.equal((await raw("/web/./fonts/SourceCodePro-Regular.ttf", { Origin: "null" })).status, 403);
  assert.equal((await request(font, { headers: { Origin: "https://elsewhere.example" } })).status, 403);
  for (const [header, value] of [["Cookie", "session=fixture"], ["Authorization", "Bearer fixture"]]) {
    const response = await request(font, { headers: { Origin: "null", [header]: value } });
    assert.equal(response.status, 403, header);
    assert.equal(response.headers.get("access-control-allow-origin"), null, header);
  }
  assert.equal((await request(font, { method: "OPTIONS", headers: { Origin: "null" } })).status, 403);
  assert.equal((await request("/web/fonts/SourceCodePro-LICENSE.txt")).status, 404);
  const independent = String((await host.newBranch("Independent branch")).id);
  assert.deepEqual(await host.branchApps((await host.conversation(independent))!), []);

  const title = "The same title <test>";
  const contents = ["<!doctype html><h1>One</h1>", "<!doctype html><h1>Two</h1>", "<!doctype html><h1>Three</h1>"];
  const publish = (branch: string, index: number, interactive?: boolean) =>
    faux.publish(host, branch, { title, html: contents[index], ...(interactive === undefined ? {} : { interactive }) });
  const first = await publish("root", 0);
  const second = await publish(independent, 1, true);
  assert.notEqual(first.page.id, second.page.id);
  const checkPage = async (page: PageDetails, html: string) => {
    const path = pagePath(page.id);
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(html));
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    const csp = response.headers.get("content-security-policy")!;
    assert.equal(csp.split("; ")[0], page.mode === "interactive" ? "sandbox allow-scripts" : "sandbox");
    assert.equal(csp.includes("script-src 'unsafe-inline'"), page.mode === "interactive");
    for (const restriction of ["default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'",
      stylePolicy(base()), fontPolicy(base())]) {
      assert.ok(csp.split("; ").includes(restriction));
    }
    assert.doesNotMatch(csp, /allow-same-origin|allow-forms|allow-popups|allow-top-navigation/);
    assert.equal((await request(path, { method: "HEAD" })).headers.get("content-length"), String(Buffer.byteLength(html)));
    assert.equal((await request(path, { method: "POST" })).status, 405);
  };
  for (const [index, { page, text }] of [first, second].entries()) {
    assert.equal(page.title, title);
    assert.equal(page.mode, index ? "interactive" : "static");
    assert.equal(text, `Published ${title} (${page.mode}): ${pagePath(page.id)}`);
    await checkPage(page, contents[index]);
  }
  const rejectPublish = async (args: Parameters<typeof faux.runPublish>[2], reason: RegExp) => {
    const { result } = await faux.runPublish(host, "root", args);
    assert.ok(result?.role === "toolResult" && result.isError);
    assert.match(messageText(result), reason);
  };
  const tooManyBytes = "🟢".repeat(maxHtmlBytes / 4 + 1);
  await rejectPublish({ title }, /both title and html/);
  await rejectPublish({ html: contents[0] }, /both title and html/);
  await rejectPublish({ title: " ", html: contents[0] }, /Expected a page title/);
  await rejectPublish({ title, html: tooManyBytes }, /Expected non-empty HTML/);

  for (const path of [pagesPath, "/apps/gym/"]) {
    const response = await request(path);
    assert.match(response.headers.get("content-security-policy")!, /frame-ancestors 'none'; font-src 'self'/);
    assert.doesNotMatch(response.headers.get("content-security-policy")!, /frame-src/);
  }
  const serveOrigin = "https://mini.example.ts.net:8443";
  const serve = await raw(pagePath(first.page.id), { Host: new URL(serveOrigin).host, Origin: serveOrigin, "X-Forwarded-Host": "other.example" });
  assert.equal(serve.status, 200);
  assert.ok(serve.csp?.split("; ").includes(stylePolicy(serveOrigin)));
  assert.ok(serve.csp?.split("; ").includes(fontPolicy(serveOrigin)));
  assert.equal((await raw(pagesPath, { Host: "other.example.ts.net:8443" })).status, 403);
  for (const path of [brandStylePath, "/app.css", "/api/branches", "/apps/gym/", pagesPath, pagesLibraryApi, pagePath(first.page.id)]) {
    const response = await request(path);
    assert.equal(response.headers.get("access-control-allow-origin"), null, path);
    assert.equal(response.headers.get("access-control-allow-credentials"), null, path);
    assert.equal((await request(path, { headers: { Origin: "null" } })).status, 403, path);
  }
  for (const path of ["/pages/ai-patty-usage", "/pages/%2e%2e/health", "/pages/%2Fetc%2Fhosts/", "/pages/a/../library.json"]) {
    assert.equal((await raw(path)).status, 404);
  }
  assert.equal((await edit({ id: "../aipatty.sqlite" }, "DELETE")).status, 400);
  assert.equal((await edit({ id: first.page.id }, "DELETE", { Origin: "null" })).status, 403);
  assert.equal((await edit({ id: first.page.id }, "DELETE", { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await request(pagesLibraryApi, { method: "OPTIONS" })).status, 405);
  assert.deepEqual(await sections(), [{ id: 1, name: "Unsorted", pages: [first.page, second.page] }]);

  assert.equal((await edit({ action: "create", name: "Reports" }, "POST", { Origin: base() })).status, 200);
  const [, reports] = await sections();
  for (const { page } of [first, second]) {
    assert.equal((await edit({ action: "move", id: page.id, section: reports.id })).status, 200);
  }
  assert.equal((await edit({ action: "step", id: second.page.id, direction: "up" })).status, 200);
  const pageId = first.page.id;
  const updated = await faux.publish(host, independent, { pageId, title: "Renamed", interactive: false });
  assert.deepEqual(updated.page, { ...first.page, title: "Renamed" });
  assert.equal(updated.text, `Updated Renamed (static): ${pagePath(pageId)}`);
  await checkPage(updated.page, contents[0]);
  const revisedHtml = "<!doctype html><h1>Updated 🟢</h1><script>document.title = 'Updated';</script>";
  const revisedStatic = await faux.publish(host, independent, { pageId, html: revisedHtml });
  const revisedInteractive = await faux.publish(host, "root", { pageId: second.page.id, html: revisedHtml });
  assert.deepEqual(revisedStatic.page, updated.page);
  assert.deepEqual(revisedInteractive.page, second.page);
  assert.equal(revisedInteractive.text, `Updated ${title} (interactive): ${pagePath(second.page.id)}`);

  await rejectPublish({ pageId }, /at least one of title or html/);
  await rejectPublish({ pageId, title: " ", html: contents[2] }, /Expected a page title/);
  await rejectPublish({ pageId, title, html: " " }, /Expected non-empty HTML/);
  await rejectPublish({ pageId, title, html: tooManyBytes }, /Expected non-empty HTML/);
  await rejectPublish({ pageId, html: false }, /\/html: expected string/);
  await rejectPublish({ pageId, html: contents[2], interactive: true }, /Cannot change.*execution mode.*Publish a new page/);
  await rejectPublish({ pageId: second.page.id, title: "Not saved", interactive: false }, /Cannot change.*execution mode/);
  await rejectPublish({ pageId: pagePath(pageId), title, html: contents[2] }, /pageId/);
  await rejectPublish({ pageId: null, title, html: contents[2] }, /\/pageId: expected string/);
  await rejectPublish({ pageId: "0".repeat(32), title, html: contents[2] }, /Page no longer available/);
  await restart();
  assert.deepEqual(await sections(), [
    { id: 1, name: "Unsorted", pages: [] },
    { ...reports, pages: [second.page, updated.page] },
  ]);
  await checkPage(updated.page, revisedHtml);
  await checkPage(second.page, revisedHtml);
  const third = await publish(independent, 2);
  assert.equal((await edit({ id: pageId }, "DELETE")).status, 200);
  await rejectPublish({ pageId, title, html: contents[0] }, /Page no longer available/);
  await restart();
  assert.deepEqual(await sections(), [
    { id: 1, name: "Unsorted", pages: [third.page] },
    { ...reports, pages: [second.page] },
  ]);
  assert.equal((await request(pagePath(pageId))).status, 404);
  const { entries } = await (await request("/api/conversations/root?limit=100")).json() as ConversationPage;
  const original = entries.flatMap(entry => entry.model ?? []).find(message =>
    message.role === "toolResult" && message.toolName === publishPageTool && messageText(message) === first.text);
  assert.ok(original?.role === "toolResult", "editing and deleting leave the original result text unchanged");
  assert.deepEqual(original.details, first.page);
});

test("the conversation model sees the brand default and reviewed PR handoff instructions", async t => {
  const faux = fauxPages();
  const host = await openHost(fauxConfig(await fixture(t)), { models: faux.models });
  t.after(() => host.close());
  const { tools } = await faux.turn(host, "root");
  const publish = tools.find(tool => tool.name === publishPageTool)?.description ?? "";
  assert.ok(publish.includes(`<link rel="stylesheet" href="${brandStylePath}">`));
  assert.match(publish, /all generated pages, static or interactive, unless the user requests another theme/);
  assert.match(publish, /\.masthead.*Chalk.*Source Code Pro.*same-tab.*Open full page/);
  const pi = tools.find(tool => tool.name === "pi")?.description ?? "";
  assert.match(pi, /clean review of its exact head, publish a branded static summary with `publish_page` unless Steve requests otherwise/);
  assert.match(pi, /follow pagination.*actual diff.*reviewed head before and after.*every changed file with its additions\/deletions/);
  assert.ok(pi.includes("https://github.com/<owner>/<repo>/pull/<n>/files#diff-<sha256 of filename>"));
  assert.match(pi, /snapshot of the stated SHA.*current PR diff, which can change/);
  assert.match(pi, /without waiting for CI.*Return both the PR and summary links.*publishing is unavailable or fails, say so and still return the PR/);
});

test("codemode stores successful Pages receipts in the transcript across a host restart", { timeout: 30_000 }, async t => {
  const config = fauxConfig(await fixture(t));
  const faux = fauxPages();
  const open = () => openHost(config, { models: faux.models });
  let host = await open();
  t.after(() => host.close());
  const { result } = await faux.runCode(host, "root", `
    console.log(await tools.publish_page({ title: "Fixture from a script", html: "<p>Saved</p>" }));
    try { await tools.publish_page({ title: "Missing HTML" }); } catch (error) { console.log(String(error)); }
    console.log("Other script output");
  `);
  assert.ok(result?.role === "toolResult" && !result.isError, result && messageText(result));
  assert.equal(result.toolName, CODEMODE_TOOL_NAME);
  const details = result.details as CodemodeToolDetails & { [publishedPagesField]: PageDetails[] };
  assert.deepEqual(details.calls.map(call => [call.name, call.status]), [[publishPageTool, "ok"], [publishPageTool, "error"]]);
  const [page] = details[publishedPagesField];
  assert.deepEqual(details[publishedPagesField], [{ id: page.id, title: "Fixture from a script", mode: "static" }]);
  assert.ok(messageText(result).includes(pagePath(page.id)));
  assert.match(messageText(result), /both title and html.*Other script output/s);

  await host.close();
  host = await open();
  const root = (await host.conversation("root"))!;
  const saved = (await root.entries({}, 10, undefined, ctx)).items.flatMap(entry => entry.model ?? [])
    .find(message => message.role === "toolResult" && message.toolCallId === result.toolCallId);
  assert.deepEqual(saved, result);
});

test("an unopenable Pages database leaves chat running", async t => {
  const dir = await fixture(t);
  const db = join(dir, "pages.sqlite");
  await mkdir(db);
  const log = t.mock.method(console, "error", () => {});
  const faux = fauxPages();
  const host = await openHost(fauxConfig(dir), { models: faux.models });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  assert.equal(log.mock.calls[0]?.arguments[0], `Pages unavailable at ${db}:`);
  assert.ok((await stat(db)).isDirectory());
  assert.equal((await fetch(base + pagesPath)).status, 404);
  assert.equal((await fetch(base + pagesLibraryApi)).status, 503);
  assert.equal((await fetch(base + pagesLibraryApi, { headers: { Origin: "null" } })).status, 403);
  const chat = await fetch(base);
  assert.equal(chat.status, 200);
  assert.doesNotMatch(await chat.text(), /href="\/pages"/);
  assert.doesNotMatch(chat.headers.get("content-security-policy")!, /frame-src/);
  assert.doesNotMatch(await (await fetch(base + "/app.js")).text(), /\/pages\/(?:preview\.js|shared\.ts)/);
  const { tools, prompt } = await faux.turn(host, "root");
  assert.ok(!tools.some(tool => tool.name === publishPageTool));
  assert.doesNotMatch(prompt, /<aipatty-pages>/);
});
