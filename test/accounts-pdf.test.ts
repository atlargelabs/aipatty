import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { contentText, createModels, fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startApi } from "../src/api.ts";
import type { AppChat } from "../src/apps/app.ts";
import { parseCsv, type StatementRow } from "../src/apps/accounts/csv.ts";
import { parseGroupedStatement } from "../src/apps/accounts/grouped-statement.ts";
import { accountsApp } from "../src/apps/accounts/index.ts";
import { pdfImport } from "../src/apps/accounts/pdf.ts";
import { openHost } from "../src/host.ts";
import { groupedClosing, groupedExpected, groupedOpening, groupedPdf, structuredGroupedPdf, type Damage } from "./fixtures/accounts-grouped-pdf.ts";
import { complete, hasPoppler, signedPdf, signedRows, splitPdf, splitRows, syntheticPdf, textPage } from "./fixtures/accounts-pdf.ts";
import { fauxConfig, fixture, realConfig, until } from "./helpers.ts";

function controlledDeadlines() {
  let next: { match: (ms: number) => boolean; resolve: (controller: AbortController) => void } | undefined;
  return {
    capture(match: (ms: number) => boolean) {
      assert.equal(next, undefined, "consume the previous timer first");
      const { promise, resolve } = Promise.withResolvers<AbortController>();
      next = { match, resolve };
      return promise;
    },
    after(ms: number) {
      if (!next?.match(ms)) return AbortSignal.timeout(ms);
      const controller = new AbortController();
      next.resolve(controller);
      next = undefined;
      return controller.signal;
    },
  };
}

