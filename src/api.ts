import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import type { Conversation, EntryId, InputSubmissionDraft, Submission, SubmissionId } from "@earendil-works/pi-durable";
import { readFile } from "node:fs/promises";
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import WebSocket, { WebSocketServer } from "ws";
import { LOOPBACK } from "./config.ts";
import type { AgentHost } from "./host.ts";
import { HttpError, jsonBody, pageHeaders, requireMethod, sendJson } from "./http.ts";
import { pageAssets, pageHtml, pageJs, pageModules } from "./page.ts";
import { operatorRoute, operatorRoutePrefix } from "./operator-route.ts";
import { isPagesPath } from "./pages/index.ts";
import { pagesLibraryApi } from "./pages/shared.ts";
import { appCommand, appEntryKind, isUpgradeCommand, messageText, piRunApiPath, piRunId, piRunInspectionHeader, shutdownHeader, streamState, streamUpdate, type StreamFrame } from "./protocol.ts";
import { schedulePatch, scheduleRequestPrefix } from "./schedules.ts";
import { delegationRequestId, delegationRequestPrefix } from "./delegations.ts";
import { peerRequestPrefix } from "./peers.ts";
import { transcriptPage } from "./transcript.ts";
import { attachmentEntry, uploadIds, uploadName } from "./uploads.ts";
import { brandAssets, brandFontPaths, brandHeaders } from "./web/brand.ts";
import { attachmentHeader, attachmentNameHeader, attachmentTimeoutMs, entryAttachments } from "./web/shared.ts";

const defaultPage = 50;
const maxPage = 100;
const defaultHeartbeatMs = 30_000;
const headersTimeoutMs = 10_000;

/** What the listener keeps about its open streams, so a close or a silent client can end them. */
interface Streams {
  /** Aborted before the harness closes, so a shutdown is not reported as a stream failure. */
  readonly controllers: Set<AbortController>;
  /** Sockets that answered the last ping, or opened after it. */
  readonly alive: WeakSet<WebSocket>;
}

function errorResponse(error: unknown): { status: number; message: string } {
  if (error instanceof HttpError) return { status: error.status, message: error.message };
  console.error("API error:", error);
  return { status: 500, message: "Internal server error" };
}

/** The names a client can use for the loopback listener, on this machine or at the near end of an SSH port forward. */
const loopbackNames = [LOOPBACK, "localhost"];

/** Chat Markdown must not link arbitrary routes on the service or its known aliases. */
function chatServiceOrigins(port: number, tailscale?: URL): string[] {
  const origins = loopbackNames.map(name => `http://${name}:${port}`);
  if (tailscale) {
    const { hostname, origin } = tailscale;
    // Reserve the backend listener port and the usual HTTPS Serve port on this name too.
    // A different HTTPS port can host a separate app, unless it is the configured Serve origin.
    origins.push(`http://${hostname}:${port}`, `https://${hostname}:${port}`, `https://${hostname}`, origin);
  }
  return origins;
}

/**
 * The request target and validated browser-facing origin. Serve preserves Host when proxying to a TCP port;
 * no forwarded headers are trusted. Only HTTP GETs for packaged brand fonts may have an opaque Origin.
 */
function requestUrl(req: IncomingMessage, tailscale?: URL, sandboxFont = false) {
  const authority = req.headers.host?.toLowerCase();
  const port = req.socket.localPort;
  const name = loopbackNames.find(n => authority === `${n}:${port}` || (port === 80 && authority === n));
  const origin = name ? `http://${name}${port === 80 ? "" : `:${port}`}`
    : tailscale && authority === tailscale.host ? tailscale.origin : undefined;
  if (!origin || req.headersDistinct.host?.length !== 1) throw new HttpError(403, "Untrusted Host");
  const origins = req.headersDistinct.origin;
  if (origins && (origins.length !== 1 || (origins[0] !== origin && !(sandboxFont && origins[0] === "null")))) {
    throw new HttpError(403, "Origin is not same-origin");
  }
  const target = req.url ?? "";
  if (!target.startsWith("/") || target.startsWith("//")) throw new HttpError(400, "Invalid request target");
  return { url: new URL(target, "http://localhost"), origin };
}

