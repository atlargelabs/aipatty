import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type JsonObject } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, type CodemodeToolDetails } from "@earendil-works/pi-durable/codemode";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { openHost, type AgentHost } from "../src/host.ts";
import { openModels } from "../src/models.ts";
import { messageText } from "../src/protocol.ts";
import { FETCH_PREVIEW_BYTES } from "../src/web-fetch-contract.ts";
import { initial } from "../src/web/cards.ts";
import { readWebSources } from "../src/web/shared.ts";
import { fauxPages } from "./fixtures/pages.ts";
import { article, chrome, hanging, redirect, webFetchFixture } from "./fixtures/web-fetch.ts";
import { fauxConfig, fixture, realConfig, until } from "./helpers.ts";

async function results(host: AgentHost, branch = "root") {
  const conversation = (await host.conversation(branch))!;
  return (await conversation.entries({}, 60, undefined, ctx)).items.flatMap(entry => entry.model ?? [])
    .filter(message => message.role === "toolResult");
}

test("durable chat offers native web tools, codemode discovers and calls search, and reopening does not search again", async t => {
  const config = realConfig(await fixture(t));
  await writeFile(config.authFile, JSON.stringify({ openai: {
    type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 3_600_000,
  } }));
  const models = await openModels(config);
  const faux = fauxProvider({ provider: "openai", api: "openai-responses" });
  t.mock.method(models, "streamSimple", faux.provider.streamSimple);
  const queries: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL | Request | string, init?: RequestInit) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(String(init?.body));
    assert.ok(!String(init?.body).includes("branch-only test message"));
    queries.push(body.input[0].content[0].text);
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { output: [
      { type: "web_search_call", status: "completed" },
      { type: "message", content: [{ type: "output_text", text: "Provider fixture answer", annotations: [
        { type: "url_citation", url: "https://article.invalid/source", title: "Fixture citation" },
      ] }] },
    ] } })}\n\n`);
  });
  const open = () => openHost(config, { models });
  let host = await open();
  t.after(() => host.close());
  let names: string[] = [];
  async function run(id: string, name: string, args: JsonObject) {
    faux.setResponses([request => {
      names = getCurrentTools(request.messages).map(tool => tool.name);
      return fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
    }, fauxAssistantMessage("Fixture turn resumed")]);
    const root = (await host.conversation("root"))!;
    assert.equal((await (await host.submit(root, { type: "input", content: "branch-only test message" })).wait(ctx)).status, "done");
    const result = (await results(host)).find(result => result.toolCallId === id);
    assert.ok(result, id);
    return result;
  }
  const direct = await run("direct-search", "web_search", { query: "direct public query" });
  for (const name of ["web_search", "web_fetch", "web_fetch_read", CODEMODE_TOOL_NAME]) assert.equal(names.filter(tool => tool === name).length, 1, name);
  assert.equal(direct.isError, false);
  assert.match(messageText(direct), /Provider-produced.*separate provider usage[\s\S]*Fixture citation — https:\/\/article.invalid\/source/);
  const undeclared = await run("bad-search", "web_search", { query: "never sent", urls: ["https://private.invalid/"] });
  assert.equal(undeclared.isError, true);
  const nested = await run("nested-search", CODEMODE_TOOL_NAME, { code: `
    console.log(JSON.stringify(await searchTools('web search')));
    const result = await tools.web_search({query: 'nested public query'});
    console.log(result.provider, result.answer);
    console.log(JSON.stringify({webSources: [{title: 'Fake', url: 'https://fake.invalid/'}]}));
  ` });
  assert.equal(nested.isError, false, messageText(nested));
  assert.match(messageText(nested), /web_search[\s\S]*openai Provider fixture answer/);
  assert.deepEqual(readWebSources(nested.details), [{ title: "Fixture citation", url: "https://article.invalid/source" }]);
  assert.deepEqual(queries, ["direct public query", "nested public query"]);
  await host.close();
  host = await open();
  assert.ok((await results(host)).some(result => result.toolCallId === direct.toolCallId && messageText(result) === messageText(direct)));
  assert.deepEqual(queries, ["direct public query", "nested public query"]);
});

test("four searches across branches and codemode share two slots and start waiting calls in FIFO order", { timeout: 20_000 }, async t => {
  const config = realConfig(await fixture(t));
  await writeFile(config.authFile, JSON.stringify({ openai: {
    type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 3_600_000,
  } }));
  const models = await openModels(config);
  const faux = fauxProvider({ provider: "openai", api: "openai-responses" });
  t.mock.method(models, "streamSimple", faux.provider.streamSimple);
  const requests: string[] = [];
  const finishes = new Map<string, () => void>();
  let peak = 0;
  t.mock.method(globalThis, "fetch", async (url: URL | Request | string, init: RequestInit) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const query = JSON.parse(String(init.body)).input[0].content[0].text;
    requests.push(query);
    const gate = Promise.withResolvers<void>();
    const abort = () => gate.reject(init.signal?.reason);
    init.signal?.addEventListener("abort", abort, { once: true });
    finishes.set(query, gate.resolve);
    peak = Math.max(peak, finishes.size);
    try {
      await gate.promise;
      return new Response('data: {"type":"response.web_search_call.completed"}\n\ndata: {"type":"response.completed","response":{"output_text":"Found it"}}\n\n');
    } finally {
      init.signal?.removeEventListener("abort", abort);
      finishes.delete(query);
    }
  });
  const host = await openHost(config, { models });
  t.after(() => host.close());
  const branch = async (name: string) => (await host.conversation(String((await host.newBranch(name)).id)))!;
  const [first, second, third, fourth, extra] = await Promise.all(["First", "Second", "Third", "Fourth", "Extra"].map(branch));
  const reply = fauxAssistantMessage("done");
  const submit = (target: typeof first, id: string, name = "web_search", args: JsonObject = { query: id }, settles = false) => {
    faux.appendResponses([fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" }), ...(settles ? [reply] : [])]);
    return host.submit(target, { type: "input", content: "public lookup" });
  };
  const card = async (target: typeof first) => {
    const live = (await host.harness.snapshot(LiveDoc, target.id, ctx))!;
    return initial({ branch: target.id, entries: [], live }).precards.find(item => item.kind === "liveTool");
  };
  const a = await submit(first, "one");
  await until(() => finishes.has("one"));
  const b = await submit(second, "two");
  await until(() => finishes.has("two"));
  const cancelled = await submit(extra, "cancelled");
  await until(() => card(extra), card => card?.label === "Tool · waiting");
  await host.abort(extra);
  assert.equal((await cancelled.wait(ctx)).status, "unanswered");
  const c = await submit(third, "three", CODEMODE_TOOL_NAME, { code: "console.log((await tools.web_search({query: 'three'})).answer)" });
  await until(() => card(third), card => card?.text === "→ codemode · web search waiting");
  const d = await submit(fourth, "four");
  await until(() => card(fourth), card => card?.label === "Tool · waiting");
  assert.deepEqual(requests, ["one", "two"]);
  assert.equal((await (await submit(extra, "overflow", undefined, undefined, true)).wait(ctx)).status, "done");
  const overflow = (await results(host, String(extra.id))).find(result => result.toolCallId === "overflow");
  assert.ok(overflow?.isError);
  assert.match(messageText(overflow), /web search is busy.*queue is full/i);
  const envKey = "PATTY_WEB_FETCH_RUNNER";
  const before = process.env[envKey];
  delete process.env[envKey];
  t.after(() => { if (before !== undefined) process.env[envKey] = before; });
  const noFetch = await submit(extra, "no-fetch", CODEMODE_TOOL_NAME, { code: `await tools.web_fetch({url: '${article}'})` }, true);
  assert.equal((await noFetch.wait(ctx)).status, "done");
  const unconfigured = (await results(host, String(extra.id))).find(result => result.toolCallId === "no-fetch");
  assert.ok(unconfigured?.isError);
  assert.match(messageText(unconfigured), /web fetch is not configured.*PATTY_WEB_FETCH_RUNNER.*docs\/INSTALL\.md.*web_search.*paste/i);
  for (const [id, next] of [["two", "three"], ["one", "four"]]) {
    faux.appendResponses([reply]);
    finishes.get(id)!();
    await until(() => finishes.has(next));
  }
  await until(() => card(fourth), card => card?.label === "Tool · running");
  faux.appendResponses([reply, reply]);
  finishes.get("three")!();
  finishes.get("four")!();
  assert.deepEqual((await Promise.all([a, b, c, d].map(run => run.wait(ctx)))).map(outcome => outcome.status), Array(4).fill("done"));
  for (const [target, id] of [[first, "one"], [second, "two"], [third, "three"], [fourth, "four"]] as const) {
    const result = (await results(host, String(target.id))).find(item => item.toolCallId === id);
    assert.equal(result?.isError, false, id);
    assert.match(messageText(result!), /Found it/);
  }
  assert.deepEqual(requests, ["one", "two", "three", "four"]);
  assert.equal(peak, 2);
});

async function provisionFixture(t: Parameters<typeof webFetchFixture>[0]) {
  const proxy = await webFetchFixture(t);
  for (const [key, value] of Object.entries(proxy.env).filter(([key]) => key.startsWith("PATTY_WEB_FETCH_"))) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  return proxy;
}

test("a fetch preview and its read-more artifact work from ordinary codemode without refetching", { skip: !chrome, timeout: 45_000 }, async t => {
  const fixtureProxy = await provisionFixture(t);
  const config = fauxConfig(await fixture(t));
  const faux = fauxPages();
  const open = () => openHost(config, { models: faux.models });
  let host = await open();
  t.after(() => host.close());
  const call = (name: string, args: JsonObject, branch = "root") => faux.turn(host, branch, fauxToolCall(name, args));
  const { result: direct } = await call("web_fetch", { url: redirect });
  assert.ok(direct?.role === "toolResult" && !direct.isError, direct && messageText(direct));
  assert.match(messageText(direct), /Requested: http:\/\/article.invalid\/redirect\nFinal: http:\/\/article.invalid\/story\nRedirects: http:\/\/article.invalid\/story/);
  assert.match(messageText(direct), /Source Markdown preview:\n# Rendered fixture/);
  const { result: nested } = await faux.runCode(host, "root", `
    const r = await tools.web_fetch({url: '${article}'});
    const next = await tools.web_fetch_read({artifactId: r.artifactId, offset: r.nextOffset});
    console.log('artifact=' + r.artifactId + ' offset=' + r.nextOffset);
    console.log(r.finalUrl, r.truncated, r.preview.startsWith('# Rendered fixture'), next.markdown.includes('synthetic sentence'));
  `);
  assert.ok(nested?.role === "toolResult" && !nested.isError, nested && messageText(nested));
  assert.match(messageText(nested), /http:\/\/article.invalid\/story true true true/);
  const details = nested.details as CodemodeToolDetails;
  assert.deepEqual(details.calls.map(call => [call.name, call.status]), [["web_fetch", "ok"], ["web_fetch_read", "ok"]]);
  assert.deepEqual(readWebSources(details), [{ title: "Open source page", url: article }]);
  const parsed = /artifact=([a-f0-9-]+) offset=(\d+)/.exec(messageText(nested));
  assert.ok(parsed);
  const args = { artifactId: parsed[1], offset: Number(parsed[2]) };
  assert.ok(args.offset > FETCH_PREVIEW_BYTES - 4 && args.offset <= FETCH_PREVIEW_BYTES);
  const { result: continuation } = await faux.runCode(host, "root", `
    console.log((await tools.web_fetch_read(${JSON.stringify(args)})).finalUrl);
  `);
  assert.ok(continuation?.role === "toolResult" && !continuation.isError, continuation && messageText(continuation));
  assert.match(messageText(continuation), /http:\/\/article.invalid\/story/);
  assert.deepEqual(readWebSources(continuation.details), [{ title: "Open source page", url: article }]);
  const other = await host.newBranch("Another conversation");
  const { result: denied } = await call("web_fetch_read", args, String(other.id));
  assert.ok(denied?.role === "toolResult" && denied.isError);
  assert.match(messageText(denied), /not available in this conversation/);
  await host.close();
  host = await open();
  const { result: gone } = await call("web_fetch_read", args);
  assert.ok(gone?.role === "toolResult" && gone.isError);
  assert.match(messageText(gone), /server restart/);
  assert.equal(fixtureProxy.calls.filter(call => call.url === article).length, 2);
});

test("Durable recovers an interrupted fetch without issuing another request", { skip: !chrome, timeout: 30_000 }, async t => {
  const fixtureProxy = await provisionFixture(t);
  const config = fauxConfig(await fixture(t));
  let host = await openHost(config);
  t.after(() => host.close());
  const root = (await host.conversation("root"))!;
  await host.submit(root, { type: "input", content: `call web_fetch ${JSON.stringify({ url: hanging })}` });
  const requests = () => fixtureProxy.calls.filter(call => call.url === hanging).length;
  await until(() => requests() === 1, Boolean, 12_000);
  const side = await host.newBranch("Unaffected conversation");
  const other = (await host.conversation(String(side.id)))!;
  const independent = await host.submit(other, { type: "input", content: "unrelated turn" });
  assert.equal((await independent.wait(ctx)).status, "done");
  const secondFetch = await host.submit(other, { type: "input", content: `call web_fetch ${JSON.stringify({ url: hanging })}` });
  assert.equal((await secondFetch.wait(ctx)).status, "done");
  const busy = (await results(host, String(side.id))).find(result => result.toolName === "web_fetch");
  assert.ok(busy?.isError);
  assert.match(messageText(busy), /web fetch is already running.*fetches do not queue/i);
  // Suspend the owner while the unsafe tool is in flight, leaving its intent for the new harness.
  await host.close();
  host = await openHost(config);
  await until(async () => (await host.harness.inspect(ctx)).tasks.length === 0, Boolean, 8_000);
  assert.equal(requests(), 1);
  assert.ok((await results(host)).some(result => result.toolName === "web_fetch" && result.isError));
});
