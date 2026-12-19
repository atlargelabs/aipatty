import { BACKGROUND_CONTEXT as ctx, type Context } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  AgentDoc, configure, createRegistry, defineExtension, Harness, LiveDoc, ROOT_CONVERSATION_ID, UsageDoc,
  type Conversation, type ConversationId, type EntryId, type InputSubmissionDraft, type ModelRef, type Submission,
  ToolTask, type ToolExecutionApi, type ToolTaskInput,
  type ConversationRecord, type Cursor, type EntryRecord, type Extension, type Page, type SetTimer, type SubmissionId, type TaskId, type Tx, type UsageState,
} from "@earendil-works/pi-durable";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { accountsApp } from "./apps/accounts/index.ts";
import { appId, type ConnectedApp, type OpenApp } from "./apps/app.ts";
import { gymApp } from "./apps/gym/index.ts";
import { BranchDoc, branchTitle, thinkingLevels, validTitle, type ArchiveOutcome, type BranchInfo, type BranchState, type SearchMatch } from "./branches.ts";
import type { Config } from "./config.ts";
import { cancelDelegation, DelegationDoc, delegationId, delegationRecord, delegationRequestPrefix, delegationView,
  finishDelegation, listDelegations, observeDelegations, reportDelegation } from "./delegations.ts";
import { HttpError } from "./http.ts";
import { ownDataDir } from "./ownership.ts";
import { openModels } from "./models.ts";
import { assertRouteTitle, OperatorRouteDoc, operatorRoutePrefix, routeDigest } from "./operator-route.ts";
import { openPages, type Pages } from "./pages/index.ts";
import { branchIdentity, branchInput, branchRole, operatorRouteDraft, peerDraft, PeerCallDoc, peerMessage, peerRequestPrefix, quoteNonPeerDraft,
  type PeerBirth, type PeerDelivery } from "./peers.ts";
import { openPiRuns, type PiRuns } from "./pi-run.ts";
import { piExtension } from "./pi-tool.ts";
import { appEntryKind, connectCommand, disconnectCommand, failureText, promptAttribution, transcriptText, usageCost, type AppCommand } from "./protocol.ts";
import { cancelBranchSchedules, cancelSchedule, createSchedule, editSchedule, expireScheduleDeadlines, hasHeldClockSlot, hasPendingBranchSchedules,
  listSchedules, placeMessageReminder, releaseHeldClockSlot, scheduleChatList, scheduleRecovery, scheduleRequestPrefix, scheduleSummary,
  scheduleTaskKind, scheduling, withdrawHeldSchedules,
  type ScheduleDispatch, type SchedulePatch, type ScheduleTools,
} from "./schedules.ts";
import { operatorRouteReceiptKind, type Delegation, type DelegationReport, type OperatorRoute, type Schedule } from "./web/shared.ts";
import { queued, treeExtension } from "./tools.ts";
import { latestMessageReader } from "./transcript.ts";
import { Uploads, uploadsExtension } from "./uploads.ts";
import { webTools } from "./web-tools.ts";

/** Reviewed modules only; not runtime configuration. */
const connectedApps: readonly ConnectedApp[] = [gymApp, accountsApp];

interface HostOptions {
  // Test fixtures, scripted Faux model and clock.
  apps?: readonly ConnectedApp[];
  models?: Models;
  now?: () => number;
  setTimer?: SetTimer;
  scheduleClockCheckMs?: number;
  // An upgrade candidate must not post scheduled inputs before the upgrade is committed.
  deferSchedules?: boolean;
}

/** Defaults for the root and new independent branches. `model set` and `thinking set` change saved values. */
const newRoot = { model: { provider: "openai", modelId: "gpt-6.2-sol" }, thinkingLevel: "high" } as const;
const fauxModel = { provider: "faux", modelId: "faux-1" };
const searchScanPage = 200;

export interface ModelStatus {
  modelStatus: "available" | "unavailable";
  model: ModelRef | null;
  thinking: ModelThinkingLevel;
}

export interface AgentHost {
  harness: Harness;
  uploads: Uploads;
  /** Instance-wide, absent only if Pages failed to open at startup. */
  pages?: Pages;
  app(id: string): OpenApp | undefined;
  appProblems(): Promise<string[]>;
  branchApps(conversation: Conversation): Promise<string[]>;
  /** An operator command and its transcript notice, without a model turn. */
  appCommand(conversation: Conversation, command: AppCommand): Promise<string>;
  /** Managed Pi runs, each owned by its conversation branch. */
  runs: PiRuns;
  /** Stop all active Pi runs, leaving interrupted results to the next start, then close the harness. */
  close(): Promise<void>;
  /** `root` or a branch's numeric ID; task-owned conversations are not branches. */
  conversation(id: string): Promise<Conversation | undefined>;
  /** A branch's saved model and thinking level, and whether the local catalog has that model; the root by default. */
  modelStatus(conversation?: Conversation): Promise<ModelStatus>;
  models(): { provider: string; modelId: string; name: string }[];
  /**
   * `setModel`, `setThinking` and `submit` wait behind aborts on their own branch. Given the caller's `context`,
   * a call whose context was cancelled while it waited rejects when its turn comes and changes nothing.
   */
  setModel(model: ModelRef & { thinkingLevel?: ModelThinkingLevel }, conversation?: Conversation, context?: Context): Promise<void>;
  setThinking(level: string, conversation?: Conversation, context?: Context): Promise<void>;
  /** Oldest first, with whole-session spend. Only startup checks include archived branches. */
  branches(options?: { includeArchived?: boolean; includeLatestMessage?: boolean }): Promise<{ branches: BranchInfo[]; totalCost: number }>;
  branch(conversation: Conversation): Promise<BranchInfo>;
  newBranch(title: unknown, role?: unknown): Promise<BranchInfo>;
  createToolBranch(call: ToolExecutionApi, options: { title: string; role?: string; fork?: { from?: number; at?: number }; delegateMessage?: string }, context: Context): Promise<PeerBirth>;
  sendPeer(call: ToolExecutionApi, destination: number, body: string, context: Context): Promise<PeerDelivery>;
  routeOperator(source: ConversationId, route: OperatorRoute): Promise<{ destination: number; submissionId: SubmissionId }>;
  delegate(parent: ConversationId, destination: number, message: unknown,
    options?: { context?: Context; call?: ToolExecutionApi; requestId?: string }): Promise<Delegation>;
  reportDelegation(call: ToolExecutionApi, id: string, result: DelegationReport, context: Context): Promise<Delegation>;
  cancelDelegation(parent: ConversationId, id: string, context?: Context): Promise<Delegation>;
  listDelegations(target: Conversation, context?: Context, id?: string): Promise<Delegation[]>;
  onDelegations(parent: ConversationId, changed: () => void): { detach(): void; ready: Promise<void> };
  archive(conversation: Conversation): Promise<void>;
  /** The narrower chat policy: protect the caller, and never cancel schedules or hide active work. */
  archiveForTool(id: number, caller: ConversationId, context: Context): Promise<ArchiveOutcome>;
  listSchedules(conversation: Conversation): ReturnType<typeof listSchedules>;
  scheduleSummary(): Promise<Awaited<ReturnType<typeof scheduleSummary>>>;
  editSchedule(conversation: Conversation, id: number, patch: SchedulePatch): Promise<Schedule>;
  cancelSchedule(conversation: Conversation, id: number): Promise<Schedule>;
  enableSchedules(): void;
  /**
   * Start a branch from `from`'s history through entry `at`, with `from`'s current model and thinking level. Without
   * `at`, the history through its newest entry, or through the newest one below `before`. No such entry starts an
   * empty branch.
   */
  fork(from: Conversation, options: { title: string; role?: unknown; at?: number; before?: number }, context?: Context): Promise<BranchInfo>;
  rename(conversation: Conversation, title: string): Promise<void>;
  setRole(conversation: Conversation, role: unknown): Promise<void>;
  /** Newest matches first; `before` continues below an entry ID, and the result's `before` is where the next page starts. */
  search(conversation: Conversation, query: string, options?: { limit?: number; before?: number }):
    Promise<{ matches: SearchMatch[]; before: number | null }>;
  totalCost(): Promise<number>;
  submit(conversation: Conversation, draft: InputSubmissionDraft, context?: Context, files?: readonly string[]): Promise<Submission>;
  /** Withdraw queued inputs and abort the running turn; resolves once the conversation is idle. */
  abort(conversation: Conversation): Promise<void>;
  /** Throw 409 unless scheduling runs: a wait or an abort would resume work blocked on an unavailable model. */
  assertRunning(): Promise<void>;
  /** Throw 409 unless scheduling runs and the branch's saved model is available. */
  assertAvailable(conversation?: Conversation): Promise<void>;
  /**
   * Throw 409 unless every branch is idle and no `pi` run is active. Otherwise no message is admitted until the
   * returned function is called: an upgrade must not stop the server in the middle of new work.
   */
  reserveUpgrade(): Promise<() => void>;
}