function positiveInt(value: string | null, field: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === null) return undefined;
  const number = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number) || number > max) {
    throw new HttpError(400, `Invalid ${field}`);
  }
  return number;
}

function messageDraft({ content, requestId, whenBusy }: Record<string, unknown>, hasFiles: boolean): InputSubmissionDraft {
  if (typeof content !== "string" || (!content.trim() && !hasFiles)) throw new HttpError(400, "Expected content or attachments");
  if (requestId !== undefined && (typeof requestId !== "string" || !requestId.trim() || requestId.length > 256)) {
    throw new HttpError(400, "requestId must be a non-empty string of at most 256 characters");
  }
  if (requestId !== undefined && (!requestId.isWellFormed() || requestId.includes("\0"))) {
    throw new HttpError(400, "requestId must be well-formed Unicode without NUL characters");
  }
  if (requestId?.startsWith(scheduleRequestPrefix)) throw new HttpError(400, "That requestId is reserved for scheduled prompts");
  if (requestId?.startsWith(peerRequestPrefix)) throw new HttpError(400, "That requestId is reserved for branch peer messages");
  if (requestId?.startsWith(delegationRequestPrefix)) throw new HttpError(400, "That requestId is reserved for branch delegations");
  if (requestId?.startsWith(operatorRoutePrefix)) throw new HttpError(400, "That requestId is reserved for routed operator messages");
  if (whenBusy !== undefined && whenBusy !== "followUp" && whenBusy !== "steer") {
    throw new HttpError(400, 'whenBusy must be "followUp" or "steer"');
  }
  return { type: "input", content: content.trim() ? content : "", requestId, whenBusy };
}

async function handleAttachments(
  agent: AgentHost, req: IncomingMessage, res: ServerResponse, branchId: string,
  draftId?: string, messageId?: string, fileId?: string,
) {
  for (const [name, value] of Object.entries(pageHeaders)) res.setHeader(name, value);
  res.setHeader("Cache-Control", "no-store");
  requireMethod(req, res, fileId ? "GET" : draftId ? "DELETE" : "POST");
  const marker = req.headersDistinct[attachmentHeader];
  if (marker?.length !== 1 || marker[0] !== "1") throw new HttpError(403, "Missing attachment request header");
  const branch = await agent.conversation(branchId);
  if (!branch) throw new HttpError(404, "Conversation not found");
  if (fileId) {
    const entry = await attachmentEntry(branch, positiveInt(messageId!, "entry ID") as EntryId, ctx);
    const file = entry && entryAttachments(entry).find(item => item.id === fileId);
    if (!entry || !file) throw new HttpError(404, "Attachment not found in this branch");
    const { handle } = await agent.uploads.open(entry.id, file).catch(error => {
      console.error("Could not download attachment:", error);
      throw new HttpError(503, "Attachment unavailable on the host");
    });
    try {
      // RFC 8187; the fallback is constant and even quotes/percent escapes never reach an unquoted header field.
      const encodedName = encodeURIComponent(file.name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": file.size,
        "Content-Disposition": `attachment; filename="attachment"; filename*=UTF-8''${encodedName}`,
      });
      await pipeline(handle.createReadStream({ autoClose: false }), res);
    } finally {
      await handle.close();
    }
    return;
  }
  if (draftId) {
    await agent.uploads.discard(branch.id, draftId);
    res.writeHead(204).end();
    return;
  }
  const types = req.headersDistinct["content-type"];
  if (types?.length !== 1 || types[0] !== "application/octet-stream" || req.headers["content-encoding"] !== undefined) {
    throw new HttpError(415, "Expected unencoded application/octet-stream");
  }
  const names = req.headersDistinct[attachmentNameHeader];
  const name = uploadName(names?.length === 1 ? names[0] : undefined);
  const length = req.headers["content-length"];
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once("close", onClose);
  const deadline = setTimeout(() => { controller.abort(); req.destroy(); }, attachmentTimeoutMs).unref();
  try {
    const file = await agent.uploads.stage(branch.id, name, length === undefined ? undefined : Number(length),
      req.iterator({ destroyOnReturn: false }), controller.signal);
    sendJson(res, 201, file);
  } finally {
    clearTimeout(deadline);
    res.off("close", onClose);
  }
}

