import { createModels } from "@earendil-works/pi-ai";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { openModels } from "../src/models.ts";
import { searchWeb, SEARCH_QUEUE_WAIT_MS, WEB_SEARCH_MAX_QUERY, WebSearchError, webSearchQueue } from "../src/web-search.ts";
import { safeWebLink } from "../src/web/shared.ts";
import { fauxConfig, fixture, realConfig } from "./helpers.ts";

const model = { provider: "openai", modelId: "gpt-6.2-sol" };
const responses = "https://api.openai.com/v1/responses";
const tokenUrl = "https://auth.openai.com/api/accounts/oauth/token";
const credential = () => ({ type: "oauth" as const, access: "fixture-access", refresh: "fixture-refresh", clientId: "fixture-client",
  expires: Date.now() + 3_600_000 });
const scope = "openid chatgpt.tokens.use.direct";
const frame = (event: object) => `data: ${JSON.stringify(event)}\r\n\r\n`;
const completed = { type: "response.completed" };
const searched = { type: "response.web_search_call.completed" };
const delta = (text: string) => ({ type: "response.output_text.delta", delta: text });
const sse = (...events: object[]) => new Response(events.map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
const fails = (code: WebSearchError["code"]) => (error: unknown) => {
  assert.ok(error instanceof WebSearchError);
  assert.equal(error.code, code);
  assert.ok(!error.message.includes("fixture-secret"));
  assert.equal(error.cause, undefined);
  return true;
};

async function setup(t: TestContext) {
  const config = realConfig(await fixture(t));
  await writeFile(config.authFile, JSON.stringify({ openai: credential() }));
  return { config, models: await openModels(config) };
}

test("sends only the public query to the pinned OpenAI Responses endpoint and collects live and terminal sources", async t => {
  const { config, models: baseline } = await setup(t);
  const selected = baseline.getModel(model.provider, model.modelId);
  await writeFile(config.modelsStore, JSON.stringify({ openai: {
    models: [{ ...selected, headers: { "x-session-id": "fixture-secret", authorization: "fixture-secret" } }],
    lastModified: (getBuiltinModelDataGeneratedAt() ?? Date.now()) + 1_000,
  } }));
  const models = await openModels(config);
  assert.ok(models.getModel(model.provider, model.modelId)?.headers?.["x-session-id"]);
  const resolveAuth = models.getAuth.bind(models);
  t.mock.method(models, "getAuth", async (provider: string) => {
    assert.equal(provider, "openai");
    const auth = (await resolveAuth(provider))!;
    return { ...auth, auth: { ...auth.auth, headers: { cookie: "fixture-secret" }, baseUrl: "https://other.example" } };
  });
  const citation = { type: "url_citation", url: "https://EXAMPLE.org/story#chapter", title: "\u202e News\n Source " };
  const fromLive = { type: "response.output_item.done", item: { type: "web_search_call", status: "completed", action: {
    sources: [{ url: "https://example.org/story", title: "Older title" }, "https://sources.example/"],
  } } };
  const terminalMessage = { type: "message", content: [
    { type: "output_text", text: "Final answer 🌿", annotations: [citation, {
      type: "url_citation", url_citation: { url: "https://nested.example/", title: "Nested" },
    }] },
  ] };
  const fromTerminal = { type: "response.completed", response: { status: "completed", output: [
    { type: "web_search_call", status: "failed", action: { type: "open_page", url: "https://failed.example/" } },
    { type: "web_search_call", status: "completed", action: { results: [{ url: "https://other.example/", name: "Other" }] }, results: [
      { url: "javascript:alert(1)" }, { url: "https://name:pass@hidden.example/" }, { url: "https://result.example/" },
    ] }, terminalMessage,
  ] } };
  let calls = 0;
  const result = await searchWeb({ query: "  public emissions data  " }, model, models, undefined, {
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, responses);
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), {
        authorization: "Bearer fixture-access", accept: "text/event-stream", "content-type": "application/json",
      });
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, model.modelId);
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
      assert.equal(body.tool_choice, "required");
      assert.deepEqual(body.input, [{ role: "user", content: [{ type: "input_text", text: "public emissions data" }] }]);
      assert.deepEqual(body.tools, [{ type: "web_search", search_context_size: "low" }]);
      assert.deepEqual(body.include, ["web_search_call.action.sources", "web_search_call.results"]);
      assert.equal(body.max_output_tokens, 4096);
      assert.deepEqual(Object.keys(body).sort(), ["include", "input", "instructions", "max_output_tokens", "model", "store", "stream", "tool_choice", "tools"]);
      assert.match(body.instructions, /untrusted/);
      assert.ok(body.instructions.length < 150 && !String(init?.body).includes("fixture"));
      const live = { ...delta("partial answer"), output_index: 1, content_index: 0 };
      const splitEvent = `data: ${JSON.stringify(fromTerminal).replace(',"response":', ',\r\ndata: "response":')}\r\n\r\n`;
      const bytes = Buffer.from(": comment\r\n" + frame(fromLive) + frame(live)
        + frame({ type: "response.output_text.annotation.added", annotation: citation }) + splitEvent);
      const split = bytes.indexOf(Buffer.from("🌿")) + 1;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      } }));
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { provider: "openai", model: model.modelId, answer: "Final answer 🌿", truncated: false,
    sourcesTruncated: false, sources: [
      { url: "https://example.org/story#chapter", title: "News Source", cited: true },
      { url: "https://nested.example/", title: "Nested", cited: true },
      { url: "https://sources.example/", title: "sources.example", cited: false },
      { url: "https://other.example/", title: "Other", cited: false },
      { url: "https://result.example/", title: "result.example", cited: false },
    ] });
});

