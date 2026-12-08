import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { SubmissionId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { once } from "node:events";
import { link, mkdir, open, readFile, readdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { startApi } from "../src/api.ts";
import { openHost, type AgentHost } from "../src/host.ts";
import { messageText, type ConversationPage } from "../src/protocol.ts";
import { attachmentHeader, attachmentLimits, attachmentNameHeader, entryAttachments, type Attachment } from "../src/web/shared.ts";
import { fauxConfig, fixture, until } from "./helpers.ts";

const health = { ok: true as const, commit: "synthetic", startedAt: "now", version: "0" };
const marked = { [attachmentHeader]: "1" };
const rawHeaders = (name: string) => ({ ...marked, "Content-Type": "application/octet-stream", [attachmentNameHeader]: encodeURIComponent(name) });

async function start(t: TestContext, dir: string, options?: Parameters<typeof openHost>[1], onUpgrade?: () => Promise<void>) {
  const host = await openHost(fauxConfig(dir), options);
  const api = await startApi(host, health, 0, { onUpgrade });
  const base = `http://127.0.0.1:${api.port}`;
  const route = (branch: string | number = "root", suffix = "") => `${base}/api/conversations/${branch}${suffix}`;
  const stage = (name: string, body: BodyInit, branch?: number, headers?: Record<string, string>) => fetch(route(branch, "/attachments"), {
    method: "POST", body, headers: { ...rawHeaders(name), ...headers },
  });
  const send = (body: Record<string, unknown>, branch?: number) => fetch(route(branch, "/messages"), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const get = (entry: number, token: string, branch?: number, headers: Record<string, string> = marked) =>
    fetch(route(branch, `/attachments/${entry}/${token}`), { headers });
  const remove = (token: string, branch?: number) => fetch(route(branch, `/attachments/${token}`), { method: "DELETE", headers: marked });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => { await api.close(); await host.close(); })();
  t.after(close);
  return { host, base, route, stage, send, get, remove, close };
}

async function json<T>(response: Response, status: number): Promise<T> {
  const value = await response.json();
  assert.equal(response.status, status, JSON.stringify(value));
  return value as T;
}

const staged = (response: Response) => json<Attachment>(response, 201);
const sent = (response: Response) => json<{ submissionId: SubmissionId }>(response, 202);
const wait = async (host: AgentHost, id: SubmissionId) => (await host.harness.submission(id, ctx))!.wait(ctx);
const savedStage = (dir: string, id: string) => join(dir, "uploads", ".tmp", id);
const savedFile = (dir: string, entry: number, id: string) => join(dir, "uploads", String(entry), id);

function scripted(...steps: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0]) {
  const faux = fauxProvider({ tokensPerSecond: 800 });
  faux.setResponses(steps);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models };
}

