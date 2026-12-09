import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Stats } from "node:fs";
import { readdir, type FileHandle } from "node:fs/promises";
import { HttpError } from "./http.ts";
import { absent, childDirectory, clip, object, openRunLog, parse, readAt, readRunArchive } from "./pi-run-view.ts";
import { eventText, repeatedEventTypes } from "./pi-trace.ts";
import type { PiDelegateRecord, PiEventPage, PiRecordedEvent, PiRecordedSpan, PiRunInspection } from "./protocol.ts";

const parentFiles = ["events.jsonl", "prompt.md", "instructions.md", "result.json", "stderr.log"];
const delegateFiles = ["prompt.md", "job.json", "pr-body.md"];
const jobId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const childLog = /^child-\d{1,16}\.log$/;
const diagnosticFile = /^(?:setup-\d{1,8}|verify-\d{1,16}-\d{1,8})\.log$/;
const windowBytes = 256 * 1024;
const maxRows = 60;
const previewBytes = 32 * 1024;
const jobBytes = 256 * 1024;
const ignoredLargeEvent = new RegExp(`^\\s*\\{\\s*"type"\\s*:\\s*"(?:message_start|${repeatedEventTypes.join("|")})"\\s*,`);
const largeHeaderBytes = 4096;
const maxToolName = 160;
const maxToolId = 1024;
const jsonString = String.raw`"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
const identityFields = String.raw`"toolCallId"\s*:\s*(${jsonString})\s*,\s*"toolName"\s*:\s*(${jsonString})\s*,`;
// Pi's JSON mode preserves the field order from pi-agent-core, including the nested ToolResultMessage.
const largeToolHeader = new RegExp(String.raw`^\s*\{\s*"type"\s*:\s*(?:"tool_execution_(start|end)"\s*,|"message_end"\s*,\s*"message"\s*:\s*\{\s*"role"\s*:\s*"toolResult"\s*,)\s*${identityFields}`);
const fileVersion = (stat: Stats) => [stat.dev, stat.ino, Math.floor(stat.birthtimeMs)].map(n => n.toString(16)).join("-");
const versionPattern = /^[a-f0-9-]{1,112}$/;
// Event spans and .log previews must survive appends. Other artifacts can be rewritten in place.
function artifactVersion(name: string, stat: Stats) {
  const version = fileVersion(stat);
  return name === "events.jsonl" || name.endsWith(".log") ? version
    : [version, ...[stat.size, Math.round(stat.mtimeMs * 1000), Math.round(stat.ctimeMs * 1000)].map(n => n.toString(16))].join("-");
}

// Attest that we actually scanned these bytes without finding an LF. This cursor grants no access;
// admission is independently checked on every request. A restart expires previously issued cursors.
const cursorKey = randomBytes(32);
const cursorProof = (scope: string, fields: string) => createHmac("sha256", cursorKey).update(scope + "\0" + fields).digest();
function cursorAt(scope: string, version: string, position: number, scan = position) {
  const fields = `${version}:${position}:${scan}`;
  return fields + ":" + cursorProof(scope, fields).toString("hex");
}

function artifactAllowed(name: string, job?: string) {
  return job ? delegateFiles.includes(name) || childLog.test(name) || diagnosticFile.test(name) : parentFiles.includes(name);
}

function byteOffset(text: string) {
  const n = Number(text);
  if (!/^(?:0|[1-9]\d{0,15})$/.test(text) || !Number.isSafeInteger(n)) throw new HttpError(400, "Invalid log byte offset");
  return n;
}

function parameters(action: InspectionAction, params: URLSearchParams) {
  const names = action === "inspect" ? ["job", "log", "cursor", "tail", "overview"] : ["job", "file", "offset", "end", "version"];
  for (const key of params.keys()) {
    if (!names.includes(key) || params.getAll(key).length !== 1) throw new HttpError(400, "Invalid run inspection parameters");
  }
  const job = params.get("job") ?? undefined;
  if (job !== undefined && !jobId.test(job)) throw new HttpError(400, "Invalid delegate ID");
  const log = params.get("log") ?? undefined;
  if (log !== undefined && (!job || !childLog.test(log))) throw new HttpError(400, "Invalid child log");
  const name = params.get("file") ?? undefined;
  if (action !== "inspect" && (!name || !artifactAllowed(name, job))) throw new HttpError(400, "Unknown run artifact");
  const cursor = params.get("cursor"), tail = params.get("tail"), overview = params.get("overview");
  if (tail !== null && (tail !== "1" || cursor !== null)) throw new HttpError(400, "Invalid event tail request");
  if (overview !== null && (overview !== "1" || tail !== null || cursor !== null)) throw new HttpError(400, "Invalid run overview request");
  const stamp = cursor?.split(":");
  if (stamp && (stamp.length !== 4 || !versionPattern.test(stamp[0]) || !/^[a-f0-9]{64}$/.test(stamp[3]))) throw new HttpError(400, "Invalid event cursor");
  const position = stamp ? byteOffset(stamp[1]) : 0;
  const scan = stamp ? byteOffset(stamp[2]) : position;
  if (scan < position || (scan !== position && scan - position < windowBytes)) throw new HttpError(400, "Invalid event cursor");
  const version = params.get("version");
  if (version !== null && !versionPattern.test(version)) throw new HttpError(400, "Invalid artifact version");
  const offset = byteOffset(params.get("offset") ?? "0");
  const endParam = params.get("end");
  const end = endParam !== null ? byteOffset(endParam) : undefined;
  return { job, log, name, stamp, position, scan, tail: tail === "1", overview: overview === "1", version, offset, end };
}

async function delegateRecord(dir: string, id: string): Promise<PiDelegateRecord> {
  const manifest = await openRunLog(dir, "job.json");
  if (!manifest) return { id };
  const { file, stat } = manifest;
  let raw: ReturnType<typeof parse>;
  try {
    if (stat.size <= jobBytes) {
      const bytes = await readAt(file, 0, stat.size);
      if (bytes.length === stat.size) raw = parse(bytes.toString("utf8"));
    }
  } finally { await file.close(); }
  if (!raw || raw.id !== id) return { id, invalidManifest: true };
  const invocation = object(raw.invocation);
  const finished = typeof raw.finishedAt === "string" ? Date.parse(raw.finishedAt) : NaN;
  return {
    id, name: clip(invocation?.name, 160)?.text, profile: clip(raw.profileName, 100)?.text,
    task: clip(invocation?.task, 1600), summary: clip(raw.summary, 2300), execution: clip(raw.execution, 80)?.text,
    parentId: typeof raw.parentId === "string" && jobId.test(raw.parentId) ? raw.parentId : undefined,
    finishedAt: Number.isFinite(finished) ? finished : undefined,
  };
}

async function listDelegates(parent: string | undefined) {
  const delegates: PiDelegateRecord[] = [];
  if (!parent) return delegates;
  const dirs = await readdir(parent, { withFileTypes: true }).catch(absent) ?? [];
  for (const item of dirs) {
    if (!item.isDirectory() || !jobId.test(item.name)) continue;
    const dir = await childDirectory(parent, item.name);
    if (dir) delegates.push(await delegateRecord(dir, item.name));
  }
  return delegates.sort((a, b) => a.id.localeCompare(b.id));
}

async function listFiles(dir: string | undefined, job?: string) {
  const known = job ? delegateFiles : parentFiles;
  const found = dir ? await readdir(dir, { withFileTypes: true }).catch(absent) ?? [] : [];
  const names = new Set(found.filter(file => artifactAllowed(file.name, job)).map(file => file.name));
  const allowed = [...new Set([...known, ...[...names].sort()])];
  const files = [];
  for (const name of allowed) {
    const opened = names.has(name) && dir ? await openRunLog(dir, name) : undefined;
    await opened?.file.close();
    files.push({ name, present: !!opened });
  }
  return files;
}

function linkedJobs(name: string, details: Record<string, unknown> | undefined) {
  const result = details?.delegateResult;
  const list = name === "delegate" ? [result] : name === "delegate_parallel" && Array.isArray(result) ? result : [];
  return [...new Set(list.flatMap(row => {
    const id = object(row)?.id;
    return typeof id === "string" && jobId.test(id) ? [id] : [];
  }))];
}

function projection(bytes: Buffer, span: PiRecordedSpan): PiRecordedEvent | undefined {
  const text = bytes.toString("utf8");
  if (!text.trim()) return undefined;
  const event = parse(text);
  if (!event) return { ...span, kind: "diagnostic", label: "Unstructured or unreadable log line" };
  const message = object(event.message);
  if (event.type === "message_end" && message?.role === "assistant") {
    const output = clip(eventText(message.content), 1800);
    if (output) return { ...span, kind: "text", output };
  }
  const kind = event.type === "tool_execution_start" ? "start" : event.type === "tool_execution_end" ? "end"
    : event.type === "message_end" && message?.role === "toolResult" ? "tool-result" : undefined;
  if (!kind) return undefined; // updates, duplicates of whole turns, and unknown types remain in the raw log
  const tool = kind === "tool-result" ? message! : event;
  const fullName = typeof tool.toolName === "string" ? tool.toolName : undefined;
  const name = fullName?.slice(0, maxToolName) ?? "Unknown tool";
  const id = fullName === name && typeof tool.toolCallId === "string" && tool.toolCallId.length <= maxToolId ? tool.toolCallId : undefined;
  const error = typeof tool.isError === "boolean" ? tool.isError : undefined;
  const jobs = linkedJobs(name, object((kind === "tool-result" ? tool : object(event.result))?.details));
  return { ...span, kind, name, id, error, jobs: jobs.length ? jobs : undefined };
}

// Only read identity from the bounded, structured prefix. Status and delegate links can follow the payload.
function largeProjection(bytes: Buffer, span: PiRecordedSpan): PiRecordedEvent | undefined {
  const prefix = bytes.toString("utf8");
  // Like small message starts and updates, these copies stay in the log, not the Timeline.
  if (ignoredLargeEvent.test(prefix)) return undefined;
  const match = largeToolHeader.exec(prefix);
  if (match) {
    const [, execution, rawId, rawName] = match;
    const id = JSON.parse(rawId) as string;
    const name = JSON.parse(rawName) as string;
    if (id.length <= maxToolId && name.length <= maxToolName) {
      const kind = execution === "start" ? "start" : execution === "end" ? "end" : "tool-result";
      return { ...span, kind, id, name };
    }
  }
  return { ...span, kind: "diagnostic", label: "Large recorded event" };
}

/** A live entry point (or Jump to latest) needs no walk over older records. Keep only complete rows. */
async function eventTail(file: FileHandle, name: string, scope: string, version: string, size: number): Promise<PiEventPage> {
  const base = Math.max(0, size - windowBytes);
  const bytes = await readAt(file, base, size - base);
  let from = 0, earlier = base > 0;
  if (base && (await readAt(file, base - 1, 1))[0] !== 10) {
    const lf = bytes.indexOf(10);
    // No boundary in the tail window yet. Don't commit a cursor inside an unfinished large record.
    if (lf < 0) return { file: name, version, events: [], cursor: "", more: false, partial: true, earlier };
    // This record began outside the bounded tail. Chronological paging can scan it from its start.
    from = lf + 1;
  }
  const events: PiRecordedEvent[] = [];
  for (let lf = bytes.indexOf(10, from); lf >= 0; lf = bytes.indexOf(10, from)) {
    const event = projection(bytes.subarray(from, lf), { start: base + from, end: base + lf + 1 });
    if (event) {
      if (events.length === maxRows) {
        events.shift();
        earlier = true;
      }
      events.push(event);
    }
    from = lf + 1;
  }
  const position = base + from;
  return { file: name, version, events, cursor: cursorAt(scope, version, position), more: false, partial: position < size, earlier };
}

async function eventPage(dir: string, name: string, scope: string, query: ReturnType<typeof parameters>): Promise<PiEventPage | undefined> {
  if (query.stamp && !timingSafeEqual(cursorProof(scope, query.stamp.slice(0, 3).join(":")), Buffer.from(query.stamp[3], "hex"))) {
    throw new HttpError(400, "The event cursor is invalid or expired. Reopen the inspector.");
  }
  const opened = await openRunLog(dir, name);
  if (!opened) return undefined;
  const { file, stat } = opened;
  try {
    const version = fileVersion(stat);
    if (query.tail) return await eventTail(file, name, scope, version, stat.size);
    let { position, scan } = query;
    if ((query.stamp && query.stamp[0] !== version) || scan > stat.size) return undefined;
    if (position && (await readAt(file, position - 1, 1))[0] !== 10) throw new HttpError(400, "Cursor is not on a record boundary");
    const bytes = await readAt(file, scan, Math.min(windowBytes, stat.size - scan));
    if (bytes.length < Math.min(windowBytes, stat.size - scan)) return undefined;
    const events: PiRecordedEvent[] = [];
    let from = 0;
    while (from < bytes.length && events.length < maxRows) {
      const lf = bytes.indexOf(10, from);
      if (lf < 0) break;
      const span = { start: position, end: scan + lf + 1 };
      const event = position < scan
        ? largeProjection(await readAt(file, position, largeHeaderBytes), span)
        : projection(bytes.subarray(from, lf), span);
      if (event) events.push(event);
      from = lf + 1;
      position = span.end;
    }
    const readEnd = scan + bytes.length;
    const rowLimit = events.length === maxRows;
    // If a whole window is inside one line, continue looking for its LF on the next request. The
    // committed position is still the start of that record, even when the writer is currently idle.
    const partial = !rowLimit && readEnd === stat.size && position < readEnd;
    scan = !from && (position < scan || bytes.length === windowBytes) ? readEnd : position;
    return { file: name, version, events, cursor: cursorAt(scope, version, position, scan), more: !partial && position < stat.size, partial };
  } finally {
    await file.close();
  }
}

export type InspectionAction = "inspect" | "preview" | "download";

export function runInspector(dataDir: string, repo: string, activeSince: (id: string) => number | undefined) {
  return async (runId: string, action: InspectionAction, params: URLSearchParams) => {
    const query = parameters(action, params);
    const archive = await readRunArchive(dataDir, repo, runId, () => activeSince(runId));
    if (!archive) throw new HttpError(404, "Pi run archive unavailable (not found, removed, or missing its result record)");
    const { dir: runDir, snapshot } = archive;
    const delegatesDir = runDir && await childDirectory(runDir, "delegates");
    const dir = query.job ? delegatesDir && await childDirectory(delegatesDir, query.job) : runDir;
    if (query.job && !dir) throw new HttpError(404, "Delegate directory not recorded or removed from this run");
    if (action === "inspect") {
      const files = await listFiles(dir, query.job);
      const logs = files.filter(file => file.present && childLog.test(file.name)).map(file => file.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const log = query.job ? query.log ?? logs.at(-1) : "events.jsonl";
      const page = dir && log && !query.overview ? await eventPage(dir, log, `${runId}/${query.job ?? ""}/${log}`, query) : undefined;
      const delegates = await listDelegates(delegatesDir);
      const inspection: PiRunInspection = {
        ...snapshot, files, page, changed: !!query.stamp && !page, delegates,
        delegate: query.job ? delegates.find(job => job.id === query.job) ?? { id: query.job } : undefined,
      };
      return { inspection };
    }
    const name = query.name!;
    const opened = dir && await openRunLog(dir, name);
    if (!opened) throw new HttpError(404, "Artifact not recorded or removed");
    const { file, stat } = opened;
    const version = artifactVersion(name, stat);
    try {
      const end = query.end ?? stat.size;
      if (query.version !== null && query.version !== version) throw new HttpError(409, "Artifact changed. Start the file preview again, or reopen the inspector for an event.");
      if (end > stat.size || query.offset > end) throw new HttpError(416, "Recorded bytes no longer available");
      const size = action === "preview" ? Math.min(previewBytes, end - query.offset) : end - query.offset;
      return { artifact: { file, name, start: query.offset, size, end, version } };
    } catch (error) {
      await file.close();
      throw error;
    }
  };
}