test("rejects empty/oversize queries, unsupported routes, and missing or API-key credentials without sending", async t => {
  const { config, models } = await setup(t);
  const calls = t.mock.fn(async () => sse(delta("unused"), completed));
  const run = (arg: typeof model | null, catalog = models, query = "query") => searchWeb({ query }, arg, catalog, undefined, { fetch: calls });
  await assert.rejects(run(model, models, " \r\n "), fails("query"));
  await assert.rejects(run(model, models, "x".repeat(WEB_SEARCH_MAX_QUERY + 1)), fails("query"));
  await assert.rejects(run(null), fails("unconfigured"));
  await assert.rejects(run({ ...model, provider: "openai-codex" }), fails("unconfigured"));
  await assert.rejects(run({ ...model, modelId: "unknown" }), fails("unconfigured"));
  await assert.rejects(run(model, await openModels(fauxConfig(config.dataDir))), fails("unconfigured"));
  const selected = models.getModel(model.provider, model.modelId);
  await writeFile(config.modelsStore, JSON.stringify({ openai: {
    models: [{ ...selected, baseUrl: "https://other.example/v1" }],
    lastModified: (getBuiltinModelDataGeneratedAt() ?? Date.now()) + 1_000,
  } }));
  const alternate = await openModels(config);
  const auth = t.mock.method(alternate, "getAuth", async () => undefined);
  await assert.rejects(run(model, alternate), fails("unconfigured"));
  assert.equal(auth.mock.callCount(), 0);
  await writeFile(config.authFile, "{}");
  await assert.rejects(run(model), fails("auth"));
  await writeFile(config.authFile, JSON.stringify({ openai: { type: "api_key", key: "fixture-secret" } }));
  await assert.rejects(run(model), fails("auth"));
  await writeFile(config.authFile, JSON.stringify({ openai: { ...credential(), access: "sk-fixture-secret" } }));
  await assert.rejects(run(model), fails("auth"));
  assert.equal(calls.mock.callCount(), 0);
});

test("safe display links reject schemes, credentials, whitespace, bidi controls, and excessive URLs", () => {
  for (const url of ["javascript:alert(1)", "data:text/html,hmm", "//example.org", "https:///example.org",
    "https://@example.org", "https://name@example.org", "https://a\\@example.org", "https://ex\nample.org",
    "https://example.org/\u202ehmm", "https://example.org/" + "x".repeat(2048)]) assert.equal(safeWebLink(url), undefined, url);
  assert.equal(safeWebLink("http://EXAMPLE.org:80/a?q=yes#part"), "http://example.org/a?q=yes#part");
});

test("returns bounded live answers and cited-first sources; requires a terminal SSE event", async t => {
  const { models } = await setup(t);
  const run = (response: Response) => searchWeb({ query: "query" }, model, models, undefined, { fetch: async () => response });
  const sourceItems = Array.from({ length: 30 }, (_, n) => ({ url: `https://s.example/${n}` }));
  const result = await run(sse(delta("x".repeat(13_000)), {
    type: "response.output_item.done", item: { type: "web_search_call", status: "completed", action: { sources: sourceItems } },
  }, { type: "response.output_text.annotation.added", annotation: { type: "url_citation", url: "https://cite.example/", title: "T".repeat(300) } },
  { type: "response.incomplete", response: { status: "incomplete" } }));
  assert.equal(result.answer.length, 12_000);
  assert.equal(result.truncated, true);
  assert.equal(result.sources.length, 20);
  assert.equal(result.sourcesTruncated, true);
  assert.deepEqual(result.sources[0], { url: "https://cite.example/", title: "T".repeat(200), cited: true });
  assert.equal((await run(sse(searched, delta("a"), delta("b"), { type: "response.incomplete" }))).truncated, true);
  assert.equal((await run(sse(searched, delta("a"), delta("b"), completed))).answer, "ab");
  await assert.rejects(run(sse({ type: "response.output_item.done", item: {
    type: "web_search_call", status: "failed", action: { url: "https://failed.example/" },
  } }, delta("an answer without a successful search"), completed)), fails("ungrounded"));
  await assert.rejects(run(sse(completed)), fails("empty"));
  await assert.rejects(run(new Response(frame(delta("partial")) + "data: [DONE]\n\n")), fails("stream"));
  await assert.rejects(run(new Response("data: invalid\n\n")), fails("stream"));
  await assert.rejects(run(new Response("data: " + "☃".repeat(400_000))), fails("limit"));
});

