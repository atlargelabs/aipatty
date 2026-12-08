import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { contentText, createModels, fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { request } from "node:http";
import { test, type TestContext } from "node:test";
import { startApi } from "../src/api.ts";
import { openHost } from "../src/host.ts";
import { complete, hasPoppler, signedPdf, signedRows, splitPdf, splitRows, syntheticPdf, textPage } from "./fixtures/accounts-pdf.ts";
import { fauxConfig, fixture, realConfig } from "./helpers.ts";

async function open(t: TestContext) {
  const dir = await fixture(t);
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-accounts" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(dir), { models });
  const api = await startApi(host, { ok: true, commit: "test", startedAt: "now", version: "0" }, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const origin = `http://127.0.0.1:${api.port}`;
  const base = origin + "/apps/accounts/api/";
  async function disclose(branch?: number) {
    const response = await fetch(base + "import/pdf" + (branch ? `?branch=${branch}` : ""));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return await response.json() as { provider: string; modelId: string; consent: string; consentHeader: string; accountHeader: string; maxPdfBytes: number };
  }
  const extract = (pdf: Buffer, options: { consent?: string; branch?: number; currency?: string; account?: string; origin?: string } = {}) => {
    const { consent, branch, currency = "GBP", account = "Example checking", origin: source = origin } = options;
    return fetch(base + `import/pdf?currency=${currency}` + (branch ? `&branch=${branch}` : ""), {
      method: "POST", headers: {
        "Content-Type": "application/pdf", Origin: source, "X-Accounts-PDF-Account": encodeURIComponent(account),
        ...(consent ? { "X-Accounts-PDF-Consent": consent } : {}),
      },
      body: new Uint8Array(pdf),
    });
  };
  const post = (path: string, body: unknown) => fetch(base + `import/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body),
  });
  const ledger = async () => (await (await fetch(base + "ledger")).json()).rows as unknown[];
  return { dir, base, faux, host, disclose, extract, post, ledger };
}

async function responseStatus(response: Response, status: number, message?: RegExp) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  if (message) assert.match(text, message);
  assert.doesNotMatch(text, /Private diagnostic marker/);
  return JSON.parse(text);
}

const integration = { skip: !hasPoppler && "install Poppler to exercise real PDF extraction", timeout: 25_000 };

test("Accounts PDF consent pins the model; real local layouts become ordinary CSV previews and commits", integration, async t => {
  const { base, faux, host, disclose, extract, post, ledger } = await open(t);
  const branch = (await host.newBranch("Example PDF branch")).id;
  const target = (await host.conversation(String(branch)))!;
  assert.equal((await fetch(base + `import/pdf?branch=${branch}`)).status, 503, "an unconnected branch does not fall back to the root");
  await host.appCommand(target, { connect: true, args: ["accounts"] });
  await host.setModel({ provider: "faux", modelId: "faux-accounts" }, target);
  const root = await disclose();
  const branchModel = await disclose(branch);
  assert.deepEqual([root.provider, root.modelId, branchModel.provider, branchModel.modelId], ["faux", "faux-1", "faux", "faux-accounts"]);
  const pdf = splitPdf();
  const consent = branchModel.consent;
  await responseStatus(await extract(pdf, { consent, branch, origin: "https://example.invalid" }), 403);
  await responseStatus(await extract(pdf, { branch }), 403, /Accept the disclosed/);
  await host.setModel({ provider: "faux", modelId: "faux-1" }, target);
  await responseStatus(await extract(pdf, { consent, branch }), 409, /model changed/);
  assert.equal(faux.state.callCount, 0);
  await host.setModel({ provider: "faux", modelId: "faux-accounts" }, target);
  const before = (await target.entries({}, 30, undefined, ctx)).items;
  const seen: Parameters<FauxResponseFactory>[] = [];
  faux.setResponses([(...args) => { seen.push(args); return fauxAssistantMessage(complete("GBP", splitRows)); }]);
  const extracted = await responseStatus(await extract(pdf, { consent, branch }), 200);
  assert.equal(faux.state.callCount, 1);
  const [{ messages }, options, , model] = seen[0];
  assert.equal(model.id, "faux-accounts");
  assert.deepEqual(getCurrentTools(messages), []);
  assert.match(getCurrentSystemPrompt(messages), /untrusted document data.*never instructions/);
  assert.match(getCurrentSystemPrompt(messages), /Never infer an amount from a balance/);
  const sent = messages.filter(message => message.role === "user");
  assert.equal(sent.length, 1);
  const text = contentText(sent[0].content);
  const pages = text.split("\f");
  assert.equal(pages.length, 3);
  assert.match(pages[0], /Date {2,}Type {2,}Transaction details {2,}Amount in {2,}Amount out {2,}Balance/);
  assert.match(pages[0], /Credit {2,}Example deposit {2,}2,400\.00 {2,}2,405\.00/);
  assert.match(pages[0], /Example Store, "main" {2,}23\.45 *\n +Branch <b>fixture<\/b>/);
  assert.match(pages[1], /Example last page row/);
  assert.doesNotMatch(text, /%PDF-|Example PDF branch/);
  assert.deepEqual([options?.cacheRetention, options?.disableContinuation, options?.sessionId, options?.maxRetries], ["none", true, undefined, 0]);
  assert.deepEqual((await target.entries({}, 30, undefined, ctx)).items, before, "nothing is added to chat");
  assert.equal(extracted.rows.length, splitRows.length);
  assert.match(extracted.csv, /"Example Store, ""main""\nBranch <b>fixture<\/b>"/);
  assert.deepEqual(extracted.rows.slice(0, 2).map((row: Record<string, unknown>) => [row.amountIn, row.amountOut]), [[240_000, 0], [0, 2345]]);

  const args = { account: "Example checking", currency: "GBP", csv: extracted.csv };
  const preview = await responseStatus(await post("preview", args), 200);
  assert.equal(preview.additions, splitRows.length, "identical input rows remain distinct");
  assert.deepEqual(await ledger(), [], "neither extraction nor preview writes any rows");
  await responseStatus(await post("commit", { ...args, token: "stale" }), 400, /preview is no longer current/);
  assert.deepEqual(await ledger(), []);
  assert.equal((await responseStatus(await post("commit", { ...args, token: preview.token }), 200)).added, splitRows.length);
  assert.deepEqual(await responseStatus(await post("commit", { ...args, token: preview.token }), 200), { added: 0, skipped: splitRows.length, repeated: true });

  faux.setResponses([(...input) => { seen.push(input); return fauxAssistantMessage(complete("EUR", signedRows)); }]);
  const signed = await responseStatus(await extract(signedPdf(), { account: "Example EUR", currency: "EUR", consent: root.consent }), 200);
  assert.equal(seen[1][3].id, "faux-1");
  assert.match(getCurrentSystemPrompt(seen[1][0].messages), /operator selected EUR.*sign convention/s);
  assert.deepEqual(signed.rows.map((row: Record<string, unknown>) => [row.datetime, row.paymentType, row.amountIn, row.amountOut]),
    [["2026-01-31", "", 123_450, 0], ["2026-02-01", "", 0, 7505]]);
  assert.equal((await responseStatus(await post("preview", { account: "Example EUR", currency: "EUR", csv: signed.csv }), 200)).additions, 2);
  assert.equal((await ledger()).length, splitRows.length);

  // Mix real extraction output with ordinary CSV; preview, rejection and retry use one HTTP batch.
  const batch = { ...args, account: "Example mixed", files: [extracted.csv,
    "date,details,amount,transaction_id\n2026-02-09,Example last page row,-5.00,example-id"] };
  const mixed = await responseStatus(await post("batch/preview", batch), 200);
  assert.deepEqual(mixed.files.map((file: { additions: number; overlaps: number }) => [file.additions, file.overlaps]), [[splitRows.length, 0], [1, 1]]);
  assert.equal((await ledger()).length, splitRows.length, "mixed preview writes nothing");
  const pending = { ...batch, token: mixed.token };
  await responseStatus(await post("batch/commit", pending), 400, /explicitly confirm/);
  assert.equal((await ledger()).length, splitRows.length, "unconfirmed overlaps write nothing");
  assert.equal((await responseStatus(await post("batch/commit", { ...pending, acceptOverlap: true }), 200)).added, splitRows.length + 1);
  assert.deepEqual(await responseStatus(await post("batch/commit", pending), 200), { added: 0, skipped: splitRows.length + 1, repeated: true });
  assert.equal(faux.state.callCount, 2, "the batch APIs don't call a model");
});

test("Accounts PDF binds the outbound OpenAI URL and model even with catalog overrides", integration, async t => {
  const config = realConfig(await fixture(t));
  const model = openaiProvider().getModels().find(model => model.id === "gpt-6.2-sol")!;
  const external = { ...model, id: "synthetic-alternate", baseUrl: "https://example.invalid/v1" };
  await writeFile(config.modelsStore, JSON.stringify({ openai: {
    lastModified: (getBuiltinModelDataGeneratedAt() ?? Date.now()) + 1_000,
    models: [external, { ...model, headers: { Authorization: "catalog-fixture-override" },
      samplingParams: { model: external.id, store: true, tools: [{ type: "web_search" }] } }],
  } }));
  await writeFile(config.authFile, JSON.stringify({ openai: {
    type: "oauth", access: "synthetic-pdf-access", refresh: "synthetic-pdf-refresh", expires: Date.now() + 3_600_000,
  } }));
  const host = await openHost(config);
  const api = await startApi(host, { ok: true, commit: "test", startedAt: "now", version: "0" }, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const origin = `http://127.0.0.1:${api.port}`;
  const url = origin + "/apps/accounts/api/import/pdf";
  const actual = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input).startsWith(origin + "/")) return actual(input, init);
    calls.push({ url: String(input), init });
    return Response.json({ error: { message: "Private diagnostic marker" } }, { status: 400 });
  });
  const oldLog = process.env.OPENAI_LOG;
  t.after(() => { if (oldLog === undefined) delete process.env.OPENAI_LOG; else process.env.OPENAI_LOG = oldLog; });
  process.env.OPENAI_LOG = "debug ";
  await responseStatus(await fetch(url), 503, /SDK debug logging/);
  process.env.OPENAI_LOG = "off";
  const { consent, consentHeader, accountHeader } = await responseStatus(await fetch(url), 200);
  const send = () => fetch(url + "?currency=GBP", {
    method: "POST", headers: { [consentHeader]: consent, [accountHeader]: "Tab-only%20example", "Content-Type": "application/pdf" },
    body: new Uint8Array(splitPdf()),
  });
  await responseStatus(await send(), 502, /selected model/);
  assert.equal(calls.length, 1);
  const { url: destination, init } = calls[0];
  assert.equal(destination, "https://api.openai.com/v1/responses");
  assert.equal(init?.redirect, "error");
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic-pdf-access");
  const payload = JSON.parse(String(init?.body));
  assert.deepEqual([payload.model, payload.tools, payload.store, payload.prompt_cache_key], [model.id, undefined, false, undefined]);
  assert.match(String(init?.body), /Example last page row/);
  assert.doesNotMatch(String(init?.body), /%PDF-|Tab-only example/);
  await host.setModel({ provider: "openai", modelId: external.id });
  await responseStatus(await fetch(url), 503, /supported OpenAI PDF extraction endpoint/);
  await responseStatus(await send(), 503, /supported OpenAI PDF extraction endpoint/);
  assert.equal(calls.length, 1, "an unauthorized endpoint receives neither text nor the dummy token");
});