async function conversationPage(conversation: Conversation, params: URLSearchParams) {
  const limit = positiveInt(params.get("limit"), "limit", maxPage) ?? defaultPage;
  const before = positiveInt(params.get("before"), "before");
  const watch = await conversation.watch(ctx, { min: limit, max: limit });
  const { type: _type, live: _live, ...state } = streamState(watch.value);
  await watch.stop();
  if (before === undefined) return state;

  return { ...state, ...await transcriptPage(conversation, ctx, limit, before) };
}

async function handleHttp(
  agent: AgentHost, health: Health, req: IncomingMessage, res: ServerResponse,
  tailscale?: URL, shutdown?: (res: ServerResponse) => void, upgrade?: (conversation: Conversation) => Promise<void>,
) {
  // Fonts use anonymous CORS from the sandbox: exact asset URLs only, with no credentials.
  const sandboxFont = req.method === "GET" && brandFontPaths.includes(req.url ?? "")
    && req.headers.cookie === undefined && req.headers.authorization === undefined;
  const { url: { pathname, searchParams }, origin } = requestUrl(req, tailscale, sandboxFont);
  const rawPath = req.url!.split("?", 1)[0];
  if (isPagesPath(pathname) || isPagesPath(rawPath)) {
    if (rawPath !== pathname) throw new HttpError(404, "Not found");
    if (!agent.pages) {
      // An open chat tab must not mistake a storage outage for an empty library.
      if (pathname === pagesLibraryApi && req.method === "GET") throw new HttpError(503, "Pages unavailable");
      throw new HttpError(404, "Not found");
    }
    await agent.pages.handle(req, res, pathname, origin);
    return;
  }
  if (pathname === "/api/shutdown" && shutdown) {
    requireMethod(req, res, "POST");
    const marker = req.headersDistinct[shutdownHeader];
    if (marker?.length !== 1 || marker[0] !== "1") throw new HttpError(403, `Expected ${shutdownHeader}: 1`);
    shutdown(res);
    return;
  }
  if (pathname === "/health") {
    requireMethod(req, res, "GET");
    const appProblems = await agent.appProblems();
    sendJson(res, 200, { ...health, ...await agent.modelStatus(), ...(appProblems.length ? { appProblems } : {}) });
    return;
  }
  if (pathname === "/api/models") {
    requireMethod(req, res, "GET");
    sendJson(res, 200, { models: agent.models() });
    return;
  }
  if (pathname === "/" || pathname === "/index.html") {
    requireMethod(req, res, "GET");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...brandHeaders,
      ...(agent.pages && { "Content-Security-Policy": `${brandHeaders["Content-Security-Policy"]}; frame-src 'self'` }),
    });
    res.end(pageHtml(!!agent.pages));
    return;
  }
  const appRoute = /^\/apps\/([^/]+)(\/.*)?$/.exec(pathname);
  if (appRoute) {
    for (const [name, value] of Object.entries(pageHeaders)) res.setHeader(name, value);
    res.setHeader("Cache-Control", "no-store");
    const [, id, path = "/"] = appRoute;
    const app = agent.app(id);
    if (!app) throw new HttpError(404, "App is not available; see /health or send /connect for details");
    if (path === "/web.ts") {
      requireMethod(req, res, "GET");
      // The URL is supplied by the reviewed module, not derived from the request.
      const script = app.web ? stripTypeScriptTypes(await readFile(app.web, "utf8")) : "export const steps = [];";
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(script);
    } else {
      await app.handle(req, res, path);
    }
    return;
  }
  // The UI assets are served from explicit lists: no path from the request reaches a file.
  const asset = brandAssets.get(pathname) ?? pageAssets.get(pathname);
  if (asset) {
    requireMethod(req, res, "GET");
    res.writeHead(200, {
      "Content-Type": asset.type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      ...(sandboxFont && { "Access-Control-Allow-Origin": "null" }),
    });
    res.end(asset.body);
    return;
  }
  const script = pathname === "/app.js" ? pageJs({
    appHostnames: tailscale ? [...loopbackNames, tailscale.hostname] : loopbackNames,
    chatOrigins: chatServiceOrigins(req.socket.localPort!, tailscale),
    pagesAvailable: !!agent.pages,
  }) : Object.hasOwn(pageModules, pathname) ? pageModules[pathname] : undefined;
  if (script !== undefined) {
    requireMethod(req, res, "GET");
    res.writeHead(200, {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(script);
    return;
  }
  if (pathname === "/api/branches") {
    requireMethod(req, res, "GET", "POST");
    if (req.method === "POST") {
      const { title, role } = await jsonBody(req);
      sendJson(res, 201, await agent.newBranch(title, role));
    } else {
      sendJson(res, 200, await agent.branches({ includeLatestMessage: true }));
    }
    return;
  }
  if (pathname.startsWith(piRunApiPath) || rawPath.startsWith(piRunApiPath)) {
    for (const [name, value] of Object.entries(pageHeaders)) res.setHeader(name, value);
    res.setHeader("Cache-Control", "no-store");
    requireMethod(req, res, "GET");
    const site = req.headers["sec-fetch-site"];
    if (site === "cross-site" || site === "same-site") throw new HttpError(403, "Run inspection is same-origin only");
    const [id, action, extra] = pathname.slice(piRunApiPath.length).split("/");
    if (rawPath !== pathname || !piRunId.test(id) || extra !== undefined) throw new HttpError(400, "Invalid Pi run path");
    if (action === undefined && req.url === pathname) {
      const snapshot = await agent.runs.snapshot(id);
      if (!snapshot) throw new HttpError(404, "Pi run archive unavailable (not found, removed, or missing its result record)");
      sendJson(res, 200, snapshot);
      return;
    }
    if (action !== "inspect" && action !== "preview" && action !== "download") throw new HttpError(400, "Unknown run inspection route");
    if (site !== undefined && site !== "same-origin") throw new HttpError(403, "Run inspection is same-origin only");
    const marker = req.headersDistinct[piRunInspectionHeader];
    // A native download streams to disk without a giant Blob in the browser. Only a user-activated
    // navigation from this origin (not opaque-origin Pages, a cross-site link, or a direct URL) can do this.
    const download = action === "download" && site === "same-origin"
      && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-user"] === "?1";
    if (!download && (marker?.length !== 1 || marker[0] !== "1")) throw new HttpError(403, "Missing run inspection request header");
    const read = await agent.runs.inspect(id, action, searchParams);
    if (read.inspection) {
      sendJson(res, 200, read.inspection);
    } else {
      const { file, name, start, size, end, version } = read.artifact;
      try {
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": `attachment; filename="${name}"`,
          "Content-Length": size,
          "X-Aipatty-Artifact-End": end,
          "X-Aipatty-Artifact-Version": version,
        });
        if (size) await pipeline(file.createReadStream({ start, end: start + size - 1, autoClose: false }), res);
        else res.end();
      } finally {
        await file.close();
      }
    }
    return;
  }
  // The root's model and thinking level, kept from step 1 for the CLI's defaults.
  if (pathname === "/api/model" || pathname === "/api/thinking") {
    requireMethod(req, res, "PUT");
    const root = (await agent.conversation("root"))!;
    await (pathname === "/api/model" ? setModel(agent, root, req) : setThinking(agent, root, req));
    sendJson(res, 200, await agent.modelStatus(root));
    return;
  }
  const attachments = /^\/api\/conversations\/(root|[1-9]\d*)\/attachments(?:\/([a-f0-9]{32})|\/([1-9]\d*)\/([a-f0-9]{32}))?$/.exec(pathname);
  if (attachments) {
    if (req.url !== pathname) throw new HttpError(404, "Not found");
    await handleAttachments(agent, req, res, attachments[1], attachments[2], attachments[3], attachments[4]);
    return;
  }
  const schedules = /^\/api\/conversations\/(root|[1-9]\d*)\/schedules(?:\/([1-9]\d*))?$/.exec(pathname);
  if (schedules || pathname === "/api/schedules") {
    if (!schedules) {
      requireMethod(req, res, "GET");
      sendJson(res, 200, await agent.scheduleSummary());
      return;
    }
    const [, branch, job] = schedules;
    requireMethod(req, res, ...(job ? ["DELETE", "PATCH"] : ["GET"]));
    const target = await agent.conversation(branch);
    if (!target) throw new HttpError(404, "Conversation not found");
    if (!job) sendJson(res, 200, await agent.listSchedules(target));
    else {
      const id = positiveInt(job, "schedule ID")!;
      if (req.method === "PATCH") sendJson(res, 200, await agent.editSchedule(target, id, schedulePatch(await jsonBody(req))));
      else sendJson(res, 200, await agent.cancelSchedule(target, id));
    }
    return;
  }
  const delegations = /^\/api\/conversations\/(root|[1-9]\d*)\/delegations(?:\/([^/]+))?$/.exec(pathname);
  if (delegations) {
    const [, parent, id] = delegations;
    requireMethod(req, res, ...(id ? ["GET", "DELETE"] : ["GET", "POST"]));
    const target = await agent.conversation(parent);
    if (!target) throw new HttpError(404, "Conversation not found");
    if (id) {
      const task = req.method === "GET" ? (await agent.listDelegations(target, ctx, id))[0] : await agent.cancelDelegation(target.id, id);
      sendJson(res, 200, task);
    } else if (req.method === "POST") {
      const { branch, message, requestId } = await jsonBody(req);
      if (typeof branch !== "number") throw new HttpError(400, "Expected a numeric delegate branch ID");
      if (requestId !== undefined && (typeof requestId !== "string" || !delegationRequestId.test(requestId))) {
        throw new HttpError(400, "Expected requestId to be a lowercase UUID");
      }
      // This creates a durable task record; its status says whether the delegate input was admitted.
      sendJson(res, 201, await agent.delegate(target.id, branch, message, { requestId }));
    } else sendJson(res, 200, { tasks: await agent.listDelegations(target) });
    return;
  }
  const route = /^\/api\/conversations\/([^/]+)(?:\/(messages|route-message|abort|fork|archive|title|role|model|thinking|search))?$/.exec(pathname);
  if (!route) throw new HttpError(404, "Not found");
  const [, id, action] = route;
  const method = !action || action === "search" ? "GET"
    : ["title", "role", "model", "thinking"].includes(action) ? "PUT" : "POST";
  requireMethod(req, res, method);
  const conversation = await agent.conversation(id);
  if (!conversation) throw new HttpError(404, "Conversation not found");

  if (action === "route-message") {
    // Operator identity comes from this private API and the source path, never sender fields or text.
    // Routed prose is not an app/upgrade command in either branch.
    try {
      sendJson(res, 202, await agent.routeOperator(conversation.id, operatorRoute(await jsonBody(req))));
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      sendJson(res, error.status, { error: error.message, notAccepted: true });
    }
  } else if (action === "messages") {
    const body = await jsonBody(req);
    const files = uploadIds(body.attachments);
    const isUpgrade = isUpgradeCommand(body.content);
    const command = appCommand(body.content);
    if (files.length && (isUpgrade || command)) throw new HttpError(400, "Send this command without attachments");
    if (isUpgrade) {
      // The operator's command, not a message: no model turn runs for it.
      if (!upgrade) throw new HttpError(409, "This server cannot upgrade itself");
      await upgrade(conversation);
      sendJson(res, 202, { upgrade: "started" });
      return;
    }
    const draft = messageDraft(body, files.length > 0);
    if (command) {
      sendJson(res, 202, { notice: await agent.appCommand(conversation, command) });
      return;
    }
    const submission = await agent.submit(conversation, draft, undefined, files);
    sendJson(res, 202, { submissionId: submission.id });
  } else if (action === "abort") {
    await agent.abort(conversation);
    sendJson(res, 200, { ok: true });
  } else if (action === "fork") {
    const { title, role, at } = await jsonBody(req);
    if (typeof title !== "string") throw new HttpError(400, "Expected title");
    if (at !== undefined && (typeof at !== "number" || !Number.isSafeInteger(at) || at < 1)) {
      throw new HttpError(400, "at must be an entry ID");
    }
    sendJson(res, 201, await agent.fork(conversation, { title, role, at }));
  } else if (action === "archive") {
    await agent.archive(conversation);
    sendJson(res, 200, { ok: true });
  } else if (action === "title") {
    const { title } = await jsonBody(req);
    if (typeof title !== "string") throw new HttpError(400, "Expected title");
    await agent.rename(conversation, title);
    sendJson(res, 200, await agent.branch(conversation));
  } else if (action === "role") {
    const { role } = await jsonBody(req);
    await agent.setRole(conversation, role);
    sendJson(res, 200, await agent.branch(conversation));
  } else if (action === "model") {
    await setModel(agent, conversation, req);
    sendJson(res, 200, await agent.branch(conversation));
  } else if (action === "thinking") {
    await setThinking(agent, conversation, req);
    sendJson(res, 200, await agent.branch(conversation));
  } else if (action === "search") {
    const query = searchParams.get("q") ?? "";
    if (!query.trim() || query.length > 200) throw new HttpError(400, "Expected q of 1 to 200 characters");
    const limit = positiveInt(searchParams.get("limit"), "limit", maxPage);
    const before = positiveInt(searchParams.get("before"), "before");
    sendJson(res, 200, await agent.search(conversation, query, { limit, before }));
  } else {
    const [page, branch, totalCost] = await Promise.all([
      conversationPage(conversation, searchParams), agent.branch(conversation), agent.totalCost(),
    ]);
    sendJson(res, 200, { ...page, branch, totalCost });
  }
}