test("attachment admission, actual agent file access, private downloads, and inherited history survive a restart", { timeout: 25_000 }, async t => {
  const dir = await fixture(t);
  const name = `résumé & 'draft' <v1>.csv`;
  const bytes = "metric,count\nexample,7\n";
  const synth = scripted(fauxAssistantMessage("Seed received"), ({ messages }) => {
    const user = messages.findLast(message => message.role === "user")!;
    assert.equal(messageText(user), "[File-only message]");
    const system = messages[0];
    const prompt = system.role === "system" ? system.sections?.["message-attachments"] ?? "" : "";
    assert.doesNotMatch(prompt, /résumé|metric,count|\/uploads\//);
    const entry = Number(/entry IDs: (\d+)/.exec(prompt)?.[1]);
    assert.ok(entry > 0, "the provider has the real entry ID before the agent needs it");
    return fauxAssistantMessage(fauxToolCall("message_attachments", { entryId: entry }), { stopReason: "toolUse" });
  }, ({ messages }) => {
    const result = messages.findLast(message => message.role === "toolResult" && message.toolName === "message_attachments")!;
    const { files } = JSON.parse(messageText(result)) as { files: { path: string; name: string; bytes: number }[] };
    assert.equal(files.length, 1);
    assert.equal(files[0].name, name);
    assert.equal(files[0].bytes, Buffer.byteLength(bytes));
    assert.ok(files[0].path.startsWith(join(dir, "uploads") + "/"));
    return fauxAssistantMessage(fauxToolCall("read", { path: files[0].path }), { stopReason: "toolUse" });
  }, ({ messages }) => {
    const result = messages.findLast(message => message.role === "toolResult" && message.toolName === "read")!;
    assert.match(messageText(result), /metric,count\nexample,7/);
    return fauxAssistantMessage("Read the attached CSV.");
  });
  let upgrades = 0;
  const first = await start(t, dir, synth, async () => { upgrades++; });
  const root = (await first.host.conversation("root"))!;
  const { id: author } = await first.host.newBranch("Author");
  const branch = (await first.host.conversation(String(author)))!;
  const { submissionId: seed } = await sent(await first.send({ content: "before" }, author));
  const before = (await wait(first.host, seed)).entry!;
  const sibling = await first.host.fork(branch, { title: "Before the upload", at: before });
  const file = await staged(await first.stage(name, bytes, author, { Origin: first.base }));
  assert.deepEqual(file, { id: file.id, name, size: Buffer.byteLength(bytes) });
  assert.equal(await readFile(savedStage(dir, file.id), "utf8"), bytes);
  assert.equal((await stat(savedStage(dir, file.id))).mode & 0o777, 0o400);
  assert.equal((await stat(join(dir, "uploads", ".tmp"))).mode & 0o777, 0o700);
  assert.equal((await first.get(before, file.id, author)).status, 404, "staged data isn't a message download");
  assert.equal((await first.remove(file.id, sibling.id)).status, 204, "discard doesn't disclose another branch's draft");
  const send = { content: "", requestId: "csv", attachments: [file.id], whenBusy: "followUp" };
  assert.equal((await first.send(send, sibling.id)).status, 410);
  assert.equal((await first.send({ ...send, requestId: undefined }, author)).status, 400);
  for (const command of ["/upgrade", "/connect gym", "/disconnect gym"]) {
    assert.equal((await first.send({ ...send, content: command }, author)).status, 400);
  }
  assert.equal(upgrades, 0);
  assert.deepEqual(await first.host.branchApps(branch), []);
  assert.deepEqual(await readdir(join(dir, "uploads")), [".tmp"]);

  const release = await first.host.reserveUpgrade();
  assert.equal((await first.send(send, author)).status, 409);
  release();
  const { submissionId } = await sent(await first.send(send, author));
  const result = await wait(first.host, submissionId);
  assert.equal(result.status, "done");
  const entry = result.entry!;
  assert.notEqual(entry, submissionId);
  const page = await json<ConversationPage>(await fetch(first.route(author)), 200);
  const message = page.entries.find(item => item.id === entry)!;
  assert.equal(message.model?.[0].role, "user");
  assert.equal(message.model?.[0].content, "", "the model-only hint is not part of the recorded text");
  assert.deepEqual(entryAttachments(message), [file]);
  const original = savedFile(dir, entry, file.id);
  assert.equal(await readFile(original, "utf8"), bytes);
  assert.equal((await stat(original)).mode & 0o777, 0o400);
  if (process.getuid?.() !== 0) await assert.rejects(open(original, "r+"), { code: "EACCES" });
  assert.deepEqual(await readdir(join(dir, "uploads", ".tmp")), []);
  assert.equal((await first.send({ ...send, requestId: "consume-again" }, author)).status, 410);
  assert.deepEqual(await sent(await first.send(send, author)), { submissionId });
  const inherited = await first.host.fork(branch, { title: "Inherited CSV", at: entry });
  assert.equal((await fetch(first.route(author, "/archive"), { method: "POST" })).status, 200);
  assert.equal((await first.stage("archived.txt", "no", author)).status, 409);
  await first.close();

  const second = await start(t, dir);
  assert.deepEqual(await sent(await second.send(send, author)), { submissionId });
  for (const id of [author, inherited.id]) {
    const downloaded = await second.get(entry, file.id, id);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get("content-type"), "application/octet-stream");
    assert.equal(downloaded.headers.get("cache-control"), "no-store");
    assert.equal(downloaded.headers.get("x-content-type-options"), "nosniff");
    assert.match(downloaded.headers.get("content-security-policy")!, /default-src 'none'/);
    const [, encoded] = downloaded.headers.get("content-disposition")!.match(/^attachment; filename="attachment"; filename\*=UTF-8''([^\s]+)$/)!;
    assert.equal(decodeURIComponent(encoded), name);
    assert.equal(await downloaded.text(), bytes);
  }
  assert.equal((await second.get(entry, file.id, author, {})).status, 403, "a direct or sandboxed navigation cannot download");
  assert.equal((await second.get(entry, file.id, author, { ...marked, Origin: "null" })).status, 403);
  assert.equal((await second.get(entry, file.id, sibling.id)).status, 404);
  assert.equal((await second.get(entry, file.id, root.id)).status, 404);
  assert.equal((await fetch(`${second.base}/uploads/${entry}/${file.id}`)).status, 404);
});

