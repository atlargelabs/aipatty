import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import {
  defineExtension, defineTool, ROOT_CONVERSATION_ID,
  type Conversation, type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { arr, bool, compile, int, obj, oneOf, opt, str, type Schema } from "@earendil-works/pi-schema";
import { thinkingLevels, type ArchiveOutcome, type BranchInfo } from "./branches.ts";
import { delegationIdSchema, delegationReport, reportParameters } from "./delegations.ts";
import type { AgentHost } from "./host.ts";
import { maxPeerBytes, peerMessage } from "./peers.ts";
import { promptAttribution, transcriptContinuation, transcriptText } from "./protocol.ts";
import { transcriptPage } from "./transcript.ts";
import { entryAttachments, maxBranchRole, type Delegation } from "./web/shared.ts";

const maxReadEntries = 50;
const maxEntryText = 4_000;
const maxArchiveIds = 20;
const archiveId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Numeric conversation ID" });
const archiveParameters = obj({ ids: arr(archiveId, { minItems: 1, maxItems: maxArchiveIds, description: `1 to ${maxArchiveIds} explicit branch IDs` }) });
const archiveArguments = compile(archiveParameters);
const branchId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Immutable numeric branch ID" });
const submissionId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Durable admission receipt ID, not a branch address" });
const peerText = str({ minLength: 1, maxLength: maxPeerBytes, description: `Plain text, at most ${maxPeerBytes} UTF-8 bytes` });
const returnResult = opt(bool({ description: "Opt in to Delegate and return result: track this message and show the delegate's explicit outcome in this branch, without another turn" }));
const birthFields = {
  title: str({ minLength: 1, maxLength: 100, description: "A short title for the branch list" }),
  role: opt(str({ maxLength: maxBranchRole, description: "Optional single-line free-text role; descriptive, not an address or credential" })),
  message: opt(peerText), returnResult,
};
const deliveryFields = { branch: branchId, submissionId: opt(submissionId), delegationId: opt(delegationIdSchema), status: opt(str()) };
const birthResult = obj(deliveryFields);

export function strictArguments<S extends Schema>(schema: S) {
  const validator = compile(schema);
  return (args: unknown) => {
    if (!validator.check(args)) throw new Error("Expected the documented argument fields and types, without extra fields");
    return args;
  };
}

function text(value: string) {
  return { output: [{ type: "text" as const, text: value }] };
}

function money(value: number): string {
  return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

/** One line per branch, as the model and the CLI show the list. */
export function branchLine(branch: BranchInfo): string {
  const model = branch.model ? `${branch.model.provider}/${branch.model.modelId}` : "(no model)";
  const from = branch.parent ? `, forked from ${branch.parent.id} at entry ${branch.parent.at}` : "";
  const flags = [branch.busy ? "busy" : "", branch.modelStatus === "unavailable" ? "model unavailable" : ""].filter(Boolean);
  const role = branch.role ? `, role ${JSON.stringify(branch.role)}` : "";
  return `${branch.id}: ${branch.title} (${model}, ${money(branch.cost)}${from}${role}${flags.length ? `, ${flags.join(", ")}` : ""})`;
}

/**
 * Wait for a host call that queues for admission. A branch abort can hold that branch's line while it waits for this
 * tool call to end. Cancelling `context` ends the wait here; the host, given the same context, then drops the queued
 * call instead of running it after the abort.
 */
export function queued<T>(call: Promise<T>, context: Context): Promise<T> {
  // awaitWithContext() does not observe the call when the context is already cancelled; its rejection is expected.
  call.catch(() => {});
  return awaitWithContext(call, context);
}

function delegationReceipt(result: Delegation, prefix = "") {
  const detail = "reason" in result && result.reason ? ` ${result.reason}` : "";
  const admission = result.submissionId === undefined ? "" : ` (submission ${result.submissionId})`;
  return { ...text(`${prefix}Delegation ${result.id} to branch ${result.delegate}: ${result.status}${admission}.${detail}`),
    ...(result.status === "failed" && result.submissionId === undefined ? { isError: true } : {}),
    structuredOutput: { branch: result.delegate, delegationId: result.id, status: result.status,
      ...(result.submissionId === undefined ? {} : { submissionId: result.submissionId }) } };
}

async function createAndSeed(host: AgentHost, call: ToolExecutionApi, context: Context,
  { message, returnResult, ...branch }: { title: string; role?: string; message?: string; returnResult?: boolean; fork?: { from?: number; at?: number } }) {
  const body = message === undefined ? undefined : peerMessage(message);
  if (returnResult && body === undefined) throw new Error("Delegate and return result requires a first message");
  const created = await queued(host.createToolBranch(call, { ...branch, delegateMessage: returnResult ? body : undefined }, context), context);
  const summary = `Created branch ${created.id}, ${JSON.stringify(created.title)}.`;
  const structuredOutput = { branch: created.id };
  if (body === undefined) return { ...text(summary), structuredOutput };
  try {
    if (returnResult) return delegationReceipt(await queued(host.delegate(call.conversationId, created.id, body, { context, call }), context), `${summary} `);
    const delivery = await queued(host.sendPeer(call, created.id, body, context), context);
    if ("failure" in delivery) return { ...text(`${summary} First message admission failed: ${delivery.failure}`), isError: true };
    return { ...text(`${summary} First message accepted (submission ${delivery.submissionId}).`),
      structuredOutput: { ...structuredOutput, submissionId: delivery.submissionId } };
  } catch (error) {
    context.abortSignal?.throwIfAborted();
    return { ...text(`${summary} First message admission failed: ${error instanceof Error ? error.message : String(error)}`), isError: true };
  }
}

/** The tree tools. They take the host lazily: the Harness that runs them must be open before the host exists. */
export function treeExtension(getHost: () => AgentHost) {
  const target = async (id: number | undefined, own: number, context: Context): Promise<Conversation> => {
    const found = await awaitWithContext(getHost().conversation(String(id ?? own)), context);
    if (!found) throw new Error(`No branch ${id}. Call list_branches for the IDs.`);
    return found;
  };

  const listBranches = defineTool({
    name: "list_branches",
    description: "List unarchived conversation branches: ID, title, optional role, model, own cost, where each was forked from, and whether it is busy.",
    parameters: obj({}),
    replay: "safe",
    async execute(_args, api, context) {
      const { branches, totalCost } = await awaitWithContext(getHost().branches(), context);
      const lines = branches.map(branch => `${branchLine(branch)}${branch.id === api.conversationId ? "  ← this branch" : ""}`);
      return text(`${lines.join("\n")}\nTotal spend: ${money(totalCost)}`);
    },
  });

  const archiveBranches = defineTool({
    name: "archive_branches",
    description: "Use `list_branches` to review targets, then archive only the explicit conversation IDs the operator wants archived. "
      + "Hides them from listings without deleting history or changing spend. No patterns or cascading to forks. "
      + "Reports archived, already_archived, or refused per ID in input order; a refusal does not stop the batch. "
      + "Refuses the root, the calling branch, busy branches, and branches with pending schedules. Does not stop work "
      + "or cancel schedules. Report blockers and retry only when resolved; do not work around a refusal via shell or API.",
    parameters: archiveParameters,
    prepareArguments(args) {
      // Durable normally coerces tool arguments (e.g. a scalar to a list). Require explicit IDs as sent.
      if (!archiveArguments.check(args)) throw new Error(`Expected { ids: [...] } with 1 to ${maxArchiveIds} positive safe integer IDs and no other fields`);
      return args;
    },
    structuredOutputSchema: obj({ outcomes: arr(obj({ id: archiveId,
      status: oneOf(["archived", "already_archived", "refused"]), reason: opt(str()),
    }), { minItems: 1, maxItems: maxArchiveIds }) }),
    // A refused target could become eligible later; do not turn an interrupted call into an implicit retry.
    replay: "unsafe",
    async execute({ ids }, api, context) {
      const host = getHost();
      const outcomes: ArchiveOutcome[] = [];
      for (const id of ids) outcomes.push(await queued(host.archiveForTool(id, api.conversationId, context), context));
      const lines = outcomes.map(outcome => `${outcome.id}: ${outcome.status}${outcome.status === "refused" ? ` — ${outcome.reason}` : ""}`);
      return { ...text(lines.join("\n")), structuredOutput: { outcomes } };
    },
  });

  const readBranch = defineTool({
    name: "read_branch",
    description: "Read the transcript of this or another branch, newest entries last, or search it for text (case-insensitive). "
      + "Page backwards with `before`, the entry ID a previous result says to continue from. "
      + "Use it, for example, to check a fork's progress or retrieve its result.",
    parameters: obj({
      branch: opt(int({ minimum: 1, description: "Branch ID; default this branch" })),
      query: opt(str({ minLength: 1, maxLength: 200, description: "Text to search for instead of reading in order" })),
      before: opt(int({ minimum: 1, description: "Only entries with a lower ID" })),
      limit: opt(int({ minimum: 1, maximum: maxReadEntries, description: `Entries or matches to return, default 20, at most ${maxReadEntries}` })),
    }),
    replay: "safe",
    async execute(args, api, context) {
      const host = getHost();
      const conversation = await target(args.branch, api.conversationId, context);
      const limit = args.limit ?? 20;
      if (args.query !== undefined) {
        const { matches, before } = await awaitWithContext(host.search(conversation, args.query, { limit, before: args.before }), context);
        if (!matches.length) return text(`No matches for "${args.query}" in branch ${conversation.id}.`);
        const lines = matches.map(match => `[${match.entryId}] ${match.label ?? match.role}: ${match.excerpt}`);
        if (before !== null) lines.push(`More matches may be older: continue with before=${before}.`);
        return text(lines.join("\n"));
      }
      const { entries, before } = await transcriptPage(conversation, context, limit, args.before);
      const lines: string[] = [];
      if (before !== null) lines.push(`Older entries exist: continue with before=${before}.`);
      for (const entry of entries) {
        for (const message of entry.model ?? []) {
          let body = transcriptText(entry, message);
          const files = message.role === "user" ? entryAttachments(entry).length : 0;
          if (!body && !files) continue;
          if (body.length > maxEntryText) body = `${body.slice(0, maxEntryText)}… (${body.length - maxEntryText} more characters)`;
          if (files) body += `${body ? " " : ""}[${files} attached ${files === 1 ? "file" : "files"}]`;
          lines.push(`[${entry.id}] ${promptAttribution(entry, message.role)?.label ?? message.role}: ${transcriptContinuation(body)}`);
        }
      }
      return text(lines.length ? lines.join("\n") : `Branch ${conversation.id} has no messages${args.before ? " before that entry" : ""}.`);
    },
  });

  const sendParameters = obj({ branch: branchId, message: peerText, returnResult });
  const sendToBranch = defineTool({
    name: "send_to_branch",
    description: "Send plain text from this branch to another by numeric ID, not by name or role. Use list_branches for IDs. "
      + "Starts a turn if idle or queues a follow-up if busy. Returns an admission receipt, not the answer. "
      + "Set returnResult: true only to delegate a task and track its explicit outcome in this branch. Do not poll the transcript or ask for a send-back. "
      + "Cannot send to this branch or to an archived branch. No automatic replies or acknowledgments.",
    parameters: sendParameters,
    prepareArguments: strictArguments(sendParameters),
    structuredOutputSchema: obj(deliveryFields),
    replay: "safe",
    async execute({ branch, message, returnResult }, api, context) {
      const host = getHost();
      if (returnResult) return delegationReceipt(await queued(host.delegate(api.conversationId, branch, message, { context, call: api }), context));
      const delivery = await queued(host.sendPeer(api, branch, peerMessage(message), context), context);
      if ("failure" in delivery) return { ...text(delivery.failure), isError: true };
      return { ...text(`Accepted by branch ${branch} (submission ${delivery.submissionId}).`),
        structuredOutput: { branch, submissionId: delivery.submissionId } };
    },
  });

  const newParameters = obj(birthFields);
  const newBranch = defineTool({
    name: "new_branch",
    description: "Create a blank independent branch with default settings, no inherited history, apps or schedules. "
      + "Optionally give it a free-text role and send its first message from this branch; set returnResult: true to track the explicit outcome of that message here. "
      + "If a first message cannot be admitted, the new branch still exists; do not repeat creation to retry the message. Does not wait for a reply.",
    parameters: newParameters,
    prepareArguments: strictArguments(newParameters),
    structuredOutputSchema: birthResult,
    replay: "safe",
    execute: (args, api, context) => createAndSeed(getHost(), api, context, args),
  });

  const forkParameters = obj({
    ...birthFields,
    from: opt(branchId),
    at: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Last inherited entry; defaults to the available history before this call (self) or the latest entry (other)" })),
  });
  const forkBranch = defineTool({
    name: "fork_branch",
    description: "Start an independent branch sharing the source history up to the fork point and inheriting its model. "
      + "By default, fork this branch just before this call. The new branch has no role unless explicitly assigned. "
      + "An optional first message comes from this branch even when forking another branch's history. "
      + "If admission fails, the new branch still exists; do not repeat creation to retry the message. "
      + "Set returnResult: true with a first message to track the delegate's explicit outcome in this branch. Otherwise forks do not report back.",
    parameters: forkParameters,
    prepareArguments: strictArguments(forkParameters),
    replay: "safe",
    async execute({ from, at, ...args }, api, context) {
      const result = await createAndSeed(getHost(), api, context, { ...args, fork: { from, at } });
      // Keep the existing plain-text output for codemode callers.
      return { output: result.output, isError: "isError" in result && result.isError };
    },
  });

  const setModel = defineTool({
    name: "set_model",
    description: "Set the model of a branch, from the IDs `aipatty models` lists. On this branch it applies from the next model request; "
      + "another branch must be idle.",
    parameters: obj({
      modelId: str({ minLength: 1 }),
      provider: opt(str({ minLength: 1, description: "Needed only when two providers have the model ID" })),
      branch: opt(int({ minimum: 1, description: "Branch ID; default this branch" })),
      thinking: opt(str({ description: "Thinking level: off, minimal, low, medium, high, xhigh or max" })),
    }),
    async execute(args, api, context) {
      const host = getHost();
      const conversation = await target(args.branch, api.conversationId, context);
      const matches = host.models().filter(model => model.modelId === args.modelId
        && (args.provider === undefined || model.provider === args.provider));
      if (!matches.length) throw new Error(`Unknown model ${args.modelId}`);
      if (matches.length > 1) throw new Error(`Ambiguous model ${args.modelId}; give the provider: ${matches.map(m => m.provider).join(", ")}`);
      const thinkingLevel = args.thinking === undefined ? undefined : thinkingLevels.find(level => level === args.thinking);
      if (args.thinking !== undefined && !thinkingLevel) throw new Error(`Expected a thinking level: ${thinkingLevels.join(", ")}`);
      const model = { provider: matches[0].provider, modelId: matches[0].modelId };
      if (conversation.id === api.conversationId) {
        // This branch is running this call; the change applies from its next model request.
        await conversation.configure({ model, ...(thinkingLevel ? { thinkingLevel } : {}) }, context);
      } else {
        // Another branch goes through the host, which refuses while that branch has active work.
        await queued(host.setModel({ ...model, thinkingLevel }, conversation, context), context);
      }
      const name = conversation.id === ROOT_CONVERSATION_ID ? "the main branch" : `branch ${conversation.id}`;
      return text(`Set ${name} to ${model.provider}/${model.modelId}${thinkingLevel ? ` with thinking ${thinkingLevel}` : ""}.`);
    },
  });

  const report = defineTool({
    name: "report_delegation",
    description: "As the designated delegate, deliver the final outcome of a new peer task carrying a delegationId. "
      + "Use completed with a short summary, optional artifact URLs and unresolved issues (remaining), or blocked/failed with a reason. "
      + "This updates one task card in the parent without starting a turn. Outcomes are final; retrying the same report is harmless. "
      + "Do not send a peer reply or acknowledgement as well.",
    parameters: reportParameters, prepareArguments: strictArguments(reportParameters), replay: "safe",
    async execute({ id, result }, api, context) {
      const saved = await getHost().reportDelegation(api, id, delegationReport(result), context);
      return text(`Delegation ${saved.id}: ${saved.status} recorded in the parent.`);
    },
  });
  const list = defineTool({
    name: "list_delegations",
    description: "Read active and recent work delegated by this branch, or look up any one outcome by ID. "
      + "Use this when asked for progress or results, not in a polling loop. The parent UI updates automatically without a model turn.",
    parameters: obj({ id: opt(delegationIdSchema) }), replay: "safe",
    async execute({ id }, api, context) {
      const host = getHost();
      const own = await target(undefined, api.conversationId, context);
      return text(JSON.stringify(await host.listDelegations(own, context, id)));
    },
  });
  const cancel = defineTool({
    name: "cancel_delegation",
    description: "As the parent, cancel tracking an explicitly identified delegation at the operator's request. "
      + "Prevents sending if not yet admitted; does not withdraw queued input or stop running work. Use the delegate branch's Stop control to stop its work. Does not replace an existing outcome.",
    parameters: obj({ id: delegationIdSchema }), replay: "safe",
    async execute({ id }, api, context) {
      return delegationReceipt(await getHost().cancelDelegation(api.conversationId, id, context));
    },
    structuredOutputSchema: obj(deliveryFields),
  });
  return defineExtension({ name: "aipatty-tree", tools: [listBranches, archiveBranches, readBranch, sendToBranch, newBranch, forkBranch, setModel,
    report, list, cancel] });
}