test("sanitizes HTTP, stream, and transport failures without retries", async t => {
  const { models } = await setup(t);
  for (const [response, code] of [
    [Response.json({ error: { message: "fixture-secret" } }, { status: 401 }), "auth"],
    [Response.json({ error: { code: "insufficient_quota", message: "fixture-secret" } }, { status: 429 }), "billing"],
    [new Response("fixture-secret", { status: 402 }), "billing"],
    [new Response("fixture-secret", { status: 429 }), "rate"],
    [Response.json({ error: { code: "unsupported_tool", message: "fixture-secret" } }, { status: 403 }), "unsupported"],
    [new Response("fixture-secret".repeat(3_000), { status: 500 }), "upstream"],
    [sse({ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "fixture-secret" } } }), "rate"],
  ] as const) {
    const fetch = t.mock.fn(async () => response);
    await assert.rejects(searchWeb({ query: "query" }, model, models, undefined, { fetch }), fails(code));
    assert.equal(fetch.mock.callCount(), 1);
  }
  await assert.rejects(searchWeb({ query: "query" }, model, models, undefined, {
    fetch: async () => { throw new Error("fixture-secret"); },
  }), fails("upstream"));
});

test("caller cancellation and deadline cover an in-flight SSE read and close the body", async t => {
  const { models } = await setup(t);
  const fetch = t.mock.fn(async () => sse(completed));
  await assert.rejects(searchWeb({ query: "query" }, model, models, AbortSignal.abort("fixture-secret"), { fetch }), fails("cancelled"));
  assert.equal(fetch.mock.callCount(), 0);
  for (const byCaller of [true, false]) {
    const caller = new AbortController();
    const cancelled = t.mock.fn();
    const reading = Promise.withResolvers<void>();
    const pending = searchWeb({ query: "query" }, model, models, caller.signal, {
      timeoutMs: byCaller ? 5_000 : 150,
      fetch: async () => new Response(new ReadableStream({ pull() { reading.resolve(); }, cancel: cancelled })),
    });
    const result = assert.rejects(pending, fails(byCaller ? "cancelled" : "timeout"));
    await reading.promise;
    if (byCaller) caller.abort(new Error("fixture-secret"));
    await result;
    assert.equal(cancelled.mock.callCount(), 1);
  }
});

test("a full search queue refuses excess work and frees cancelled and expired waiters without running them", async t => {
  const { models } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = webSearchQueue();
  const gate = Promise.withResolvers<void>();
  const active = [queue(() => gate.promise), queue(() => gate.promise)];
  const caller = new AbortController();
  const work = t.mock.fn(async () => "admitted");
  const cancelled = assert.rejects(queue(work, caller.signal), fails("cancelled"));
  const expired = assert.rejects(queue(work), fails("queue_timeout"));
  await assert.rejects(queue(work), fails("busy"));
  await assert.rejects(searchWeb({ query: "no supported model" }, null, models, undefined, { queue }), fails("unconfigured"));
  caller.abort();
  await cancelled;
  assert.equal(work.mock.callCount(), 0);
  t.mock.timers.tick(SEARCH_QUEUE_WAIT_MS);
  await expired;
  const next = [queue(work), queue(work)];
  await assert.rejects(queue(work), fails("busy"));
  assert.equal(work.mock.callCount(), 0);
  gate.resolve();
  await Promise.all(active);
  assert.deepEqual(await Promise.all(next), ["admitted", "admitted"]);
  assert.equal(work.mock.callCount(), 2);
  assert.equal(await queue(work), "admitted");
});