test("upload requests enforce origin, path and streaming limits; an aborted upload is removed", { timeout: 25_000 }, async t => {
  const dir = await fixture(t);
  const server = await start(t, dir);
  const { base, route, stage, send } = server;
  assert.equal((await stage("x", "x", undefined, { Origin: "null" })).status, 403);
  assert.equal((await stage("x", "x", undefined, { Origin: "https://foreign.example" })).status, 403);
  const wrongHost = request(route(undefined, "/attachments"), {
    method: "POST", headers: { ...rawHeaders("x"), Host: "foreign.example" },
  });
  const wrong = once(wrongHost, "response");
  wrongHost.end("x");
  const [denied] = await wrong;
  denied.resume();
  assert.equal(denied.statusCode, 403);
  assert.equal((await stage("x", "x", undefined, { [attachmentHeader]: "" })).status, 403);
  assert.equal((await stage("x", "x", undefined, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await stage("x", "x", undefined, { "Content-Encoding": "gzip" })).status, 415);
  for (const name of ["../escape", "a\\b", "x\nInjected:", "x\u202e.pdf", "x".repeat(256), ".", ""]) {
    assert.equal((await stage(name, "x")).status, 400);
  }
  assert.equal((await fetch(`${base}/api/conversations/root/attachments/%2Fetc`, { method: "DELETE", headers: marked })).status, 404);
  assert.equal((await send({ content: "x", attachments: ["../etc"] })).status, 400);
  assert.equal((await send({ content: "x", attachments: ["a".repeat(32), "a".repeat(32)] })).status, 400);
  const tooLarge = request(route(undefined, "/attachments"), { method: "POST", headers: {
    ...rawHeaders("too-big.bin"), "Content-Length": String(attachmentLimits.fileBytes + 1),
  } });
  // The length alone suffices to reject this; don't write megabytes into a socket the server is closing.
  const early = once(tooLarge, "response");
  tooLarge.end();
  const [oversizedLength] = await early;
  oversizedLength.resume();
  assert.equal(oversizedLength.statusCode, 413);

  const count = () => readdir(join(dir, "uploads", ".tmp"));
  const chunked = (name: string) => request(route(undefined, "/attachments"), { method: "POST", headers: rawHeaders(name) });
  const oversized = chunked("stream.bin");
  const response = once(oversized, "response");
  // No Content-Length: the HTTP body must actually be read and measured before this can be rejected.
  oversized.write(Buffer.alloc(attachmentLimits.fileBytes));
  oversized.end(Buffer.from("!"));
  const [over] = await response;
  over.resume();
  assert.equal(over.statusCode, 413);
  assert.deepEqual(await count(), []);

  const interrupted = chunked("aborted.bin");
  interrupted.on("error", () => {});
  interrupted.write("not the whole file");
  await until(count, files => files.length === 1);
  interrupted.destroy();
  await until(count, files => !files.length);

  const { id } = await server.host.newBranch("Archived during staging");
  const slow = request(route(id, "/attachments"), { method: "POST", headers: rawHeaders("slow.txt") });
  const rejected = once(slow, "response");
  slow.write("first half");
  await until(count, files => files.length === 1);
  assert.equal((await fetch(route(id, "/archive"), { method: "POST" })).status, 200);
  slow.end("last half");
  const [archived] = await rejected;
  archived.resume();
  assert.equal(archived.statusCode, 409);
  assert.deepEqual(await count(), []);
  const { submissionId } = await sent(await send({ content: "text still works" }));
  assert.equal((await wait(server.host, submissionId)).status, "done");
});

test("staging quotas include all branches, and a removed draft frees budget", { timeout: 25_000 }, async t => {
  const dir = await fixture(t);
  const { host, stage, remove } = await start(t, dir);
  const branches = await Promise.all(Array.from({ length: 6 }, () => host.newBranch("Budget fixture")));
  const first = await staged(await stage("empty.bin", new Uint8Array(), branches[0].id));
  assert.equal(first.size, 0);
  for (const [index, branch] of branches.entries()) {
    const limit = index === 0 ? 11 : index === 5 ? 4 : 12;
    for (let file = 0; file < limit; file++) await staged(await stage("byte.bin", "x", branch.id));
    if (index === 0) assert.equal((await stage("over-branch.bin", "x", branch.id)).status, 429);
  }
  assert.equal((await stage("over-total.bin", "x", branches[5].id)).status, 429);
  assert.equal((await remove(first.id, branches[0].id)).status, 204);
  await assert.rejects(stat(savedStage(dir, first.id)), { code: "ENOENT" });
  await staged(await stage("fits-again.bin", "y", branches[5].id));
});

test("queued files do not become final until placement; archive keeps the queue, abort or failure withdraws it", { timeout: 35_000 }, async t => {
  const dir = await fixture(t);
  for (const outcome of ["archive", "abort", "fail"] as const) {
    const data = join(dir, outcome);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const options = scripted(async (_request, opts) => {
      entered.resolve();
      if (opts?.signal && !opts.signal.aborted) await Promise.race([release.promise, once(opts.signal, "abort")]);
      return outcome === "fail" ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "Synthetic model failure" })
        : fauxAssistantMessage("first answer");
    }, fauxAssistantMessage("queued answer"));
    const server = await start(t, data, options);
    const { host, route, stage, send, remove } = server;
    const { id } = await host.newBranch(outcome);
    const a = await staged(await stage("placed.bin", "first data", id));
    const b = await staged(await stage("queued.bin", "queued data", id));
    try {
      const active = await sent(await send({ content: "first", requestId: "active", attachments: [a.id] }, id));
      await entered.promise;
      const payload = { content: "queued", requestId: "queued", attachments: [b.id] };
      const queued = await sent(await send(payload, id));
      const handle = (await host.harness.submission(queued.submissionId, ctx))!;
      assert.equal((await handle.status(ctx)).status, "queued");
      assert.equal(await readFile(savedStage(data, b.id), "utf8"), "queued data");
      assert.equal((await send({ ...payload, requestId: "again" }, id)).status, 409);
      await remove(b.id, id);
      assert.equal(await readFile(savedStage(data, b.id), "utf8"), "queued data", "DELETE cannot detach an admitted file");
      if (outcome === "archive") {
        const abandoned = await staged(await stage("discarded.bin", "abandoned", id));
        assert.equal((await fetch(route(id, "/archive"), { method: "POST" })).status, 200);
        await until(() => stat(savedStage(data, abandoned.id)).catch(() => undefined), info => !info);
        assert.equal((await handle.status(ctx)).status, "queued");
        assert.deepEqual(await sent(await send(payload, id)), queued);
      } else if (outcome === "abort") {
        assert.equal((await fetch(route(id, "/abort"), { method: "POST" })).status, 200);
      }
      release.resolve();
      const result = await handle.wait(ctx);
      if (outcome === "archive") {
        assert.equal(result.status, "done");
        const dl = await server.get(result.entry!, b.id, id);
        assert.equal(await dl.text(), "queued data");
      } else {
        assert.equal(result.status, "unanswered");
        assert.equal(result.entry, undefined);
        await until(() => readdir(join(data, "uploads", ".tmp")), files => !files.includes(b.id));
      }
      const { entry } = await wait(host, active.submissionId);
      assert.ok(entry);
      assert.equal(await (await server.get(entry, a.id, id)).text(), "first data", "a placed message keeps its file even if the run fails");
      assert.deepEqual(await sent(await send(payload, id)), queued, "retry returns the original accepted attempt, even if withdrawn");
    } finally { release.resolve(); await server.close(); }
  }
});