async function open(t: TestContext, deadlines?: ReturnType<typeof controlledDeadlines>, wrapModel?: (model: AppChat["model"]) => AppChat["model"]) {
  const dir = await fixture(t);
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-accounts" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(dir), {
    models, ...(deadlines && { apps: [{
      ...accountsApp,
      open(context) {
        const app = accountsApp.open(context);
        const chat = { ...context.chat, model: wrapModel?.(context.chat.model) ?? context.chat.model };
        // Use a known GBP test account for deadline control; other routes still use the real fixture store.
        const pdf = pdfImport(chat, () => ({ selectedCurrency: "GBP" }), deadlines.after);
        return { ...app, handle: (req, res, path) => path === "/api/import/pdf"
          ? pdf(req, res, new URL(req.url!, "http://localhost").searchParams)
          : app.handle(req, res, path) };
      },
    }] }),
  });
  const api = await startApi(host, { ok: true, commit: "test", startedAt: "now", version: "0" }, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const origin = `http://127.0.0.1:${api.port}`;
  const base = origin + "/apps/accounts/api/";
  async function disclose(branch?: number) {
    const response = await fetch(base + "import/pdf" + (branch ? `?branch=${branch}` : ""));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return await response.json() as { provider: string; modelId: string; consent: string; consentHeader: string; accountHeader: string; maxPdfBytes: number; timeoutMs: number };
  }
  const extract = (pdf: Buffer, options: { consent?: string; branch?: number; currency?: string; account?: string; origin?: string; signal?: AbortSignal } = {}) => {
    const { consent, branch, currency = "GBP", account = "Example checking", origin: source = origin, signal } = options;
    return fetch(base + `import/pdf?currency=${currency}` + (branch ? `&branch=${branch}` : ""), {
      method: "POST", headers: {
        "Content-Type": "application/pdf", Origin: source, "X-Accounts-PDF-Account": encodeURIComponent(account),
        ...(consent ? { "X-Accounts-PDF-Consent": consent } : {}),
      },
      body: new Uint8Array(pdf), signal,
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
  assert.equal(root.timeoutMs, 300_000, "the disclosed budget is per PDF");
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
  assert.match(getCurrentSystemPrompt(messages), /blank date inherits.*continuation page/);
  assert.match(getCurrentSystemPrompt(messages), /amount may be printed on a later line/);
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
  assert.deepEqual([options?.timeoutMs, options?.cacheRetention, options?.disableContinuation, options?.sessionId, options?.maxRetries],
    [300_000, "none", true, undefined, 0]);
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

const groupedText = (pdf: Buffer) => execFileSync("pdftotext", ["-layout", "-enc", "UTF-8", "-", "-"], {
  input: pdf, encoding: "utf-8", timeout: 5_000,
});

test("Accounts grouped parser rejects contextual denomination codes and unexpected control characters", integration, () => {
  const text = groupedText(groupedPdf());
  assert.ok(text.includes("\n") && text.endsWith("\f") && parseGroupedStatement(text, "GBP"));
  for (const note of ["All transactions in usd unless otherwise noted", "Amounts are quoted in usd unless otherwise noted",
    "Transactions in cad apply here", "Payments in nzd will be indicated separately", "All transactions in xau where indicated",
    "All transactions settled in usd unless otherwise noted", "These records are maintained in usd for reporting",
    "All transactions use usd for settlement", "All transactions use rub for settlement",
    "All transactions in BTC unless otherwise noted", "All transactions in btc unless otherwise noted",
    "All transactions in USDT unless otherwise noted", "All transactions in usdt unless otherwise noted",
    "Transactions in usdt", "Current Account - USDT", "Current Account - usdt unless otherwise noted",
    "Transactions in zqx", "Basic Current Account — qvzx", "Payments (in cad)", "Debits in [rub]",
    "Peso Savings Account", "Dirham Current Account", "Peso Checking Account — Overview", "Peso Business Account",
    "Rub Business Account", "Cad Business Account Summary", "DAI Current Account Summary", "DAI Business Account Overview", "Cad only",
    "All payments\nare\nin pesos",
    "Cad Savings Account — Domestic", "Transactions in bitcoin",
    "All transactions in\n    btc unless otherwise noted",
    "All transactions in\nusd unless otherwise noted", "All transactions in\n\n    usd unless otherwise noted",
    "These are quoted\nin usd unless otherwise noted"]) {
    assert.ok(parseGroupedStatement(`${note}\n${text}`, "GBP") === undefined, note);
  }
  assert.ok(parseGroupedStatement(`Basic Current Account\nAll account holders may view this statement.\nUse the contact form in all cases.\nTry the help desk; ask for Bob.\nPayments (in GBP)\n${text}`, "GBP"));
  assert.ok(parseGroupedStatement(`Use the contact form in\n    all cases.\n${text}`, "GBP"));
  const controls = [0xfffd, 0x0b, 0x200b, ...Array.from({ length: 9 }, (_, i) => i),
    ...Array.from({ length: 18 }, (_, i) => i + 0x0e), ...Array.from({ length: 33 }, (_, i) => i + 0x7f)];
  for (const code of controls) {
    assert.equal(parseGroupedStatement(`Synthetic${String.fromCodePoint(code)} note\n${text}`, "GBP"), undefined, `U+${code.toString(16)}`);
  }
  assert.ok(parseGroupedStatement(`All transactions in\u0085usd unless otherwise noted\n${text}`, "GBP") === undefined);
});

test("Accounts recognizes reconciled grouped PDFs with a structured envelope", integration, () => {
  const reference = parseGroupedStatement(groupedText(groupedPdf()), "GBP");
  assert.equal(reference?.rows.length, 160);
  for (const [redacted, rates] of [[false, true], [true, false]]) {
    const printed = groupedText(structuredGroupedPdf(redacted, rates));
    assert.deepEqual(parseGroupedStatement(printed, "GBP"), reference, "the envelope does not change any transaction");
    const withPostcode = printed.replace(/Registered office: 42 Example Approach$/mu, "42 Example Approach, ZY1 9ZZ");
    assert.notEqual(withPostcode, printed);
    assert.deepEqual(parseGroupedStatement(withPostcode, "GBP"), reference);
    const withOrdinaryProse = printed.replace("Use them to find what was paid in and paid out.", "You can find payments in the app.");
    assert.notEqual(withOrdinaryProse, printed);
    assert.deepEqual(parseGroupedStatement(withOrdinaryProse, "GBP"), reference);
    const town = "Exampleton ZY1 9ZZ";
    const withShortTown = printed.replace(town, "Cobb ZY1 9ZZ".padEnd(town.length));
    assert.notEqual(withShortTown, printed);
    assert.deepEqual(parseGroupedStatement(withShortTown, "GBP"), reference);
  }
});

test("Accounts declines ambiguous structured envelopes, even when the table reconciles", integration, () => {
  const printed = groupedText(structuredGroupedPdf());
  const replacements: [string, string | RegExp, string][] = [
    ["unverified summary", /^.*Payments In +[\d,.]+$/mu, ""],
    ["summary total mismatch", /(?<slot>Opening Balance +)[\d,.]+/u, "$<slot>7,000.00"],
    ["misaligned summary amount", /(Overdraft Limit +)(0\.00)/u, "$1       $2"],
    ["unverified overdraft denomination", /(Overdraft Limit +0\.00)/u, "$1 usd"],
    ["unfamiliar right-hand metadata", "Branch Identifier Code", "Other Identifier"],
    ["misplaced caption value", /^ +ZZZZGB2L$/mu, "ZZZZGB2L"],
    ["malformed caption value", "ZZZZGB2L", "ZZZZUSDXX"],
    ["IBAN versus identity strip", "GB00 ZZZZ 0000 0000 0000 17", "GB00 ZZZZ 0000 0000 0000 18"],
    ["account number changed", /00000017( +32)$/mu, "00000024$1"],
    ["sort code changed", /00-00-00( +00000017 +32)$/mu, "00-00-24$1"],
    ["skipped sheet ordinal", /(?<slot>00000017 +)33$/mu, "$<slot>36"],
    ["missing identity strip", /^ *Account Name.*\n.*00000017 +32$/mu, ""],
    ["wrong page count", "Page 5 of 5", "Page 5 of 6"],
    ["wrong page ordinal", "Page 3 of 5", "Page 4 of 5"],
    ["page omitted from numbering", /^.*Page 3 of 5.*$/mu, ""],
    ["duplicate page label", "Page 4 of 5", "Page 4 of 5\nPage 4 of 5"],
    ["unexpected printed sheet count", "Synthetic checking statement", "Sheet 1 of 2"],
    ["unexpected prefixed sheet count", "Synthetic checking statement", "Statement Sheet No. 7 of 9"],
    ["payment-like page companion", /Registered office: 42 Example Approach( +Page 5 of 5)/u, "Wire Sample payment 635$1"],
    ["wrapped denomination in page companion", /Registered office: 42 Example Approach( +Page 5 of 5)/u,
      "All transactions in\nrub unless otherwise noted$1"],
    ["table captions in prose columns", "Use them to find what was paid in and paid out.", "Paid in"],
    ["dated transaction in prose", "Rates may change on 6 May 2027.", "6 May 2027 TFR Synthetic payment"],
    ["aligned transaction in prose", "Use them to find what was paid in and paid out.", "Wire    Sample payment    6.35"],
    ["bare amount in prose", "Use them to find what was paid in and paid out.", "Wire Sample payment 635"],
    ["Unicode amount in prose", "Use them to find what was paid in and paid out.", "Wire Sample payment ６３５"],
    ["unexpected page label in prose", "Rates may change on 6 May 2027.", "Page 7 of 5"],
    ["foreign metadata unit", "Synthetic checking statement", "All transactions in usd unless noted"],
    ["foreign brochure unit", "Use them to find what was paid in and paid out.", "All transactions in usd unless noted"],
    ["wrapped brochure unit", "See page 5 for a guide to interest and payments.", "All transactions in\nusd unless otherwise noted"],
    ["split brochure unit", /Rates may change on 6 May 2027\.( +)Use them to find what was paid in and paid out\./u,
      "All transactions in".padEnd("Rates may change on 6 May 2027.".length) + "$1usd unless noted"],
    ["currency amount in rates", "17.25%", "17.25"],
    ["bare percentage in prose", "Use them to find what was paid in and paid out.", "Rate of 17.25%"],
  ];
  for (const [name, from, to] of replacements) {
    const altered = printed.replace(from, to);
    assert.notEqual(altered, printed, name);
    assert.ok(parseGroupedStatement(altered, "GBP") === undefined, name);
  }
  for (const [first, last] of [["All transactions in", "rub for this period"], ["All payments", "are in pesos"]]) {
    const splitNote = printed.replace(/^(Fixture Holder +)(Opening Balance.*)\n(42 Example Approach +)(Payments In.*)\n(Exampleton ZY1 9ZZ +)(Payments Out.*)$/mu,
      (_, left1: string, right1: string, left2: string, right2: string, left3: string, right3: string) =>
        [first.padEnd(left1.length) + right1, " ".repeat(left2.length) + right2, last.padEnd(left3.length) + right3].join("\n"));
    assert.notEqual(splitNote, printed);
    assert.ok(parseGroupedStatement(splitNote, "GBP") === undefined, "an unfinished unit declaration cannot cross summary-only rows");
  }
  const legacy = groupedText(groupedPdf());
  for (const amount of ["635", "６３５"]) {
    assert.ok(parseGroupedStatement(legacy.replace("Use the contact form in all cases.", `Wire Sample payment ${amount}`), "GBP") === undefined);
  }
  const movedLabel = printed.replace(/^.*Page 1 of 5$/mu, "");
  assert.ok(parseGroupedStatement(`Page 1 of 5    Statement date: 11 Feb 2027\n${movedLabel}`, "GBP"));
  assert.ok(parseGroupedStatement(`Wire Sample payment 635    Page 1 of 5\n${movedLabel}`, "GBP") === undefined);
  const [, , , , infoPage] = printed.split("\f");
  assert.equal(parseGroupedStatement(printed.slice(0, -infoPage.length - 1), "GBP"), undefined, "missing printed page");
  assert.equal(parseGroupedStatement(`${printed}${infoPage}\f`, "GBP"), undefined, "extra page");
});

test("Accounts extracts all 160 grouped PDF transactions locally and previews the CSV without writes", integration, async t => {
  const pdf = structuredGroupedPdf();
  const text = groupedText(pdf);
  assert.equal(parseGroupedStatement(text, "EUR"), undefined);
  const statement = parseGroupedStatement(text, "GBP");
  assert.ok(statement, "the local parser recognizes the Poppler layout");
  assert.equal(statement.rows.length, 160);
  assert.equal(statement.openingMinor, BigInt(groupedOpening));
  assert.equal(statement.closingMinor, BigInt(groupedClosing));
  assert.equal(statement.rows.reduce((total, [, , , incoming, out]) => total +
    BigInt(incoming.replace(".", "")) - BigInt(out.replace(".", "")), statement.openingMinor), statement.closingMinor);

  const { faux, host, disclose, extract, post, ledger } = await open(t);
  const branch = (await host.newBranch("Synthetic local PDF preview")).id;
  const target = (await host.conversation(String(branch)))!;
  await host.appCommand(target, { connect: true, args: ["accounts"] });
  const { consent } = await disclose(branch);
  await responseStatus(await extract(pdf, { branch }), 403, /Accept the disclosed/);
  await host.setModel({ provider: "faux", modelId: "faux-accounts" }, target);
  await responseStatus(await extract(pdf, { consent, branch }), 409, /model changed/);
  const pinned = await disclose(branch);
  const before = (await target.entries({}, 30, undefined, ctx)).items;
  const response = await extract(pdf, { consent: pinned.consent, branch });
  assert.equal(response.headers.get("cache-control"), "no-store");
  const extracted = await responseStatus(response, 200);
  const fields = (rows: StatementRow[]) => rows.map(({ datetime, day, paymentType, details, amountIn, amountOut, sourceId, statementTime }) => {
    assert.equal(day, datetime);
    assert.equal(statementTime, null);
    assert.equal(sourceId, null);
    return { date: day, paymentType, details, amountIn, amountOut };
  });
  assert.deepEqual(fields(extracted.rows), groupedExpected);
  assert.deepEqual(fields(parseCsv(extracted.csv, "GBP").rows), groupedExpected);
  const preview = await responseStatus(await post("batch/preview", { account: "Example checking", currency: "GBP", files: [extracted.csv] }), 200);
  assert.equal(preview.files[0].additions, 160, "identical transactions are not collapsed");
  assert.equal(preview.files[0].invalid, 0);
  assert.ok(preview.token);
  assert.deepEqual(await ledger(), []);
  assert.deepEqual((await target.entries({}, 30, undefined, ctx)).items, before);
  assert.equal(faux.state.callCount, 0);
});

test("Accounts imports all transactions in HSBC_Example_Statement.pdf without a model", integration, async t => {
  const [pdf, expectedCsv] = await Promise.all([
    readFile(new URL("./fixtures/HSBC_Example_Statement.pdf", import.meta.url)),
    readFile(new URL("./fixtures/HSBC_Example_Statement.csv", import.meta.url), "utf8"),
  ]);
  // The companion CSV was checked against the PDF independently of the app's extractor.
  const expected = parseCsv(expectedCsv, "GBP");
  assert.equal(expected.invalid, 0);
  assert.equal(expected.rows.length, 160);
  const fields = (rows: StatementRow[]) => rows.map(({ datetime, paymentType, details, amountIn, amountOut }) =>
    ({ datetime, paymentType, details, amountIn, amountOut }));
  const expectedFields = fields(expected.rows).map(row => ({ ...row, details: row.details.replaceAll(" / ", "\n") }));

  const { faux, disclose, extract, ledger } = await open(t);
  const { consent } = await disclose();
  const response = await extract(pdf, { consent });
  assert.equal(faux.state.callCount, 0, "the example PDF should be handled by the local parser");
  const extracted = await responseStatus(response, 200);
  assert.deepEqual(fields(extracted.rows), expectedFields);
  assert.deepEqual(fields(parseCsv(extracted.csv, "GBP").rows), expectedFields);
  assert.deepEqual(await ledger(), []);
});

test("Accounts refuses uncertain grouped layouts locally and only calls the consented fallback once", integration, async t => {
  const { faux, disclose, extract, ledger } = await open(t);
  const { consent } = await disclose();
  const fallback = [splitRows[0]];
  const damages: Damage[] = ["opening", "closing", "checkpoint", "amount column", "amountless type", "orphan", "preamble orphan",
    "preamble orphan from previous page", "info row", "info continuation", "no heading", "currency code", "currency name",
    "amount currency", "amount label", "plural currency", "detached currency", "detached currency name", "detached currency label",
    "detached currency amount", "currency beside identifier", "unrecognized denomination", "unrecognized currency prefix",
    "standalone currency alias", "pence scale", "pence prose", "parenthesized unit", "transaction denomination", "info currency",
    "account number", "sort code", "date",
    "summary", "page number", "slash page label", "split page label", "truncated footer",
    "truncated carry", "missing start"];
  for (const [i, damage] of damages.entries()) {
    const pdf = groupedPdf(damage);
    assert.equal(parseGroupedStatement(groupedText(pdf), "GBP"), undefined, damage);
    faux.setResponses([() => fauxAssistantMessage(complete("GBP", fallback))]);
    const response = await responseStatus(await extract(pdf, { consent }), 200);
    assert.equal(response.rows.length, 1, damage);
    assert.equal(response.rows[0].details, fallback[0][2], damage);
    assert.equal(faux.state.callCount, i + 1, damage);
  }
  assert.deepEqual(await ledger(), []);
});

test("Accounts rejects a reconciled PDF that fails CSV validation without asking a model to override the rules", integration, async t => {
  const { faux, disclose, extract, ledger } = await open(t);
  const { consent } = await disclose();
  const pdf = groupedPdf("csv details");
  const local = parseGroupedStatement(groupedText(pdf), "GBP");
  assert.equal(local?.rows.length, 160);
  assert.ok(local.rows[92][2].length > 1_000);
  await responseStatus(await extract(pdf, { consent }), 422, /PDF result validation .*CSV import rules/);
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(await ledger(), []);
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
  let oversized = false;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input).startsWith(origin + "/")) return actual(input, init);
    calls.push({ url: String(input), init });
    if (oversized) return new Response(new Uint8Array(12 * 1024 * 1024 + 1), { headers: { "Content-Type": "text/event-stream" } });
    return Response.json({ error: { message: "Private diagnostic marker: SDK timeout" } }, { status: 400 });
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
  assert.doesNotMatch(String(init?.body), /%PDF-|Tab-only example|timeout/i);
  oversized = true;
  await responseStatus(await send(), 422, /PDF result validation .*12 MiB response stream/);
  assert.equal(calls.length, 2, "each attempt makes at most one provider request");
  await host.setModel({ provider: "openai", modelId: external.id });
  await responseStatus(await fetch(url), 503, /supported OpenAI PDF extraction endpoint/);
  await responseStatus(await send(), 503, /supported OpenAI PDF extraction endpoint/);
  assert.equal(calls.length, 2, "an unauthorized endpoint receives neither text nor the dummy token");
});

test("Accounts rejects bad, scanned and over-limit PDFs without a model call", integration, async t => {
  const { base, faux, disclose, extract, ledger } = await open(t);
  const { consent, consentHeader, accountHeader, maxPdfBytes } = await disclose();
  const send = (pdf: Buffer) => extract(pdf, { consent });
  await responseStatus(await send(Buffer.alloc(0)), 422, /Local PDF-to-text conversion .*supported PDF header/);
  await responseStatus(await send(Buffer.from("Private diagnostic marker, not a PDF")), 422, /supported PDF header/);
  await responseStatus(await send(Buffer.from("%PDF-1.4\nPrivate diagnostic marker")), 422, /Local PDF-to-text conversion .*could not read this PDF.*without a password/);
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

test("Accounts distinguishes idle and total PDF upload timeouts; missing Poppler does not disable CSV", { timeout: 25_000 }, async t => {
  const deadlines = controlledDeadlines();
  const { dir, base, faux, disclose, extract, post, ledger } = await open(t, deadlines);
  const { consent, consentHeader, accountHeader } = await disclose();
  const stall = () => new Promise<Response>((resolve, reject) => {
    const req = request(base + "import/pdf?currency=GBP", {
      method: "POST", headers: { [consentHeader]: consent, [accountHeader]: "Example", "Content-Type": "application/pdf" },
      signal: AbortSignal.timeout(20_000),
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk)).on("error", reject).on("end", () => {
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode }));
      });
    });
    t.after(() => { req.destroy(); });
    req.on("error", reject).write("%PDF-1.4\n");
    // Leave the synthetic upload unfinished; the host should reply before closing the connection.
  });
  await responseStatus(await stall(), 408, /PDF upload .*no data arrived for 10 seconds/);
  const total = deadlines.capture(ms => ms === 45_000);
  const held = stall();
  (await Promise.race([total, held.then(res => assert.fail(`Upload ended early (${res.status})`))])).abort();
  await responseStatus(await held, 408, /PDF upload .*upload took more than 45 seconds/);
  const path = process.env.PATH;
  try {
    process.env.PATH = dir;
    await responseStatus(await extract(splitPdf(), { consent }), 503, /Local PDF-to-text conversion .*Poppler \(pdftotext\) is missing/);
    const preview = await responseStatus(await post("preview", { account: "Example", currency: "GBP", csv: "date,details,amount\n2026-01-01,Example CSV,1.02" }), 200);
    assert.equal(preview.additions, 1);
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(await ledger(), []);
});