/** Open paused, so an unavailable saved model never executes interrupted work. */
export async function openHost(config: Config, options: HostOptions = {}): Promise<AgentHost> {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const release = ownDataDir(config.dataDir);
  try {
    const agent = await openOwnedHost(config, options);
    void agent.harness.closed.then(release);
    return agent;
  } catch (error) {
    release();
    throw error;
  }
}

function branchRef(id: number): string {
  return id === ROOT_CONVERSATION_ID ? "" : ` --branch ${id}`;
}

/** Select an immutable fork point and check that its last assistant tool exchange has every result. */
async function forkPoint(from: Conversation, at: number | undefined, before: number | undefined, context: Context): Promise<EntryId | undefined> {
  const last = at ?? (before === undefined ? undefined : before - 1);
  const query = last === undefined ? {} : { maxEntryId: last as EntryId };
  const results = new Set<string>();
  let cursor: Cursor | undefined;
  let point: EntryId | undefined;
  do {
    context.abortSignal?.throwIfAborted();
    const page: Page<EntryRecord, Cursor> = await from.entries(query, 50, cursor, context);
    if (cursor === undefined) {
      point = page.items[0]?.id;
      if (at !== undefined && point !== at) throw new HttpError(400, `Entry ${at} is not in branch ${from.id}`);
      if (point === undefined) return undefined;
    }
    let groups = page.items.map(entry => entry.model ?? []);
    cursor = page.next;
    if (page.items.some(entry => entry.head !== undefined || entry.edits?.length)) {
      // A reset, compaction or edit changes which messages contribute. Ask Durable for the active history *before*
      // it synthesizes missing tool results. Ordinary histories only scan back to the most recent assistant.
      groups = (await from.context(context, { at: point })).contributions.toReversed();
      results.clear();
      cursor = undefined;
    }
    for (const group of groups) {
      for (let i = group.length - 1; i >= 0; i--) {
        const message = group[i];
        if (message.role === "toolResult") results.add(message.toolCallId);
        if (message.role !== "assistant" || ["aborted", "deferred", "error"].includes(message.stopReason)) continue;
        if (message.content.some(part => part.type === "toolCall" && !results.has(part.id))) {
          throw new HttpError(400, `Cannot fork at entry ${point}: tool exchange is incomplete; choose an earlier entry or wait for all tool results.`);
        }
        return point;
      }
    }
  } while (cursor);
  return point;
}

/** A nested codemode call has no entry of its own. Anchor at its outer model-issued call. */
async function toolCallEntry(call: ToolExecutionApi, context: Context): Promise<EntryId> {
  let id = call.taskId;
  for (;;) {
    const task = await call.getTask(id, context);
    if (!task || task.kind !== ToolTask.definition.name || task.conversationId !== call.conversationId) {
      throw new Error("Cannot find this tool call's entry; refusing an unsafe self-fork.");
    }
    const input = task.input as ToolTaskInput;
    if (input.kind === "model") return input.assistant;
    id = input.parent;
  }
}