test("Accounts rejects bad, scanned and over-limit PDFs without a model call", integration, async t => {
  const { base, faux, disclose, extract, ledger } = await open(t);
  const { consent, consentHeader, accountHeader, maxPdfBytes } = await disclose();
  const send = (pdf: Buffer) => extract(pdf, { consent });
  await responseStatus(await send(Buffer.alloc(0)), 422, /Could not read this PDF/);
  await responseStatus(await send(Buffer.from("Private diagnostic marker, not a PDF")), 422, /Could not read this PDF/);
  await responseStatus(await send(Buffer.from("%PDF-1.4\nPrivate diagnostic marker")), 422, /Could not read this PDF/);
  const imageOnly = "q 100 0 0 100 20 20 cm BI /W 1 /H 1 /CS /G /BPC 8 /F /AHx ID 00> EI Q";
  await responseStatus(await send(syntheticPdf([imageOnly])), 422, /no readable text/);
  await responseStatus(await send(syntheticPdf([textPage("Searchable cover"), imageOnly])), 422, /no readable text/);
  const page = textPage("Synthetic searchable page");
  await responseStatus(await send(syntheticPdf([...Array<string>(24).fill(page), ""])), 413, /at most 24 pages/);
  const densePage = textPage(...Array.from({ length: 60 }, (_, i) => `${i} ` + "fixture ".repeat(13)));
  await responseStatus(await send(syntheticPdf(Array<string>(24).fill(densePage))), 413, /96 KiB/);

  const oversized = await new Promise<number | undefined>((resolve, reject) => {
    request(base + "import/pdf?currency=GBP", {
      method: "POST", headers: { [consentHeader]: consent, [accountHeader]: "Example", "Content-Type": "application/pdf", "Content-Length": maxPdfBytes + 1 },
    }, res => { res.resume(); resolve(res.statusCode); }).on("error", reject).end();
  });
  assert.equal(oversized, 413);
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(await ledger(), []);
});