async function setModel(agent: AgentHost, conversation: Conversation, req: IncomingMessage): Promise<void> {
  const body = await jsonBody(req);
  const { modelId } = body;
  if (typeof modelId !== "string" || !modelId.trim()) throw new HttpError(400, "Expected modelId");
  let provider = body.provider;
  if (provider === undefined) {
    const matches = agent.models().filter(model => model.modelId === modelId);
    if (!matches.length) throw new HttpError(400, "Unknown modelId; list available models with 'aipatty models'");
    if (matches.length > 1) throw new HttpError(400, "Ambiguous modelId; specify provider");
    provider = matches[0].provider;
  }
  if (typeof provider !== "string" || !provider.trim()) throw new HttpError(400, "Expected provider");
  await agent.setModel({ provider, modelId }, conversation);
}

async function setThinking(agent: AgentHost, conversation: Conversation, req: IncomingMessage): Promise<void> {
  const { level } = await jsonBody(req);
  if (typeof level !== "string") throw new HttpError(400, "Expected level");
  await agent.setThinking(level, conversation);
}

async function stream(agent: AgentHost, socket: WebSocket, streams: Streams, conversation: Conversation, submission?: Submission): Promise<void> {
  const controller = new AbortController();
  const context = withAbortSignal(controller.signal, ctx);
  streams.controllers.add(controller);
  streams.alive.add(socket);
  socket.on("pong", () => streams.alive.add(socket));
  socket.on("close", () => {
    streams.controllers.delete(controller);
    controller.abort();
  });
  socket.on("error", () => socket.terminate());
  socket.on("message", () => socket.close(1008, "Stream is read-only"));
  // A frame that cannot be written means the client is gone, or was dropped by the heartbeat: end the stream, not fail it.
  const send = (value: StreamFrame) => new Promise<void>(resolve => {
    if (socket.readyState !== WebSocket.OPEN) {
      resolve();
      return;
    }
    socket.send(JSON.stringify(value), error => {
      if (error) {
        controller.abort();
        socket.terminate();
      }
      resolve();
    });
  });

  try {
    const watch = await conversation.watch(context, { min: defaultPage, max: defaultPage });
    // Send the attachment value first; the watch folds changes while a client is slow.
    let sent = watch.value;
    const state = streamState(sent);
    const initial = agent.branchApps(conversation).then(apps => send({ ...state, apps }));
    // Admission/settlement happens on the delegate's branch, not this conversation watch. Fold commits while
    // the client is slow and re-read durable state, including after reconnect. Never submit a parent input.
    let dirty = false, sendingTasks = false, lastTasks = "[]";
    const failTasks = (error: unknown) => {
      if (controller.signal.aborted) return;
      console.error("Delegation stream error:", error);
      controller.abort();
      socket.close(1011, "Delegation stream failed");
    };
    const updateTasks = () => {
      dirty = true;
      if (sendingTasks || controller.signal.aborted) return;
      sendingTasks = true;
      void initial.then(async () => {
        while (dirty && !controller.signal.aborted) {
          dirty = false;
          const tasks = await agent.listDelegations(conversation, context);
          const rendered = JSON.stringify(tasks);
          if (lastTasks !== rendered) {
            lastTasks = rendered;
            await send({ type: "delegations", tasks });
          }
        }
      }).catch(failTasks).finally(() => {
        sendingTasks = false;
        if (dirty && !controller.signal.aborted) updateTasks();
      });
    };
    if (controller.signal.aborted) return;
    const tasksWatch = agent.onDelegations(conversation.id, updateTasks);
    controller.signal.addEventListener("abort", tasksWatch.detach, { once: true });
    void tasksWatch.ready.catch(failTasks);
    updateTasks();
    watch.start(async call => {
      if (call.kind !== "value") return;
      // A partial answer changes only the live document; do not serialise the whole window again for it.
      const frame = streamUpdate(sent, call.value);
      sent = call.value;
      await initial;
      // Durable watches its own documents, not BranchDoc. App changes always append an operator notice.
      if (frame.type === "state" || frame.appended.some(entry => entry.kind === appEntryKind)) {
        frame.apps = await agent.branchApps(conversation);
      }
      await send(frame);
    });
    void watch.closed.then(end => {
      if (!controller.signal.aborted) socket.close(end.kind === "ended" ? 1001 : 1011, "Stream ended");
    });
    await initial;
    if (!submission) return;

    const result = await submission.wait(context);
    if (result.status === "unanswered") {
      await send({
        type: "settled", submissionId: result.id, status: "unanswered", reason: result.reason, detail: result.detail,
      });
    } else if (result.type === "input") {
      const { items: [entry] } = await conversation.entries(
        { minEntryId: result.answer, maxEntryId: result.answer }, 1, undefined, context,
      );
      const answer = entry?.model?.[0];
      if (!answer || answer.role !== "assistant") throw new Error("Missing settled answer");
      await send({ type: "settled", submissionId: result.id, status: "done", answer: messageText(answer) });
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error("Stream error:", error);
      socket.close(1011, "Stream failed");
    }
  }
}