async function openOwnedHost(config: Config, {
  apps: modules = connectedApps, models: scriptedModels, now = Date.now, setTimer, scheduleClockCheckMs = 30_000,
  deferSchedules = false,
}: HostOptions): Promise<AgentHost> {
  const models = scriptedModels ?? await openModels(config);
  // Before any conversation resumes: stop and clean up runs the previous process left behind.
  const runs = await openPiRuns(config);
  await mkdir(config.workDir, { recursive: true, mode: 0o700 });
  const storage = await openNodeSqliteStorage(join(config.dataDir, "aipatty.sqlite"));
  const registry = createRegistry();
  // This hook maps peer envelopes to the prepared user-message positions before any other hook rewrites them.
  registry.install(branchIdentity(() => harness));
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
  // The model's own tools work in `work/`, for inspection and scratch files. Work meant for a PR goes through `pi`.
  registry.install(createCodingTools());
  registry.install(createCodemodeExtension({ sandbox }));
  registry.install(createToolSearchExtension());
  const web = webTools();
  registry.install(web.extension);
  registry.install(piExtension(() => runs));
  let uploads: Uploads;
  registry.install(uploadsExtension(() => uploads, (id, context) => harness.conversation(id, context)));
  // The tools need the host, which needs the open Harness: they reach it through this binding.
  let host: AgentHost | undefined;
  let dispatch: ScheduleDispatch;
  let scheduleTools: ScheduleTools;
  const schedules = scheduling((...args) => dispatch(...args), () => scheduleTools);
  registry.install(schedules.extension);
  registry.install(treeExtension(() => {
    if (!host) throw new Error("aipatty is still starting");
    return host;
  }));
  const pages = openPages(config.dataDir);
  if (pages) registry.install(pages.extension);
  // An implicit default selects *every* installed extension, even on old conversations.
  const extensions = registry.snapshot().installed();
  const apps = new Map<string, { title: string; instructions: string; opened: OpenApp; extension: Extension }>();
  const appFailures = new Map<string, string>();
  const appsDir = join(config.dataDir, "apps");
  const appPath = (id: string) => appId.test(id) ? join(appsDir, id) : appsDir;
  const unavailableApp = (id: string) => appFailures.get(id)
    ?? `${JSON.stringify(id)} is not included in this release (${appPath(id)}). Install a release with it or use ${disconnectCommand} ${id}.`;
  const closeApp = (id: string, opened: OpenApp) => {
    try { opened.close(); } catch (error) { console.error(`Could not close app ${id}:`, error); }
  };
  for (const app of modules) {
    const { id } = app;
    if (appFailures.has(id)) continue;
    let opened: OpenApp | undefined;
    try {
      if (!appId.test(id)) throw new Error("ID must contain only lower-case letters and digits");
      if (modules.filter(module => module.id === id).length > 1) throw new Error("Duplicate app ID");
      const prefix = `${id}_`;
      const registered = registry.snapshot();
      const collision = registered.tools().find(({ tool }) => tool.name.startsWith(prefix));
      if (collision) throw new Error(`Tool namespace ${prefix} overlaps ${collision.tool.name}`);
      const dataDir = appPath(id);
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      opened = app.open({ dataDir, chat: {
        async model(branch) {
          const target = await host?.conversation(branch ?? "root");
          if (!target || (branch !== null && !(await host!.branchApps(target)).includes(id))) return undefined;
          const { model } = await host!.modelStatus(target);
          return model ? models.getModel(model.provider, model.modelId) : undefined;
        },
        stream: models.streamSimple.bind(models),
      } });
      const extension = defineExtension({ name: `aipatty.app.${id}`, tools: opened.tools });
      if (registered.extension(extension.name)) throw new Error(`Extension ${extension.name} is already installed`);
      for (const { name } of opened.tools) {
        if (!name.startsWith(prefix) || name.length === prefix.length) throw new Error(`Tool ${name} must be named ${prefix}…`);
      }
      registry.install(extension);
      apps.set(id, { title: app.title, instructions: app.instructions, opened, extension });
    } catch (error) {
      if (opened) closeApp(id, opened);
      const failure = `${JSON.stringify(id)} unavailable at ${appPath(id)}: ${error instanceof Error ? error.message : String(error)}. See server stderr; fix the app and restart.`;
      console.error(failure);
      appFailures.set(id, failure);
    }
  }
  const closeResources = async () => {
    web.close();
    for (const [id, { opened }] of apps) closeApp(id, opened);
    try { pages?.close(); } finally { await sandbox.close(); }
  };
  const harness = await Harness.open(storage, {
    models,
    registry,
    now,
    setTimer,
    env: () => new NodeExecutionEnv({ cwd: config.workDir }),
    settings: { extensions, afterFailedRun: "withdraw" },
    onReport: report => console.error("pi-durable:", report),
  }, ctx).catch(async error => { await closeResources(); throw error; });
  const closed = harness.closed.then(closeResources);
  void closed.catch(error => console.error("Host cleanup failed:", error));
  try {
    const initialAgent = config.faux ? { ...newRoot, model: fauxModel } : newRoot;
    const root = await harness.root(ctx, { agent: initialAgent });
    const branchRecords = async () => {
      const records: ConversationRecord[] = [];
      let cursor: Cursor | undefined;
      do {
        const page: Page<ConversationRecord, Cursor> = await harness.commit(tx => tx.scanConversations({}, 200, cursor), ctx);
        records.push(...page.items.filter(record => !record.owner));
        cursor = page.next;
      } while (cursor);
      return records;
    };
    const markers = async (id: ConversationId) => (await harness.snapshot(BranchDoc, id, ctx))?.apps ?? [];
    const effective = (ids: readonly string[]) => ids.filter(id => apps.has(id));
    const applyAttachment = async (tx: Tx, id: ConversationId, ids: readonly string[]) => {
      const attached = effective(ids).map(id => apps.get(id)!);
      await configure(tx, id, {
        extensions: attached.length ? { add: attached.map(app => app.extension) } : null,
        instructions: attached.map(app => app.instructions).filter(Boolean).join("\n\n") || null,
      });
    };
    // Restore selection and instructions before interrupted work gets a chance to execute.
    const startupBranches = new Set((await branchRecords()).map(({ id }) => id));
    const changedAttachments = new Set<ConversationId>();
    {
      const missing = new Set<string>();
      for (const id of startupBranches) {
        await harness.commit(async tx => {
          const doc = await tx.doc(BranchDoc, id);
          // Version 1 originally stored only a title. The additive field also permits downgrade.
          doc.apps ??= [];
          for (const app of doc.apps) if (!apps.has(app) && !appFailures.has(app)) missing.add(app);
          const agent = await tx.doc(AgentDoc, id);
          const before = JSON.stringify([agent.extensions, agent.instructions]);
          await applyAttachment(tx, id, doc.apps);
          if (before !== JSON.stringify([agent.extensions, agent.instructions])) changedAttachments.add(id);
        }, ctx);
      }
      for (const id of missing) console.error(unavailableApp(id));
    }
    const available = (model: ModelRef | null | undefined) => !!model && !!models.getModel(model.provider, model.modelId);
    const status = async (conversation: Conversation = root, context = ctx): Promise<ModelStatus> => {
      const agent = await conversation.agent(context);
      const saved = agent.model ?? null;
      return { modelStatus: available(saved) ? "available" : "unavailable", model: saved, thinking: agent.thinkingLevel };
    };
    const modelName = (model: ModelRef | null) => model ? `${model.provider}/${model.modelId}` : "(none)";

    // Only our background scheduler is invisible to idle gates; other background work keeps its existing rules.
    const inspectWork = async () => {
      const { tasks, submissions } = await harness.inspect(ctx);
      return { tasks: tasks.filter(({ record }) => record.kind !== scheduleTaskKind || !record.background), submissions };
    };
    // Branches whose interrupted work waits for a model the catalog lacks. While any does, scheduling stays paused,
    // so that work is neither run nor failed; switching that branch's model withdraws it.
    const blocked = new Set<ConversationId>();
    const { tasks: startupTasks, submissions: startupSubmissions } = await inspectWork();
    {
      // A suspended Durable request can reuse the already-prepared prompt and tool declarations at its cutoff.
      // End in-flight work whose app configuration changed rather than sending it with stale app tools.
      const interrupted = new Set<ConversationId>();
      for (const { record } of startupTasks) {
        if (!changedAttachments.has(record.conversationId)) continue;
        await harness.abortTask(record.id, ctx);
        interrupted.add(record.conversationId);
      }
      for (const id of interrupted) {
        await harness.commit(tx => tx.appendEntry(id, {
          kind: appEntryKind, data: { text: `App configuration changed at startup. Interrupted work was stopped; send the request again. Use ${connectCommand} for app status.` },
        }), ctx);
      }
      const busy = new Set<ConversationId>([
        ...startupTasks.map(task => task.record.conversationId),
        ...startupSubmissions.map(submission => submission.conversationId),
      ]);
      for (const id of busy) {
        const conversation = await harness.conversation(id, ctx);
        if (conversation && (await status(conversation)).modelStatus === "unavailable") blocked.add(id);
      }
    }
    uploads = new Uploads(config.dataDir, harness);
    await uploads.start();
    // Branches recovered while others were still blocked: their aborted work settles once scheduling resumes.
    const recovered: Conversation[] = [];
    let upgrading = false;
    let harnessClosing = false;
    let schedulesReady = !deferSchedules;
    const scheduleActivation = Promise.withResolvers<void>();

    // The host line keeps busy checks/configuration, stale-model recovery and the all-idle upgrade gate atomic
    // with respect to admissions. Do not hold it while waiting for an ordinary branch abort to settle.
    let tail = Promise.resolve();
    function exclusive<T>(fn: () => Promise<T>, context?: Context): Promise<T> {
      const result = tail.then(() => {
        context?.abortSignal?.throwIfAborted();
        return fn();
      });
      tail = result.then(() => {}, () => {});
      return result;
    }
    // A new input on an aborting branch would be stranded if it slipped in before that branch went idle.
    // Preserve its admission order and context checks, without making other branches wait for cleanup.
    const branchTails = new Map<ConversationId, Promise<void>>();
    const aborting = new Set<ConversationId>();
    function onBranch<T>(target: Conversation, fn: () => Promise<T>): Promise<T> {
      const previous = branchTails.get(target.id);
      const result = previous ? previous.then(fn) : fn();
      const next = result.then(() => {}, () => {});
      branchTails.set(target.id, next);
      void next.then(() => { if (branchTails.get(target.id) === next) branchTails.delete(target.id); });
      return result;
    }
    const unavailableError = async (id: ConversationId) => {
      const conversation = await harness.conversation(id, ctx);
      const { model } = conversation ? await status(conversation) : { model: null };
      const where = id === ROOT_CONVERSATION_ID ? "" : ` of branch ${id}`;
      return new HttpError(409, `Model ${modelName(model)}${where} is unavailable. Run 'aipatty models' then 'aipatty model set${branchRef(id)} <modelId>'.`);
    };
    const assertRunning = async (target?: ConversationId) => {
      if (!blocked.size) return;
      const first = target !== undefined && blocked.has(target) ? target : [...blocked][0];
      const error = await unavailableError(first);
      if (first !== target) {
        error.message = `Branch ${first} has interrupted work waiting for an unavailable model, so nothing runs until it is resolved. ${error.message}`;
      }
      throw error;
    };
    const assertAvailable = async (conversation: Conversation = root) => {
      await assertRunning(conversation.id);
      if ((await status(conversation)).modelStatus === "unavailable") throw await unavailableError(conversation.id);
    };
    // Log a failed run once, whether or not a client is streaming it and however often the client retries the
    // request. A closing harness rejects the wait.
    const logged = new Set<number>();
    const logFailure = (submission: Submission) => {
      void submission.wait(ctx).then(result => {
        if (result.status !== "unanswered" || result.reason === "aborted" || logged.has(result.id)) return;
        logged.add(result.id);
        console.error(`Run failed (submission ${result.id}): ${failureText(result.reason, result.detail)}`);
      }, () => {});
    };
    type AdmissionOrigin = "scheduled" | "peer" | "delegation" | "operator route";
    const findSubmission = (id: SubmissionId, origin: AdmissionOrigin) => harness.submission(id, ctx).then(submission => {
      if (!submission && !harnessClosing) console.error(`Could not observe ${origin} submission ${id}: not found`);
      return submission;
    }, (error: unknown) => {
      // Log the error type, not its message, stack or cause, which can include local data.
      if (!harnessClosing) console.error(`Could not observe ${origin} submission ${id}: ${error instanceof Error ? error.name : typeof error}`);
    });
    const observeAdmission = (id: SubmissionId, origin: AdmissionOrigin) => {
      void findSubmission(id, origin).then(submission => { if (submission) logFailure(submission); });
    };
    const startupAdmitted = await Promise.all(startupSubmissions.flatMap(({ conversationId, id, requestId }) => {
      if (!startupBranches.has(conversationId)) return [];
      if (requestId?.startsWith(scheduleRequestPrefix)) return [findSubmission(id, "scheduled")];
      if (requestId?.startsWith(peerRequestPrefix)) return [findSubmission(id, "peer")];
      if (requestId?.startsWith(delegationRequestPrefix)) return [findSubmission(id, "delegation")];
      if (requestId?.startsWith(operatorRoutePrefix)) return [findSubmission(id, "operator route")];
      return [];
    }));
    const resumeStartupWork = () => {
      // Durable's wait() also enables scheduling. Start these observers only when no unavailable model blocks recovery.
      for (const submission of startupAdmitted.splice(0)) if (submission) logFailure(submission);
      harness.resume();
    };
    const conversation = async (id: string, context = ctx) => {
      if (id === "root") return root;
      const number = Number(id);
      if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(number)) return undefined;
      const record = await harness.commit(tx => tx.conversation(number as ConversationId), context);
      if (!record || record.owner) return undefined;
      return harness.conversation(number as ConversationId, context);
    };
    // Same admission lines and guardrails as an ordinary peer message. The conversation handle already excludes
    // task-owned destinations (ownership is immutable). Wait behind the destination's abort outside the host line.
    async function deliverTo<T>(sender: ConversationId, destination: number, context: Context,
      deliver: (target: Conversation | undefined, failure: string | undefined) => Promise<T>): Promise<T> {
      const target = await conversation(String(destination), context);
      const admit = () => exclusive(async () => {
        let failure = harnessClosing ? "Server is shutting down; try again after restart"
          : upgrading ? "An upgrade is in progress; send again when it has finished" : undefined;
        if (!failure && target && destination !== sender) {
          try { await assertAvailable(target); }
          catch (error) {
            if (!(error instanceof HttpError)) throw error;
            failure = error.message;
          }
        }
        return deliver(target, failure);
      }, context);
      return target ? onBranch(target, admit) : admit();
    }
    async function peerRefusal(tx: Tx, sender: ConversationId, destination: number, target: Conversation | undefined, failure?: string) {
      if (destination === sender) return "Cannot send to the calling branch";
      if (!target) return `No branch ${destination}. Call list_branches for the IDs.`;
      if ((await tx.doc(BranchDoc, target.id)).archived) return `Branch ${target.id} is archived`;
      return failure;
    }
    const recoveryListeners = new Set<() => void>();
    const branchInfo = async (target: Conversation, record: ConversationRecord | undefined, doc: BranchState | undefined): Promise<BranchInfo> => {
      const [live, usage, model] = await Promise.all([
        harness.snapshot(LiveDoc, target.id, ctx), harness.snapshot(UsageDoc, target.id, ctx), status(target),
      ]);
      return {
        id: target.id,
        title: branchTitle(target.id, doc),
        ...(doc?.role ? { role: doc.role } : {}),
        ...(doc?.archived ? { archived: true as const } : {}),
        parent: record?.parent ? { id: record.parent.conversationId, at: record.parent.at } : null,
        model: model.model,
        modelStatus: model.modelStatus,
        thinking: model.thinking,
        busy: live?.run !== undefined,
        cost: usage ? usageCost(usage as UsageState) : 0,
      };
    };
    const branch = async (target: Conversation): Promise<BranchInfo> => {
      const [record, doc] = await Promise.all([
        harness.commit(tx => tx.conversation(target.id), ctx), harness.snapshot(BranchDoc, target.id, ctx),
      ]);
      return branchInfo(target, record, doc);
    };
    async function prepareBranch(title: unknown, role: unknown, context: Context,
      fork?: { from: Conversation; at?: number; before?: number }) {
      const name = validTitle(title);
      if (!name) throw new HttpError(400, "Expected a title of 1 to 100 characters");
      const assignedRole = branchRole(role);
      const point = fork && await forkPoint(fork.from, fork.at, fork.before, context);
      const saved = fork && await status(fork.from, context);
      const agent = saved ? { thinkingLevel: saved.thinking, ...(saved.model ? { model: saved.model } : {}) } : initialAgent;
      const ownership = { kind: "ownerless" } as const;
      return async (tx: Tx): Promise<PeerBirth> => {
        context.abortSignal?.throwIfAborted();
        const attached = fork ? [...((await tx.doc(BranchDoc, fork.from.id)).apps ?? [])] : [];
        const { id } = fork && point !== undefined
          ? await tx.forkConversation(fork.from.id, point, { ownership }) : await tx.createConversation({ ownership });
        await configure(tx, id, agent);
        const doc = await tx.doc(BranchDoc, id);
        doc.title = name;
        if (assignedRole) doc.role = assignedRole;
        if (fork) {
          doc.apps = attached;
          await applyAttachment(tx, id, attached);
        }
        return { id, title: name };
      };
    }
    const totalCost = async () => usageCost(await harness.usage(ctx));
    const latestMessage = latestMessageReader();

    dispatch = async (id, context, run) => {
      // Candidate work can wake early, but must not consume a slot before commit. Wait outside both admission
      // lines and recheck immediately on activation. Closing a failed candidate cancels the wait.
      if (!schedulesReady) await queued(scheduleActivation.promise, context);
      const branch = await conversation(String(id));
      if (!branch) throw new Error(`Scheduled prompt branch ${id} is unavailable`);
      return onBranch(branch, () => exclusive(async () => {
        const gate = upgrading || blocked.size || (await status(branch)).modelStatus !== "available" ? "unavailable" : "ready";
        const admitted = await run(branch, gate);
        // Observe only a new, committed admission. A monitoring failure must not retry it.
        if (admitted !== undefined) observeAdmission(admitted, "scheduled");
      }, context));
    };
    function assertScheduleWrites() {
      if (harnessClosing) throw new HttpError(503, "Server is shutting down; try again after restart");
      if (!schedulesReady || upgrading) throw new HttpError(409, "Try again after the upgrade has finished");
    }
    async function archiveBranch(id: ConversationId, caller?: ConversationId, context = ctx): Promise<ArchiveOutcome> {
      const refuse = (reason: string) => ({ id, status: "refused" as const, reason });
      if (id === ROOT_CONVERSATION_ID) {
        const reason = "The root branch cannot be archived";
        if (caller === undefined) throw new HttpError(400, reason);
        return refuse(reason);
      }
      if (id === caller) return refuse("Cannot archive the calling branch; call from another branch");

      // Serialize with input admission, abort, archive and schedule writes/dispatch. In particular, an admitted
      // one-shot stops being pending but is now work, even if its submission has not started running yet.
      const result = await exclusive(async () => {
        try { assertScheduleWrites(); }
        catch (error) {
          if (caller !== undefined && error instanceof HttpError) return refuse(error.message);
          throw error;
        }
        const work = caller === undefined ? undefined : await inspectWork();
        const archived = await harness.commit(async tx => {
          const at = now();
          if (work) {
            const record = await tx.conversation(id);
            if (!record || record.owner) return refuse("No conversation branch with this ID; use list_branches to review IDs");
          }
          const doc = await tx.doc(BranchDoc, id);
          if (work) {
            if (doc.archived) return { id, status: "already_archived" as const };
            if (aborting.has(id) || runs.hasActive(id) || work.tasks.some(t => t.record.conversationId === id)
              || work.submissions.some(s => s.conversationId === id)) {
              return refuse("Branch is busy with active or queued work; wait for it to finish and retry");
            }
            if (await hasPendingBranchSchedules(tx, doc, at)) {
              return refuse("Branch has pending schedules; let them finish or have the operator cancel them explicitly, then retry");
            }
          }
          context.abortSignal?.throwIfAborted();
          doc.archived = true;
          const cancelled = caller === undefined ? await cancelBranchSchedules(tx, doc, at) : [];
          return { id, status: "archived" as const, cancelled };
        }, context);
        if (archived.status === "archived") archived.cancelled.forEach(cleanRetired);
        return archived;
      }, context);
      if (result.status !== "archived") return result;
      uploads.kick();
      return { id, status: "archived" };
    }
    async function scheduleBranch(id: ConversationId) {
      const target = await conversation(String(id));
      if (!target) throw new HttpError(404, "Conversation not found");
      return target;
    }
    function scheduleWrite<T>(id: ConversationId, context: Context, write: (branch: Conversation) => Promise<T>) {
      return exclusive(async () => {
        assertScheduleWrites();
        return write(await scheduleBranch(id));
      }, context);
    }
    function cleanRetired(id: TaskId) {
      // The decision is already durable, and a task that misses this abort ends itself when it next wakes.
      // Don't join task cleanup while holding any host/branch gate.
      void harness.abortTask(id, ctx).catch(error => {
        if (!harnessClosing) console.error(`Could not release retired schedule task ${id}:`, error);
      });
    }
    async function cancelInBranch(target: Conversation, id: number, context = ctx) {
      const { schedule, retired } = await cancelSchedule(target, id, now, context);
      cleanRetired(retired);
      return schedule;
    }
    scheduleTools = {
      createSchedule: (call, args, context) => scheduleWrite(call.conversationId, context,
        target => createSchedule(schedules.task, target, call, args, now(), context)),
      async listBranchSchedules(id, context) {
        const target = await scheduleBranch(id);
        const at = now();
        return scheduleChatList((await listSchedules(target, at, context)).jobs, at);
      },
      cancelScheduleInChat: (id, schedule, context) => scheduleWrite(id, context, target => cancelInBranch(target, schedule, context)),
      async beforeRequest(api, context) {
        if (!schedulesReady || !(await api.snapshot(BranchDoc, api.conversationId, context))?.outstandingSchedules?.length) return [];
        // Never wait on the branch's abort line from an invocation that abort itself may be joining.
        let upper: EntryId | undefined;
        for (;;) {
          const placed = await queued(exclusive(() => {
            if (harnessClosing || upgrading || blocked.size || aborting.has(api.conversationId)) return Promise.resolve(undefined);
            return harness.commit(tx => placeMessageReminder(tx, api.conversationId, api.taskId, now, upper), context);
          }, context), context);
          if (!placed) return [];
          if (placed.more !== undefined) { upper = placed.more; continue; }
          if (placed.retired !== undefined) cleanRetired(placed.retired);
          return [placed.message];
        }
      },
    };
    host = {
      harness,
      runs,
      pages,
      uploads,
      app: id => apps.get(id)?.opened,
      async appProblems() {
        const attached = await Promise.all((await branchRecords()).map(({ id }) => markers(id)));
        const unavailable = new Set([...appFailures.keys(), ...attached.flat().filter(id => !apps.has(id))]);
        return [...unavailable].map(unavailableApp);
      },
      branchApps: async target => effective(await markers(target.id)),
      appCommand(target, { connect, args }) {
        return onBranch(target, () => exclusive(async () => {
          if (upgrading) throw new HttpError(409, "An upgrade is in progress; send again when it has finished");
          const list = connect && args.length === 0;
          if (!list) {
            const { tasks, submissions } = await inspectWork();
            if (tasks.some(t => t.record.conversationId === target.id) || submissions.some(s => s.conversationId === target.id)) {
              throw new HttpError(409, "Wait for this branch to finish, or abort it, before changing its apps.");
            }
          }
          return target.commit(async tx => {
            const doc = await tx.doc(BranchDoc, target.id);
            const current = doc.apps ?? [];
            const id = args[0];
            const app = apps.get(id);
            let text: string;
            if (list) {
              const ids = new Set([...apps.keys(), ...appFailures.keys(), ...current]);
              const lines = [...ids].map(id => apps.has(id) ? `${id} (${apps.get(id)!.title}) — available` : unavailableApp(id));
              text = `Connected apps: ${current.join(", ") || "none"}.` + (lines.length ? `\n${lines.join("\n")}` : " No apps are installed.");
            } else if (args.length !== 1 || !appId.test(id)) {
              text = `Use ${connectCommand} to list apps, ${connectCommand} <id> to attach, or ${disconnectCommand} <id> to detach (lower-case letters and digits).`;
            } else if (connect && !app) {
              text = unavailableApp(id);
            } else if (connect === current.includes(id)) {
              text = `${app?.title ?? id} ${connect ? "is already" : "is not"} connected to this branch.`;
            } else {
              doc.apps = connect ? [...current, id] : current.filter(marker => marker !== id);
              await applyAttachment(tx, target.id, doc.apps);
              text = connect ? `Connected this branch to ${app!.title}.` : `Disconnected ${app?.title ?? id}; its data was kept.`;
            }
            await tx.appendEntry(target.id, { kind: appEntryKind, data: { text } });
            return text;
          }, ctx);
        }));
      },
      async close() {
        harnessClosing = true;
        clearInterval(clockCheck);
        // First, so interrupted runs are left for the next start to report, not settled as aborts.
        await runs.close();
        await uploads.stop();
        await harness.close(ctx);
        await closed;
      },
      modelStatus: status,
      models: () => models.getModels()
        .map(m => ({ provider: m.provider, modelId: m.id, name: m.name }))
        .sort((a, b) => a.provider.localeCompare(b.provider) || a.modelId.localeCompare(b.modelId)),
      assertRunning: () => assertRunning(),
      assertAvailable,
      reserveUpgrade() {
        return exclusive(async () => {
          if (upgrading) throw new HttpError(409, "An upgrade is already in progress");
          const { tasks, submissions } = await inspectWork();
          if (tasks.length || submissions.length || aborting.size || runs.hasActive()) {
            throw new HttpError(409, "Wait for every branch to finish, or abort it, before upgrading");
          }
          upgrading = true;
          return () => { upgrading = false; };
        });
      },
      async setModel({ thinkingLevel, ...next }, target = root, context) {
        await onBranch(target, () => exclusive(async () => {
          if (!models.getModel(next.provider, next.modelId)) {
            throw new HttpError(400, `Unknown model ${next.provider}/${next.modelId}; list available models with 'aipatty models'`);
          }
          const inspection = await inspectWork();
          const tasks = inspection.tasks.filter(t => t.record.conversationId === target.id);
          const pending = inspection.submissions.filter(s => s.conversationId === target.id);
          const recovering = blocked.has(target.id);
          if (!recovering && (tasks.length || pending.length)) {
            throw new HttpError(409, `Cannot switch model while the conversation has active work. Wait for the turn to finish, or run 'aipatty abort${branchRef(target.id)}', before switching.`);
          }
          if (recovering) {
            // The scheduler is paused. Withdraw queued submissions and mark all the branch's tasks before
            // configuring or resuming. Their abort handlers may run; interrupted turns are not replayed.
            await harness.commit(tx => withdrawHeldSchedules(tx, target.id), ctx);
            for (const submission of pending) {
              if (submission.status === "queued") await harness.abortSubmission(submission.id, ctx);
            }
            for (const task of tasks) await harness.abortTask(task.record.id, ctx);
          }
          await target.configure({ model: next, thinkingLevel }, ctx);
          if (!recovering) return;
          blocked.delete(target.id);
          uploads.kick();
          recovered.push(target);
          if (blocked.size) return;
          recoveryListeners.forEach(changed => changed());
          resumeStartupWork();
          recoverSchedules();
          // An input admitted while the aborted tasks are still settling would never start.
          for (const done of recovered.splice(0)) await done.waitForIdle(ctx);
        }, context));
      },
      setThinking(level, target = root, context) {
        return onBranch(target, () => exclusive(async () => {
          const thinkingLevel = thinkingLevels.find(value => value === level);
          if (!thinkingLevel) throw new HttpError(400, `Expected a thinking level: ${thinkingLevels.join(", ")}`);
          await target.configure({ thinkingLevel }, ctx);
        }, context));
      },
      async branches({ includeArchived = false, includeLatestMessage = false } = {}) {
        const records = await branchRecords();
        const branches = await Promise.all(records.map(async record => {
          const doc = await harness.snapshot(BranchDoc, record.id, ctx);
          if (!includeArchived && doc?.archived) return undefined;
          const target = (await harness.conversation(record.id, ctx))!;
          const [info, messageId] = await Promise.all([
            branchInfo(target, record, doc),
            includeLatestMessage ? latestMessage(target, record.parent?.at, ctx) : undefined,
          ]);
          if (messageId !== undefined) info.latestMessageId = messageId;
          return info;
        }));
        return { branches: branches.filter(branch => branch !== undefined), totalCost: await totalCost() };
      },
      branch,
      async newBranch(title, role) {
        const { id } = await harness.commit(await prepareBranch(title, role, ctx), ctx);
        return branch((await harness.conversation(id, ctx))!);
      },
      async createToolBranch(call, { title, role, fork, delegateMessage }, context) {
        const prior = await call.snapshot(PeerCallDoc, call.taskId, context);
        if (prior?.created) return prior.created;
        let source;
        if (fork) {
          const id = fork.from ?? call.conversationId;
          const from = await conversation(String(id), context);
          if (!from) throw new HttpError(404, `No branch ${id}. Call list_branches for the IDs.`);
          const before = fork.at === undefined && from.id === call.conversationId ? await toolCallEntry(call, context) : undefined;
          source = { from, at: fork.at, before };
        }
        const create = await prepareBranch(title, role, context, source);
        // Durable requires admission in a separate commit from creation. Record the ID in the birth commit,
        // so a recovered call resumes at the seed (if any) instead of creating another branch.
        return call.commit(async tx => {
          const receipt = await tx.doc(PeerCallDoc, call.taskId);
          if (receipt.created) return receipt.created;
          const parent = call.conversationId;
          const doc = delegateMessage === undefined ? undefined : await tx.doc(DelegationDoc, parent);
          if (doc) {
            const sender = await tx.conversation(parent);
            if (!sender || sender.owner || (await tx.doc(BranchDoc, parent)).archived) {
              throw new HttpError(409, "Only an unarchived conversation branch can delegate work");
            }
          }
          const created = await create(tx);
          if (doc && delegateMessage !== undefined) {
            const id = delegationId(parent, call.taskId);
            doc.tasks[id] = delegationRecord(id, created.id, delegateMessage, call.taskId);
          }
          return receipt.created = created;
        }, context);
      },
      async sendPeer(call, destination, body, context) {
        const prior = await call.snapshot(PeerCallDoc, call.taskId, context);
        if (prior?.delivery) return prior.delivery;
        return deliverTo(call.conversationId, destination, context, async (target, gate) => {
          const delivery = await call.commit(async tx => {
            const receipt = await tx.doc(PeerCallDoc, call.taskId);
            if (receipt.delivery) return receipt.delivery;
            const failure = await peerRefusal(tx, call.conversationId, destination, target, gate);
            if (failure || !target) return receipt.delivery = { failure: failure! };
            const sender = await tx.conversation(call.conversationId);
            if (!sender || sender.owner) return receipt.delivery = { failure: "Only a conversation branch can send a peer message" };
            const { role: sourceRole } = await tx.doc(BranchDoc, sender.id);
            context.abortSignal?.throwIfAborted();
            const submissionId = await target.admit(tx, peerDraft(call.taskId, { sourceBranch: sender.id, sourceRole, body }));
            // This receipt and the actual input commit together, even if the model never gets the tool result.
            return receipt.delivery = { submissionId };
          }, context);
          if ("submissionId" in delivery) observeAdmission(delivery.submissionId, "peer");
          return delivery;
        });
      },
      routeOperator(source, { destination, content, requestId, expectedTitle }) {
        const key = `${source}:${requestId}`;
        const digest = routeDigest(content, expectedTitle);
        return deliverTo(source, destination, ctx, async (target, gate) => {
          const { submissionId, fresh } = await harness.commit(async tx => {
            const sender = await tx.conversation(source);
            if (!sender || sender.owner) throw new HttpError(404, "No source conversation branch");
            const receipt = await tx.doc(OperatorRouteDoc, key, null);
            const prior = receipt.accepted;
            if (prior) {
              if (prior.destination !== destination || prior.digest !== digest) {
                throw new HttpError(409, "That send request ID already belongs to a different branch or message. Check the source transcript.");
              }
              // A replay reads the original receipt even after archive or model changes. It cannot admit more work.
              return { submissionId: prior.submissionId, fresh: false };
            }
            if ((await tx.doc(BranchDoc, source)).archived) throw new HttpError(409, `Source branch #${source} is archived`);
            const failure = await peerRefusal(tx, source, destination, target, gate);
            if (failure || !target) throw new HttpError(409, failure!);
            if (expectedTitle !== undefined) await assertRouteTitle(tx, target.id, expectedTitle);
            const submissionId = await target.admit(tx, operatorRouteDraft(operatorRoutePrefix + key, { sourceBranch: source, body: content }));
            // Same commit as admission, with no model payload or source turn.
            await tx.appendEntry(source, { kind: operatorRouteReceiptKind, data: { destination, text: content } });
            receipt.accepted = { destination, submissionId, digest };
            return { submissionId, fresh: true };
          }, ctx);
          if (fresh) observeAdmission(submissionId, "operator route");
          return { destination, submissionId };
        });
      },
      delegate(parent, destination, message, { context = ctx, call, requestId } = {}) {
        if (call && call.conversationId !== parent) throw new HttpError(403, "Only the calling branch can delegate work");
        if (!Number.isSafeInteger(destination) || destination < 1) throw new HttpError(400, "Expected a numeric delegate branch ID");
        const body = peerMessage(message);
        const id = delegationId(parent, call?.taskId ?? requestId ?? randomUUID());
        return deliverTo(parent, destination, context, async (target, gate) => {
          const result = await (call ?? harness).commit(async tx => {
            const sender = await tx.conversation(parent);
            if (!sender || sender.owner) throw new HttpError(404, "No parent conversation branch");
            const parentDoc = await tx.doc(BranchDoc, parent);
            const doc = await tx.doc(DelegationDoc, parent);
            const existing = doc.tasks[id];
            if (existing?.outcome) return { view: await delegationView(tx, existing) } as const;
            if (existing?.submissionId !== undefined) {
              return { admitted: existing.submissionId, prompt: existing.prompt, delegate: existing.delegate, fresh: false } as const;
            }
            const failure = parentDoc.archived ? "The parent branch is archived" : await peerRefusal(tx, parent, destination, target, gate);
            doc.tasks[id] ??= delegationRecord(id, destination as ConversationId, body);
            const job = doc.tasks[id];
            if (failure || !target) {
              finishDelegation(job, { status: "failed", reason: `Could not admit delegated work: ${failure}` });
              return { view: await delegationView(tx, job) } as const;
            }
            context.abortSignal?.throwIfAborted();
            // The tracking record and the actual admission share the same commit; replay never resubmits it.
            const admitted = await target.admit(tx, branchInput(delegationRequestPrefix + id,
              { sourceBranch: parent, sourceRole: parentDoc.role, body, delegationId: id }));
            job.submissionId = admitted;
            delete job.pendingTask;
            // Reads after the admission writes are not allowed. Project the committed submission below.
            return { admitted, prompt: job.prompt, delegate: target.id, fresh: true } as const;
          }, context);
          if (result.view) return result.view;
          if (result.fresh) observeAdmission(result.admitted, "delegation");
          try {
            return await harness.commit(async tx => delegationView(tx, (await tx.doc(DelegationDoc, parent)).tasks[id], blocked.size > 0), context);
          } catch {
            context.abortSignal?.throwIfAborted();
            // Admission already committed. Never tell the caller to send the task again because its status read failed.
            return { id, delegate: result.delegate, prompt: result.prompt, submissionId: result.admitted,
              status: "pending", reason: "The input was admitted, but its current status could not be read. Check Delegated tasks; do not resend." };
          }
        });
      },
      reportDelegation: (call, id, report, context) => call.commit(tx => reportDelegation(tx, call.conversationId, id, report), context),
      cancelDelegation: (parent, id, context = ctx) => harness.commit(tx => cancelDelegation(tx, parent, id), context),
      listDelegations: (target, context = ctx, id) => listDelegations(target, () => blocked.size > 0, context, id),
      onDelegations(parent, changed) {
        const observer = observeDelegations(harness, parent, changed);
        recoveryListeners.add(changed);
        return { ready: observer.ready, detach() { observer.detach(); recoveryListeners.delete(changed); } };
      },
      async archive(target) { await archiveBranch(target.id); },
      archiveForTool: (id, caller, context) => archiveBranch(id as ConversationId, caller, context),
      enableSchedules() {
        if (schedulesReady) return;
        schedulesReady = true;
        scheduleActivation.resolve();
        recoverSchedules();
      },
      listSchedules: target => listSchedules(target, now()),
      scheduleSummary: () => harness.commit(tx => scheduleSummary(tx, now()), ctx),
      editSchedule: (target, id, patch) => exclusive(async () => {
        assertScheduleWrites();
        const { schedule, retired } = await editSchedule(schedules.task, target, id, patch, now);
        if (retired !== undefined) cleanRetired(retired);
        return schedule;
      }),
      cancelSchedule: (target, id) => exclusive(() => {
        assertScheduleWrites();
        return cancelInBranch(target, id);
      }),
      async fork(from, { title, role, at, before }, context = ctx) {
        const create = await prepareBranch(title, role, context, { from, at, before });
        const { id } = await harness.commit(create, context);
        return branch((await harness.conversation(id, context))!);
      },
      async rename(target, title) {
        const name = validTitle(title);
        if (!name) throw new HttpError(400, "Expected a title of 1 to 100 characters");
        await target.commit(async tx => { (await tx.doc(BranchDoc, target.id)).title = name; }, ctx);
      },
      async setRole(target, value) {
        if (value === undefined) throw new HttpError(400, "Expected a role (use an empty string to clear it)");
        const role = branchRole(value);
        await target.commit(async tx => {
          const doc = await tx.doc(BranchDoc, target.id);
          if (role) doc.role = role;
          else delete doc.role;
        }, ctx);
      },
      async search(target, query, { limit = 20, before } = {}) {
        const needle = query.trim().toLowerCase();
        if (!needle) throw new HttpError(400, "Expected a non-empty query");
        const matches: SearchMatch[] = [];
        let cursor: Cursor | undefined;
        do {
          const page: Page<EntryRecord, Cursor> = await target.entries(before === undefined ? {} : { maxEntryId: (before - 1) as EntryId }, searchScanPage, cursor, ctx);
          for (const entry of page.items) {
            for (const message of entry.model ?? []) {
              const text = transcriptText(entry, message).replace(/[\s\u0085]+/g, " ");
              const index = text.toLowerCase().indexOf(needle);
              if (index < 0) continue;
              const start = Math.max(0, index - 80);
              const end = Math.min(text.length, index + needle.length + 80);
              const attribution = promptAttribution(entry, message.role);
              matches.push({
                entryId: entry.id, role: message.role, ...(attribution ? { label: attribution.label } : {}),
                ...(attribution?.sourceBranch ? { sourceBranch: attribution.sourceBranch } : {}),
                excerpt: `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
              });
              break;
            }
            if (matches.length === limit) return { matches, before: entry.id };
          }
          cursor = page.next;
        } while (cursor);
        return { matches, before: null };
      },
      totalCost,
      submit(target, draft, context, files) {
        return onBranch(target, () => exclusive(async () => {
          if (upgrading) throw new HttpError(409, "An upgrade is in progress; send again when it has finished");
          await assertAvailable(target);
          const submission = files?.length
            ? (await harness.submission(await uploads.admit(target, draft, files, ctx), ctx))!
            : await target.submit(quoteNonPeerDraft(draft), ctx);
          if (files?.length) uploads.kick();
          logFailure(submission);
          return submission;
        }, context));
      },
      abort(target) {
        return onBranch(target, async () => {
          await exclusive(async () => {
            await assertRunning(target.id);
            await harness.commit(tx => withdrawHeldSchedules(tx, target.id), ctx);
            aborting.add(target.id);
          });
          try {
            await target.abort(ctx);
          } finally {
            aborting.delete(target.id);
            uploads.kick();
          }
        });
      },
      conversation,
    };
    async function checkHeldSlot(id: ConversationId) {
      if (!schedulesReady || upgrading || blocked.size || harnessClosing) return;
      const doc = await harness.snapshot(BranchDoc, id, ctx);
      if (!doc?.outstandingSchedules?.length || doc.archived) return;
      if (!await harness.commit(tx => hasHeldClockSlot(tx, id, now()), ctx)) return;
      await dispatch(id, ctx, async (branch, gate) => {
        if (gate !== "ready") return;
        const result = await branch.commit(tx => releaseHeldClockSlot(tx, branch, now), ctx);
        if (result?.retired !== undefined) cleanRetired(result.retired);
        return result?.submitted;
      });
    }
    function recoverSchedules() {
      if (!schedulesReady || blocked.size || harnessClosing) return;
      void harness.commit(scheduleRecovery, ctx).then(async ({ retired, held }) => {
        retired.forEach(cleanRetired);
        await Promise.all([...held].map(checkHeldSlot));
      }).catch(error => { if (!harnessClosing) console.error("Could not recover scheduled prompts:", error); });
    }
    harness.observeCommits({
      advance({ changes }) {
        for (const change of changes) {
          if (change.type !== "document" || change.kind !== "change" || change.record.kind !== LiveDoc.definition.kind
            || change.value.run !== undefined || change.conversationId === undefined) continue;
          const id = change.conversationId;
          // Just a wake hint. Don't call back into Durable on its publication line.
          queueMicrotask(() => { void checkHeldSlot(id).catch(error => {
            if (!harnessClosing) console.error(`Could not check held clock slots for branch ${id}:`, error);
          }); });
        }
      },
      end() {},
    });
    if (!blocked.size) {
      resumeStartupWork();
      recoverSchedules();
    } else if (schedulesReady) await harness.commit(tx => expireScheduleDeadlines(tx, now()), ctx);
    // A relative OS timer can lag a wall-clock jump. When recovery is paused we can retire expired schedules,
    // but never resume work or place prompts just to process their deadlines.
    const checkDeadlines = async () => {
      if (!schedulesReady || harnessClosing) return;
      if (blocked.size) {
        await exclusive(async () => {
          if (blocked.size && !upgrading && !harnessClosing) await harness.commit(tx => expireScheduleDeadlines(tx, now()), ctx);
        });
      } else if (harness.wake().active) harness.resume();
    };
    const clockCheck = setInterval(() => {
      void checkDeadlines().catch(error => { if (!harnessClosing) console.error("Could not check scheduled deadlines:", error); });
    }, scheduleClockCheckMs).unref();
    void harness.closed.then(() => {
      harnessClosing = true;
      clearInterval(clockCheck);
    });
    return host;
  } catch (error) {
    await harness.close(ctx);
    await closed;
    throw error;
  }
}