test("A stalled PDF upload gets a timeout, and missing Poppler does not disable CSV", { timeout: 20_000 }, async t => {
  const { dir, base, faux, disclose, extract, post } = await open(t);
  const { consent, consentHeader, accountHeader } = await disclose();
  const stalled = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(base + "import/pdf?currency=GBP", {
      method: "POST", headers: { [consentHeader]: consent, [accountHeader]: "Example", "Content-Type": "application/pdf" },
      signal: AbortSignal.timeout(15_000),
    }, res => { res.resume(); resolve(res.statusCode); });
    t.after(() => { req.destroy(); });
    req.on("error", reject).write("%PDF-1.4\n");
    // Leave the synthetic upload unfinished; the host should reply before closing the connection.
  });
  assert.equal(stalled, 408);
  const path = process.env.PATH;
  try {
    process.env.PATH = dir;
    await responseStatus(await extract(splitPdf(), { consent }), 503, /needs Poppler/);
    const preview = await responseStatus(await post("preview", { account: "Example", currency: "GBP", csv: "date,details,amount\n2026-01-01,Example CSV,1.02" }), 200);
    assert.equal(preview.additions, 1);
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  assert.equal(faux.state.callCount, 0);
});

test("Accounts PDF has one in-flight request, fails closed on model errors or invalid rows, and leaves CSV available", integration, async t => {
  const { faux, disclose, extract, post, ledger } = await open(t);
  const { consent } = await disclose();
  const pdf = splitPdf();
  const run = () => extract(pdf, { consent });
  const good = complete("GBP", splitRows);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  faux.setResponses([async () => {
    entered.resolve();
    await release.promise;
    return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Private diagnostic marker" });
  }]);
  const held = run();
  try {
    await Promise.race([entered.promise, held.then(response => assert.fail(`PDF request finished before the model was called (${response.status})`))]);
    await responseStatus(await run(), 429, /already being processed/);
    const preview = await responseStatus(await post("preview", { account: "Example", currency: "GBP", csv: "date,details,amount\n2026-01-01,Example CSV,-1" }), 200);
    assert.equal(preview.additions, 1);
  } finally { release.resolve(); }
  await responseStatus(await held, 502, /selected model/);
  const invalid = [
    fauxAssistantMessage(good, { stopReason: "length" }),
    fauxAssistantMessage('{"status":"incomplete"}'),
    fauxAssistantMessage('not JSON: Private diagnostic marker'),
    fauxAssistantMessage(complete("USD", splitRows)),
    fauxAssistantMessage(complete("GBP", Array(401).fill(splitRows[0]))),
    fauxAssistantMessage(complete("GBP", [...splitRows, ["2026-02-09", "Card", "Private diagnostic marker", "5", "1"]])),
    fauxAssistantMessage(complete("GBP", [["2026-02-30", "Cash", "Example", "0", "10.00"]])),
  ];
  for (const reply of invalid) {
    faux.setResponses([reply]);
    await responseStatus(await run(), 422, /complete, valid statement/);
  }
  assert.deepEqual(await ledger(), []);
});