async function handleUpgrade(
  agent: AgentHost, wss: WebSocketServer, streams: Streams, req: IncomingMessage, socket: Duplex, head: Buffer,
  tailscale?: URL,
) {
  const { url: { pathname, searchParams } } = requestUrl(req, tailscale);
  const route = /^\/api\/conversations\/([^/]+)\/stream$/.exec(pathname);
  if (!route) throw new HttpError(404, "Not found");
  const conversation = await agent.conversation(route[1]);
  if (!conversation) throw new HttpError(404, "Conversation not found");

  const id = positiveInt(searchParams.get("submissionId"), "submissionId");
  let submission: Submission | undefined;
  if (id !== undefined) {
    // Waiting resumes scheduling, which would run work blocked on an unavailable model.
    await agent.assertRunning();
    submission = await agent.harness.submission(id as SubmissionId, ctx);
    const status = await submission?.status(ctx);
    if (!status || status.conversationId !== conversation.id || status.type !== "input") {
      throw new HttpError(404, "Submission not found");
    }
  }
  if (!socket.destroyed) {
    wss.handleUpgrade(req, socket, head, ws => { void stream(agent, ws, streams, conversation, submission); });
  }
}

/** Process identity returned by /health. */
export interface Health {
  ok: true;
  commit: string;
  startedAt: string;
  version: string;
  pid?: number;
  /** What the startup health check found wrong; empty when the release has what it needs. */
  problems?: string[];
}