test("startup replays interrupted promotion, prunes orphan partials and expires unadmitted drafts", { timeout: 20_000 }, async t => {
  const dir = await fixture(t);
  const first = await start(t, dir);
  const root = (await first.host.conversation("root"))!;
  const a = await staged(await first.stage("already-linked.csv", "sample CSV"));
  const b = await staged(await first.stage("already-unlinked.bin", "sample binary"));
  const expired = await staged(await first.stage("draft.txt", "abandoned"));
  // Admit without the opportunistic HTTP kick, and reproduce durable cuts during the filesystem portion.
  const id = await first.host.uploads.admit(root, { type: "input", content: "test", requestId: "crash-cut" }, [a.id, b.id], ctx);
  const entry = (await (await first.host.harness.submission(id, ctx))!.status(ctx)).entry!;
  await mkdir(join(dir, "uploads", String(entry)), { mode: 0o700 });
  for (const file of [a, b]) await link(savedStage(dir, file.id), savedFile(dir, entry, file.id));
  await unlink(savedStage(dir, b.id));
  await first.close();
  const orphan = "0".repeat(32);
  await writeFile(savedStage(dir, orphan), "partial", { mode: 0o600 });
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 26 * 60 * 60_000);
  const second = await start(t, dir);
  assert.deepEqual(await readdir(join(dir, "uploads", ".tmp")), []);
  assert.equal(await (await second.get(entry, a.id)).text(), "sample CSV");
  assert.equal(await (await second.get(entry, b.id)).text(), "sample binary");
  assert.equal((await second.send({ content: "", requestId: "expired", attachments: [expired.id] })).status, 410);
  const privateFixture = join(dir, "outside-uploads.txt");
  await writeFile(privateFixture, "unrelated", { mode: 0o600 });
  await unlink(savedFile(dir, entry, b.id));
  await symlink(privateFixture, savedFile(dir, entry, b.id));
  const unavailable = await json<{ error: string }>(await second.get(entry, b.id), 503);
  assert.equal(unavailable.error, "Attachment unavailable on the host");
  assert.equal(await readFile(privateFixture, "utf8"), "unrelated");
});