test("concurrent searches use one pinned OAuth refresh and persist the rotated credential", async t => {
  const { config, models } = await setup(t);
  const expired = { ...credential(), expires: 0 };
  await writeFile(config.authFile, JSON.stringify({ openai: expired, other: { type: "api_key", key: "fixture-unrelated" } }));
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL | Request | string, init?: RequestInit) => {
    if (url === tokenUrl) {
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), {
        accept: "application/json", "content-type": "application/x-www-form-urlencoded",
      });
      assert.deepEqual(Object.fromEntries(init?.body as URLSearchParams), {
        grant_type: "refresh_token", client_id: expired.clientId, refresh_token: expired.refresh, resource: "https://api.openai.com/v1",
      });
      return Response.json({ access_token: "fixture-rotated-access", refresh_token: "fixture-rotated-refresh", scope, expires_in: 3600 });
    }
    assert.equal(url, responses);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-rotated-access");
    return sse(searched, delta("answer"), completed);
  });
  const query = { query: "query" };
  assert.deepEqual((await Promise.all([searchWeb(query, model, models), searchWeb(query, model, models)])).map(r => r.answer), ["answer", "answer"]);
  const calls = fetch.mock.calls.map(call => call.arguments[0]);
  assert.deepEqual(calls, [tokenUrl, responses, responses]);
  const stored = JSON.parse(await readFile(config.authFile, "utf8"));
  assert.deepEqual(stored.other, { type: "api_key", key: "fixture-unrelated" });
  assert.deepEqual({ ...stored.openai, expires: 0 }, { ...expired, access: "fixture-rotated-access", refresh: "fixture-rotated-refresh", scopes: scope.split(" ") });
  assert.ok(stored.openai.expires > Date.now() + 3_000_000 && stored.openai.expires < Date.now() + 3_500_000);
});

test("credential read and rotated-token write failures report server storage, not sign-in", async t => {
  const { config, models: baseline } = await setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL | Request | string) => {
    assert.equal(url, tokenUrl);
    return Response.json({ access_token: "fixture-rotated-access", refresh_token: "fixture-rotated-refresh", scope, expires_in: 3600 });
  });
  await writeFile(config.authFile, "{fixture-secret malformed json");
  await assert.rejects(searchWeb({ query: "query" }, model, baseline), fails("credentialStore"));
  assert.equal(fetch.mock.callCount(), 0);
  const expired = { ...credential(), expires: 0 } as const;
  const models = createModels({ credentials: {
    read: async () => expired, list: async () => [], delete: async () => {},
    modify: async (_provider, update) => {
      const rotated = await update(expired);
      assert.equal(rotated?.type === "oauth" && rotated.access, "fixture-rotated-access");
      throw Object.assign(new Error("fixture-secret cannot write"), { code: "ENOSPC" });
    },
  } });
  models.setProvider(baseline.getProvider("openai")!);
  await assert.rejects(searchWeb({ query: "query" }, model, models), fails("credentialStore"));
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [tokenUrl]);
});

test("OAuth refresh outages are retryable without a re-login or search request", async t => {
  const { config, models } = await setup(t);
  const initial = JSON.stringify({ openai: { ...credential(), expires: 0 } });
  await writeFile(config.authFile, initial);
  for (const status of [429, 503, "reset"] as const) {
    const fetch = t.mock.method(globalThis, "fetch", async (url: URL | Request | string) => {
      assert.equal(url, tokenUrl);
      if (status === "reset") throw new TypeError("fixture-secret");
      return new Response("fixture-secret", { status });
    });
    try {
      await assert.rejects(searchWeb({ query: "query" }, model, models), fails(status === 429 ? "rate" : "refresh"));
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(await readFile(config.authFile, "utf8"), initial);
    } finally { fetch.mock.restore(); }
  }
});

test("OAuth refresh rejects redirect replay, oversized responses and invalid grants without replacing credentials", async t => {
  const { config, models } = await setup(t);
  const initial = JSON.stringify({ openai: { ...credential(), expires: 0 } });
  await writeFile(config.authFile, initial);
  let directedToAnotherHost = false;
  const attempts = [307, 308, "oversize", "scope"] as const;
  for (const attempt of attempts) {
    const fetch = t.mock.method(globalThis, "fetch", async (url: URL | Request | string, init?: RequestInit) => {
      assert.equal(url, tokenUrl);
      if (typeof attempt === "number") {
        const redirect = Response.redirect("https://other.example/", attempt);
        if (init?.redirect === "error") throw new TypeError("unexpected redirect");
        directedToAnotherHost ||= init?.redirect !== "manual";
        return redirect;
      }
      if (attempt === "oversize") return new Response("x".repeat(65_537));
      return Response.json({ access_token: "fixture-secret", refresh_token: "fixture-secret", scope: "openid", expires_in: 3600 });
    });
    try {
      await assert.rejects(searchWeb({ query: "query" }, model, models), fails(typeof attempt === "number" ? "refresh" : "auth"));
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(directedToAnotherHost, false);
      assert.equal(await readFile(config.authFile, "utf8"), initial);
    } finally {
      fetch.mock.restore();
    }
  }
});