/**
 * Serve the root (or any conversation ID) over HTTP and WebSocket, on loopback only. Each stream is pinged every
 * `heartbeatMs` and dropped if it has not answered by the next ping, so a client that vanished without closing does
 * not linger.
 */
export async function startApi(agent: AgentHost, health: Health, port: number, {
  heartbeatMs = defaultHeartbeatMs, tailscaleOrigin, onShutdown, onUpgrade,
}: { heartbeatMs?: number; tailscaleOrigin?: string; onShutdown?: (() => void) | "launch-agent"; onUpgrade?: (conversation: Conversation) => Promise<void> } = {}) {
  const tailscale = tailscaleOrigin === undefined ? undefined : new URL(tailscaleOrigin);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const streams: Streams = { controllers: new Set(), alive: new WeakSet() };
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!streams.alive.delete(ws)) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }, heartbeatMs).unref();
  let shutdownPending = false;
  const shutdown = onShutdown && ((res: ServerResponse) => {
    if (onShutdown === "launch-agent") throw new HttpError(409, "Stop the aipatty LaunchAgent with launchctl bootout from its GUI session");
    if (shutdownPending) throw new HttpError(409, "Shutdown already requested");
    shutdownPending = true;
    const stop = () => {
      clearTimeout(deadline);
      res.off("finish", stop).off("close", stop);
      onShutdown();
    };
    // Normally finish hands the acknowledgement to the OS before close() destroys sockets. A disconnected
    // client or a write stuck behind an earlier pipelined response must not block an accepted shutdown.
    const deadline = setTimeout(stop, 1_000).unref();
    res.once("finish", stop).once("close", stop);
    res.shouldKeepAlive = false;
    sendJson(res, 202, { status: "shutdown-requested" });
  });
  // Let the upload's shorter body deadline own cleanup, even if the headers took their full allowance.
  const server = createServer({ requestTimeout: headersTimeoutMs + attachmentTimeoutMs, headersTimeout: headersTimeoutMs }, (req, res) => {
    void handleHttp(agent, health, req, res, tailscale, shutdown, onUpgrade).catch(error => {
      if (res.destroyed) return;
      const { status, message } = errorResponse(error);
      // A handler can fail after writing. End that response rather than trying to send its headers again.
      if (res.headersSent) { res.destroy(); return; }
      if (!req.complete) res.shouldKeepAlive = false;
      sendJson(res, status, { error: message });
    });
  });
  const upgrading = new Set<Duplex>();
  server.on("upgrade", (req, socket, head) => {
    const onError = () => socket.destroy();
    socket.on("error", onError);
    upgrading.add(socket);
    void handleUpgrade(agent, wss, streams, req, socket, head, tailscale).catch(error => {
      if (socket.destroyed) return;
      const { status, message } = errorResponse(error);
      const body = JSON.stringify({ error: message });
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nContent-Type: application/json\r\n`
        + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    }).finally(() => {
      upgrading.delete(socket);
      socket.off("error", onError);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, LOOPBACK, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  let closing: Promise<void> | undefined;
  return {
    port: address.port,
    /** Where the listener is bound. */
    address: { address: address.address, family: address.family, port: address.port },
    close() {
      return closing ??= new Promise<void>(resolve => {
        clearInterval(heartbeat);
        // Before any socket closes: the harness may close, and reject a stream's wait, ahead of the close events.
        for (const controller of streams.controllers) controller.abort();
        server.close(() => resolve());
        server.closeAllConnections();
        for (const socket of upgrading) socket.destroy();
        for (const ws of wss.clients) ws.terminate();
        wss.close();
      });
    },
  };
}