const perPdfTimer = (ms: number) => ms > 299_000 && ms <= 300_000;

test("Accounts identifies the Poppler guard versus the shared deadline during local conversion", { timeout: 25_000 }, async t => {
  const deadlines = controlledDeadlines();
  const { dir, faux, disclose, extract, ledger } = await open(t, deadlines);
  const { consent } = await disclose();
  const pdf = splitPdf();
  const marker = join(dir, "parser-pid");
  await writeFile(join(dir, "pdftotext"), `#!/bin/sh\necho 'Private diagnostic marker' >&2\necho "$$" > ${JSON.stringify(marker)}\nexec /bin/sleep 60\n`, { mode: 0o700 });
  const path = process.env.PATH;
  try {
    process.env.PATH = dir;
    // Test timers are fired only once the synthetic process has actually been reached.
    for (const [match, message] of [
      [perPdfTimer, /Local PDF-to-text conversion .*the 5-minute per-PDF deadline expired/],
      [(ms: number) => ms === 5_000, /Local PDF-to-text conversion .*Poppler did not finish within 5 seconds/],
    ] as const) {
      const deadline = deadlines.capture(match);
      const held = extract(pdf, { consent });
      const pid = await until(async () => {
        try { return Number(await readFile(marker, "utf-8")); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
      }, value => value > 1);
      (await deadline).abort();
      await responseStatus(await held, 504, message);
      await until(() => {
        try { process.kill(pid, 0); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
      });
      await unlink(marker);
    }
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(await ledger(), []);
});

test("Accounts bounds disclosure, attributes the POST deadline to lookup or model response, and cancels on disconnect", integration, async t => {
  const deadlines = controlledDeadlines();
  let onLookup: (() => Promise<void>) | undefined;
  const { base, faux, disclose, extract, ledger } = await open(t, deadlines, model => async branch => {
    await onLookup?.();
    return model(branch);
  });
  const { consent } = await disclose();
  onLookup = async () => { throw new Error("Private diagnostic marker"); };
  await responseStatus(await fetch(base + "import/pdf"), 503, /PDF model disclosure .*could not check the selected model/);
  const run = (signal?: AbortSignal) => extract(splitPdf(), { consent, signal });
  await responseStatus(await run(), 503, /PDF model lookup .*could not check the selected model/);

  for (const method of ["GET", "POST"] as const) {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onLookup = () => { started.resolve(); return release.promise; };
    const timer = deadlines.capture(method === "GET" ? ms => ms === 5_000 : perPdfTimer);
    const held = method === "GET" ? fetch(base + "import/pdf") : run();
    try {
      await Promise.race([started.promise, held.then(res => assert.fail(`Model lookup ended early (${res.status})`))]);
      (await timer).abort();
      await responseStatus(await held, 504, method === "GET"
        ? /PDF model disclosure .*took more than 5 seconds/
        : /PDF model lookup .*the 5-minute per-PDF deadline expired/);
    } finally { release.resolve(); }
  }
  assert.equal(faux.state.callCount, 0, "an expired lookup must not later start extraction");

  onLookup = undefined;
  for (const stop of ["deadline", "disconnect"]) {
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    faux.setResponses([async (_, options) => {
      started.resolve(options!.signal!);
      await release.promise;
      return fauxAssistantMessage(complete("GBP", splitRows));
    }]);
    const timer = deadlines.capture(perPdfTimer);
    const client = new AbortController();
    const held = run(client.signal);
    try {
      const modelSignal = await Promise.race([started.promise, held.then(res => assert.fail(`Model response ended early (${res.status})`))]);
      await responseStatus(await run(), 429, /already being processed/);
      assert.equal(modelSignal.aborted, false);
      const deadline = await timer;
      if (stop === "deadline") {
        deadline.abort();
        await responseStatus(await held, 504, /Waiting for PDF model response .*the 5-minute per-PDF deadline expired/);
      } else {
        client.abort();
        await assert.rejects(held, { name: "AbortError" });
        await until(() => modelSignal.aborted);
        assert.equal(deadline.signal.aborted, false, "disconnect cancels without waiting for the server deadline");
      }
      assert.equal(modelSignal.aborted, true, `${stop} cancels the provider wait`);
    } finally { release.resolve(); }
    faux.setResponses([fauxAssistantMessage(complete("GBP", splitRows))]);
    await responseStatus(await run(), 200);
  }
  assert.equal(faux.state.callCount, 4, "no retries or model switches, and timeout or disconnect frees the slot");
  assert.deepEqual(await ledger(), [], "neither timeouts nor a successful preview write to the ledger");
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
  await responseStatus(await held, 502, /Waiting for PDF model response .*selected model request failed/);
  const invalid = [
    [fauxAssistantMessage(good, { stopReason: "length" }), /stopped at its output limit/],
    [fauxAssistantMessage('{"status":"incomplete"}'), /did not return a complete set/],
    [fauxAssistantMessage('not JSON: Private diagnostic marker'), /invalid transaction data/],
    [fauxAssistantMessage(complete("USD", splitRows)), /invalid transaction data/],
    [fauxAssistantMessage(complete("GBP", Array(401).fill(splitRows[0]))), /exceeded 400 transactions/],
    [fauxAssistantMessage(complete("GBP", [...splitRows, ["2026-02-09", "Card", "Private diagnostic marker", "5", "1"]])), /invalid transaction data/],
    [fauxAssistantMessage(complete("GBP", [["2026-02-30", "Cash", "Example", "0", "10.00"]])), /invalid transaction data/],
    [fauxAssistantMessage("Private diagnostic marker".padEnd(161 * 1024, "x")), /exceeded 160 KiB/],
  ] as const;
  for (const [reply, message] of invalid) {
    faux.setResponses([reply]);
    const failure = await responseStatus(await run(), 422, /PDF result validation/);
    assert.match(failure.error, message);
  }
  assert.deepEqual(await ledger(), []);
});