test("a queued upload outlives the draft TTL over restart until Durable withdraws it", { timeout: 20_000 }, async t => {
  const dir = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const first = await start(t, dir, scripted(async (_request, options) => {
    entered.resolve();
    if (options?.signal && !options.signal.aborted) await once(options.signal, "abort");
    return fauxAssistantMessage("Interrupted synthetic answer");
  }));
  await sent(await first.send({ content: "wait for recovery" }));
  await entered.promise;
  const queued = await staged(await first.stage("queued.bin", "durably admitted"));
  const draft = await staged(await first.stage("abandoned.bin", "unadmitted"));
  const { submissionId } = await sent(await first.send({ content: "", requestId: "queued-restart", attachments: [queued.id] }));
  await first.close();

  // The original saved model is missing: this host leaves interrupted work paused on startup.
  const models = createModels();
  models.setProvider(fauxProvider({ models: [{ id: "recovered" }] }).provider);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 26 * 60 * 60_000);
  const second = await start(t, dir, { models });
  const submission = (await second.host.harness.submission(submissionId, ctx))!;
  assert.equal((await submission.status(ctx)).status, "queued");
  await assert.rejects(second.host.assertRunning(), /unavailable/);
  assert.equal(await readFile(savedStage(dir, queued.id), "utf8"), "durably admitted");
  await assert.rejects(stat(savedStage(dir, draft.id)), { code: "ENOENT" });
  await second.host.setModel({ provider: "faux", modelId: "recovered" });
  const result = await submission.wait(ctx);
  assert.equal(result.status, "unanswered");
  assert.equal(result.entry, undefined);
  await until(() => readdir(join(dir, "uploads", ".tmp")), files => !files.length);
  assert.deepEqual(await readdir(join(dir, "uploads")), [".tmp"]);
});
