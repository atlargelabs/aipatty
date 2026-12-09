import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, link, mkdir, rename, symlink, utimes, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startApi } from "../src/api.ts";
import { openHost } from "../src/host.ts";
import { piRunApiPath, piRunInspectionHeader, type PiRunInspection } from "../src/protocol.ts";
import { endTool, jsonLine, jsonLines, proseEvent, startTool, toolResultEvent, viewChild, viewJob, viewRun } from "./fixtures/pi-run-view.ts";
import { archivedPiRun, fauxConfig, fixture } from "./helpers.ts";

const marker = { [piRunInspectionHeader]: "1" };
async function server(t: TestContext) {
  const dir = await fixture(t);
  const host = await openHost(fauxConfig(dir));
  const api = await startApi(host, { ok: true, commit: "test", startedAt: "now", version: "0" }, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const origin = `http://127.0.0.1:${api.port}`;
  return { dir, origin, url: origin + piRunApiPath + viewRun };
}

async function inspection(url: string, query: Record<string, string> = {}) {
  const response = await fetch(url + "/inspect?" + new URLSearchParams(query), { headers: marker });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  const body = await response.text();
  assert.ok(body.length < 140_000, "polling returns bounded summaries, not the payloads");
  assert.doesNotMatch(body, /recorded-tool-private-fixture/);
  return JSON.parse(body) as PiRunInspection;
}

function artifact(url: string, action: "preview" | "download", query: Record<string, string>) {
  return fetch(`${url}/${action}?` + new URLSearchParams(query), { headers: marker });
}

test("inspection pages old activity and complete oversized records without advancing past a torn end", async t => {
  const { dir, url } = await server(t);
  const args = { path: "recorded-tool-private-fixture.txt", label: "snowman ☃" };
  const first = jsonLines(proseEvent("Original assistant message outside the 24-entry tail"), startTool("first", "read", args));
  const huge = jsonLine(endTool("first", "read", { output: "é".repeat(600_000), full: "end of the recorded structured result" }));
  const later = jsonLines(...Array.from({ length: 135 }, (_, i) => proseEvent("Later message " + i)));
  const partial = jsonLine(endTool("waiting", "write", { output: "final write" }));
  const split = partial.length - 7;
  const beginning = first + huge + '{not json}\n' + jsonLine({ type: "fixture_unknown", recorded: true }) + later
    + jsonLine(startTool("waiting", "write", {}));
  const archive = await archivedPiRun(dir, viewRun, { usage: { cost: { total: 0.12 } } }, beginning + partial.slice(0, split));
  const old = await (await fetch(url)).json() as { activity: { items: unknown[] } };
  assert.ok(!JSON.stringify(old.activity).includes("Original assistant message"));
  const tail = (await inspection(url, { tail: "1" })).page!;
  assert.equal(tail.earlier, true);
  assert.equal(tail.more, false);
  assert.equal(tail.partial, true);
  assert.equal(tail.events.length, 60);
  assert.equal(tail.events.at(-2)?.kind, "text");
  assert.match(JSON.stringify(tail.events.at(-2)), /Later message 134/);
  assert.doesNotMatch(JSON.stringify(tail.events), /Original assistant|final write/);
  const initial = await inspection(url);
  assert.ok(initial.files.some(file => file.name === "stderr.log" && !file.present));
  const overview = await inspection(url, { overview: "1" });
  assert.equal(overview.status, "completed");
  assert.deepEqual(overview.files, initial.files);
  assert.equal(overview.page, undefined);
  assert.equal(initial.page?.file, "events.jsonl");
  assert.equal(initial.page?.events[0].kind, "text");
  const arg = initial.page!.events[1];
  assert.equal(arg.kind, "start");
  assert.equal(arg.end, Buffer.byteLength(first));
  const altered = initial.page!.cursor.split(":");
  altered[2] = String(Number(altered[1]) + 900_000); // Skip a section we didn't scan.
  assert.equal((await fetch(url + "/inspect?cursor=" + encodeURIComponent(altered.join(":")), { headers: marker })).status, 400);
  const preview = await artifact(url, "preview", { file: "events.jsonl", offset: String(arg.start), end: String(arg.end), version: initial.page!.version });
  assert.deepEqual((await preview.json()).args, args);
  let page = initial.page!;
  const events = [...page.events];
  let windows = 1;
  while (page.more) {
    assert.ok(++windows < 20, "every window makes progress, including the long line's interior");
    const next = (await inspection(url, { cursor: page.cursor })).page!;
    assert.notEqual(next.cursor, page.cursor);
    events.push(...next.events);
    page = next;
  }
  assert.ok(windows > 5);
  const end = events.find(row => row.kind === "end" && row.id === "first")!;
  assert.equal(end.start, Buffer.byteLength(first));
  assert.equal(end.end, Buffer.byteLength(first + huge));
  assert.equal(events.filter(row => row.kind === "text").length, 136);
  assert.ok(events.some(row => row.kind === "diagnostic"));
  const spans = { file: "events.jsonl", offset: String(end.start), end: String(end.end), version: page.version };
  const bounded = await artifact(url, "preview", spans);
  assert.equal((await bounded.arrayBuffer()).byteLength, 32 * 1024);
  const full = await artifact(url, "download", spans);
  assert.equal(full.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(full.headers.get("content-disposition"), 'attachment; filename="events.jsonl"');
  assert.equal(full.headers.get("cache-control"), "no-store");
  assert.equal(full.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await full.text(), huge);
  assert.equal(page.partial, true);
  assert.equal(events.filter(row => row.kind === "end").length, 1);
  assert.equal((await inspection(url, { cursor: page.cursor })).page?.cursor, page.cursor);
  await appendFile(join(archive, "events.jsonl"), partial.slice(split));
  const completed = (await inspection(url, { cursor: page.cursor })).page!;
  assert.deepEqual(completed.events, [{ kind: "end", id: "waiting", name: "write", error: false,
    start: Buffer.byteLength(beginning), end: Buffer.byteLength(beginning + partial) }]);
  assert.deepEqual((await inspection(url, { cursor: tail.cursor })).page?.events, completed.events);
  assert.equal(completed.partial, false);
  const raw = await artifact(url, "download", { file: "events.jsonl" });
  assert.equal(await raw.text(), beginning + partial);

  const name = join(archive, "prompt.md");
  await writeFile(name, "a".repeat(40_000));
  const preRewrite = await artifact(url, "preview", { file: "prompt.md" });
  const preRewriteVersion = preRewrite.headers.get("x-aipatty-artifact-version")!;
  assert.equal((await preRewrite.text()).length, 32 * 1024);
  await writeFile(name, "b".repeat(40_000));
  await utimes(name, new Date(2026, 0, 1), new Date(2026, 0, 1));
  const rewritten = await artifact(url, "preview", { file: "prompt.md", offset: "32768", version: preRewriteVersion });
  assert.equal(rewritten.status, 409, "a continuation can rewrite the same prompt inode in place");
  const stderr = join(archive, "stderr.log");
  await writeFile(stderr, "c".repeat(40_000));
  const oldStderr = await artifact(url, "preview", { file: "stderr.log" });
  const endOfPreview = oldStderr.headers.get("x-aipatty-artifact-end")!;
  const stderrVersion = oldStderr.headers.get("x-aipatty-artifact-version")!;
  await oldStderr.arrayBuffer();
  await appendFile(stderr, "new diagnostic bytes");
  const stderrNext = await artifact(url, "preview", { file: "stderr.log", offset: "32768", end: endOfPreview, version: stderrVersion });
  assert.equal(stderrNext.status, 200);
  assert.equal(await stderrNext.text(), "c".repeat(40_000 - 32 * 1024));

  await rename(join(archive, "events.jsonl"), join(archive, "old.log"));
  await writeFile(join(archive, "events.jsonl"), jsonLine(proseEvent("Replacement")));
  const changed = await inspection(url, { cursor: completed.cursor });
  assert.equal(changed.changed, true);
  assert.equal(changed.page, undefined);
  assert.equal((await artifact(url, "preview", spans)).status, 409);
});

test("oversized Pi tool-result messages keep bounded identity and byte spans in chronological pages", async t => {
  const { dir, url } = await server(t);
  const id = 'wrapper-"quoted"-\\-☃', name = "wrapper_tool";
  const before = jsonLines(startTool("duplicate", "read", {}), endTool("duplicate", "read", { output: "Finished" }), startTool(id, name, {}));
  const log = join(await archivedPiRun(dir, viewRun, {}, before), "events.jsonl");
  const tailBefore = (await inspection(url, { tail: "1" })).page!;
  assert.equal(tailBefore.earlier, false);
  const payload = "synthetic output\n".repeat(17_000);
  const duplicate = toolResultEvent("duplicate", "read", payload);
  const lone = toolResultEvent(id, name, payload, true);
  const impostor = jsonLine({ type: "message_end", message: { role: "assistant", quoted: JSON.stringify(lone.message) } });
  const overlong = jsonLine(toolResultEvent("x".repeat(1025), name, payload));
  const copies = jsonLines({ ...duplicate, type: "message_start" }, duplicate);
  const omittedInTail = jsonLine(lone);
  await appendFile(log, copies + impostor + overlong + omittedInTail.slice(0, -1));
  const torn = (await inspection(url, { tail: "1" })).page!;
  assert.equal(torn.partial, true);
  assert.equal(torn.cursor, "", "a tail inside an unfinished line is not a usable cursor");
  await appendFile(log, "\n");
  const tailAfter = (await inspection(url, { tail: "1" })).page!;
  assert.deepEqual(tailAfter.events, []);
  assert.equal(tailAfter.earlier, true, "the completed record began outside the tail window; Browse from start can recover it");
  assert.equal(tailAfter.partial, false);
  assert.equal(tailAfter.more, false);

  async function pages(query: Record<string, string>) {
    let page = (await inspection(url, query)).page!;
    const items = [...page.events];
    for (let windows = 1; page.more; windows++) {
      assert.ok(windows < 20);
      page = (await inspection(url, { cursor: page.cursor })).page!;
      items.push(...page.events);
    }
    return items;
  }
  const appended = await pages({ cursor: tailBefore.cursor });
  const start = Buffer.byteLength(before + copies + impostor + overlong);
  const end = start + Buffer.byteLength(omittedInTail);
  assert.deepEqual(appended.map(event => event.kind), ["tool-result", "diagnostic", "diagnostic", "tool-result"]);
  assert.deepEqual(appended[0], { kind: "tool-result", id: "duplicate", name: "read",
    start: Buffer.byteLength(before + jsonLine({ ...duplicate, type: "message_start" })), end: Buffer.byteLength(before + copies) });
  assert.deepEqual(appended.at(-1), { kind: "tool-result", id, name, start, end }, "don't infer success or failure after the bounded header");
  assert.deepEqual(await pages({}), [...tailBefore.events, ...appended]);
  assert.deepEqual(await pages({ cursor: tailAfter.cursor }), [], "following the tail doesn't go backwards");
  const span = await artifact(url, "download", { file: "events.jsonl", offset: String(start), end: String(end), version: tailAfter.version });
  assert.equal(await span.text(), omittedInTail);
  assert.equal(await (await artifact(url, "download", { file: "events.jsonl" })).text(), before + copies + impostor + overlong + omittedInTail);
});

test("inspection distinguishes invalid delegate metadata from an unrecorded manifest", async t => {
  const { dir, url } = await server(t);
  const archive = await archivedPiRun(dir, viewRun, {});
  const job = join(archive, "delegates", viewJob);
  await mkdir(job, { recursive: true });
  await writeFile(join(job, viewChild), jsonLine(proseEvent("The child log is still readable.")));
  const inspect = () => inspection(url, { job: viewJob });
  assert.deepEqual((await inspect()).delegate, { id: viewJob });
  for (const invalid of ["{torn", JSON.stringify({ id: "different" }), " ".repeat(256 * 1024 + 1)]) {
    await writeFile(join(job, "job.json"), invalid);
    const view = await inspect();
    assert.deepEqual(view.delegate, { id: viewJob, invalidManifest: true });
    assert.deepEqual(view.delegates, [view.delegate]);
    assert.equal(view.page?.file, viewChild);
    assert.equal(view.page?.events.length, 1);
    assert.ok(view.files.some(item => item.name === "job.json" && item.present));
  }
});

test("inspection is confined to same-origin, independently linked, allowlisted artifacts in a validated run", async t => {
  const { dir, origin, url } = await server(t);
  const elsewhere = join(dir, "fixture-outside");
  await writeFile(elsewhere, "not an archive artifact");
  const parallel = "5beaba3f-8d18-4d6e-a404-bedd84f6a16b";
  const foreign = "6beaba3f-8d18-4d6e-a404-bedd84f6a16b";
  const otherId = "20260102T010101-bbbbbbbb";
  const first = endTool("parallel", "delegate_parallel", { details: { delegateResult: [{ id: viewJob, logDir: elsewhere }, { id: parallel }] } });
  const archive = await archivedPiRun(dir, viewRun, {}, jsonLines(first));
  const job = join(archive, "delegates", viewJob);
  await mkdir(job, { recursive: true });
  await mkdir(join(archive, "delegates", parallel));
  await symlink(job, join(archive, "delegates", foreign));
  await writeFile(join(job, "job.json"), JSON.stringify({ id: viewJob, invocation: { name: "Fixture builder" }, logDir: elsewhere }));
  await writeFile(join(job, viewChild), jsonLines(startTool("same-call", "read", { path: "new" }), endTool("same-call", "read", { value: "new child" })));
  await writeFile(join(job, "child-1.log"), 'stderr from old child\n{partial\n' + jsonLines(startTool("same-call", "read", { path: "old" })) + 'torn');
  await writeFile(join(job, "verify-123-0.log"), "test output from fixture\n");
  await symlink(elsewhere, join(job, "prompt.md"));
  await link(elsewhere, join(archive, "instructions.md"));
  execFileSync("mkfifo", [join(archive, "stderr.log")]);
  await writeFile(join(archive, "prompt.md"), "Archived parent task");
  await writeFile(join(job, "arbitrary.log"), "not on the allowlist");
  const other = await archivedPiRun(dir, otherId, {});
  const foreignJob = join(other, "delegates", foreign);
  await mkdir(foreignJob, { recursive: true });
  await writeFile(join(foreignJob, viewChild), "another run\n");

  assert.equal((await fetch(url + "/inspect")).status, 403);
  for (const headers of [{ ...marker, Origin: "null" }, { ...marker, Origin: "https://other.example" }]) {
    assert.equal((await fetch(url + "/inspect", { headers })).status, 403);
  }
  const navigation = { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-User": "?1" };
  assert.equal((await fetch(url + "/download?file=prompt.md", { headers: navigation })).status, 403);
  assert.equal((await fetch(url + "/download?file=prompt.md")).status, 403);
  const rawStatus = (options: Parameters<typeof get>[1]) => new Promise<number | undefined>((resolve, reject) => {
    get(url, options, response => { response.resume(); resolve(response.statusCode); }).on("error", reject);
  });
  assert.equal(await rawStatus({ path: piRunApiPath + viewRun + "/preview?file=prompt.md", headers: { ...marker, Host: "foreign.example" } }), 403);
  assert.equal(await rawStatus({ path: piRunApiPath + "extra/../" + viewRun + "/inspect", headers: marker }), 400);
  const found = await inspection(url);
  assert.deepEqual(found.delegates, [{ id: viewJob, name: "Fixture builder" }, { id: parallel }]);
  assert.deepEqual((found.page!.events[0] as { jobs: string[] }).jobs, [viewJob, parallel]);
  const current = await inspection(url, { job: viewJob });
  assert.equal(current.page?.file, viewChild);
  assert.ok(current.files.some(file => file.name === "child-1.log" && file.present));
  const older = await inspection(url, { job: viewJob, log: "child-1.log" });
  assert.equal(older.page?.file, "child-1.log");
  const acrossLogs = new URLSearchParams({ job: viewJob, log: viewChild, cursor: older.page!.cursor });
  assert.equal((await fetch(url + "/inspect?" + acrossLogs, { headers: marker })).status, 400);
  assert.deepEqual(older.page?.events.map(row => row.kind), ["diagnostic", "diagnostic", "start"]);
  assert.equal(older.page?.partial, true);
  assert.equal(await (await artifact(url, "download", { job: viewJob, file: "verify-123-0.log" })).text(), "test output from fixture\n");
  assert.equal(await (await artifact(url, "download", { file: "prompt.md" })).text(), "Archived parent task");
  const unavailable: Record<string, string>[] = [{ file: "stderr.log" }, { file: "instructions.md" },
    { file: "prompt.md", job: viewJob }, { file: viewChild, job: foreign }];
  for (const query of unavailable) assert.equal((await artifact(url, "preview", query)).status, 404);
  const notAllowed: Record<string, string>[] = [{ file: "../fixture-outside" }, { file: "arbitrary.log", job: viewJob },
    { file: "job.json", job: "../" + foreign }, { file: "delegates/" + viewJob + "/job.json" }, { file: "prompt.md", offset: "-1" }];
  for (const query of notAllowed) assert.equal((await artifact(url, "download", query)).status, 400);
  await writeFile(join(archive, "result.json"), JSON.stringify({ taskId: 321, reconciled: true, outcome: { status: "completed", runId: otherId } }));
  assert.equal((await artifact(url, "download", { job: viewJob, file: viewChild })).status, 404, "a different run's result is not admission");
  assert.equal((await fetch(origin + piRunApiPath + otherId + "/inspect?job=" + viewJob, { headers: marker })).status, 404);
});
