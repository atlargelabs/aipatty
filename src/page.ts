/**
 * The chat page: branch list, transcript, composer, branch controls, model picker and cost. Served by the API
 * with a strict CSP and same-origin scripts. The pipeline selects which cards use the built-in Markdown renderer.
 *
 * The transcript is drawn from the card pipeline in ./web/cards.ts (see docs/WEB-CARDS.md). This file is the
 * shell around it and the code that puts its cards on screen.
 */
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { appIdSource } from "./apps/app.ts";
import { pagePathPattern, pagesPath, pagesPreviewScript } from "./pages/shared.ts";
import { brandStylePath } from "./web/brand.ts";
import { branchRoleHelp, maxBranchRole, scheduleMaxCount } from "./web/shared.ts";

const appRootPathPattern = new RegExp(`^/apps/${appIdSource}/?$`);
const markdownScriptPath = "/markdown-it.js";
const katexScriptPath = "/katex/katex.js";
const katexStylePath = "/katex/katex.css";
const katexStyleFile = new URL(import.meta.resolve("katex/dist/katex.min.css"));
const katexCss = readFileSync(katexStyleFile, "utf8");
const cssType = "text/css; charset=utf-8";
// Only the pinned stylesheet's font URLs are served, relative to the stylesheet on disk and in the browser.
const katexFonts = new Set(Array.from(katexCss.matchAll(/url\((fonts\/KaTeX_[\w-]+\.(?:woff2?|ttf))\)/g), match => match[1]));
type PageAsset = { body: string | Buffer; type: string };
export const pageAssets: ReadonlyMap<string, PageAsset> = new Map<string, PageAsset>([
  ["/app.css", { body: readFileSync(new URL("./web/chat.css", import.meta.url), "utf8"), type: cssType }],
  [katexStylePath, { body: katexCss, type: cssType }],
  ...Array.from(katexFonts, name => [
    `/katex/${name}`, { body: readFileSync(new URL(name, katexStyleFile)), type: `font/${name.split(".").at(-1)}` },
  ] as const),
]);

/** Browser modules by URL: our own with types removed, plus pinned standalone ESM bundles. */
export const pageModules: Readonly<Record<string, string>> = {
  ...Object.fromEntries(["attachments", "branch-tree", "cards", "icons", "math", "mentions", "pi-run", "schedules", "shared", "steps"].map(name => [
    `/web/${name}.ts`, stripTypeScriptTypes(readFileSync(new URL(`./web/${name}.ts`, import.meta.url), "utf8")),
  ])),
  [markdownScriptPath]: readFileSync(new URL(import.meta.resolve("markdown-it/browser")), "utf8"),
  [katexScriptPath]: readFileSync(new URL(import.meta.resolve("katex")), "utf8"),
};

export const pageHtml = (pagesAvailable: boolean) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>aipatty</title>
<link rel="stylesheet" href="${brandStylePath}">
<link rel="stylesheet" href="${katexStylePath}">
<link rel="stylesheet" href="/app.css">
<script type="module" src="/app.js"></script>
</head>
<body>
<header class="masthead">
  <a id="skip-to-chat" href="#input">Skip to message</a>
  <button id="menu" type="button" aria-label="Branches" aria-expanded="false" aria-controls="branches">☰</button>
  <span class="wordmark product-name">aipatty</span>
  <h1 id="title">aipatty</h1>
  ${pagesAvailable ? `<a class="pages-link" href="${pagesPath}">Pages</a>` : ""}
  <span id="cost" title="This branch / all branches"></span>
</header>
<div id="layout">
  <nav id="branches" aria-label="Branches and schedules">
    <div id="sidebar-tabs" role="tablist" aria-label="Sidebar">
      <button id="branches-tab" type="button" role="tab" aria-selected="true" aria-controls="branch-forest">Branches</button>
      <button id="schedules-tab" type="button" role="tab" aria-selected="false" aria-controls="schedule-overview" tabindex="-1">Schedules</button>
    </div>
    <div id="branch-forest" class="branch-forest" role="tabpanel" aria-labelledby="branches-tab"><ul id="branch-list"></ul></div>
    <div id="schedule-overview" role="tabpanel" aria-labelledby="schedules-tab" hidden>
      <p id="schedule-overview-status" role="status"></p>
      <ul id="schedule-branches" aria-label="Branches with scheduled prompts"></ul>
    </div>
  </nav>
  <main>
    <div id="controls">
      <div class="picker-group">
        <label>Model <select id="model"></select></label>
        <label>Thinking <select id="thinking"></select></label>
      </div>
      <div class="branch-actions">
        <button id="new" type="button" aria-haspopup="dialog" aria-controls="branch-editor">New</button>
        <button id="rename" type="button">Rename</button>
        <button id="archive" type="button" hidden>Archive</button>
        <button id="search" type="button">Search</button>
        <div id="branch-overflow">
          <button id="branch-more" type="button" aria-label="More branch actions" aria-expanded="false" aria-controls="branch-more-actions" disabled>⋯</button>
          <div id="branch-more-actions" hidden>
            <button id="schedules" type="button" aria-haspopup="dialog" aria-controls="schedules-dialog">Schedules</button>
            <button id="edit-role" type="button" aria-haspopup="dialog" aria-controls="branch-editor">Edit role</button>
            <button id="show-delegations" type="button" aria-haspopup="dialog" aria-controls="delegations-dialog">Delegated tasks</button>
          </div>
        </div>
      </div>
    </div>
    <div id="notice" role="status" hidden></div>
    <div id="card-notice" role="status" hidden></div>
    <div id="card-header" hidden></div>
    <section id="transcript" aria-live="polite">
      <button id="older" type="button" hidden>Load older</button>
      <div id="entries"></div>
      <div id="live"></div>
    </section>
    <form id="composer">
      <div id="draft">
        <ul id="mention-picker" role="listbox" aria-label="Branch suggestions" hidden></ul>
        <textarea id="input" rows="1" placeholder="Message" aria-label="Message"
          aria-autocomplete="list" aria-controls="mention-picker" aria-describedby="mention-route"></textarea>
        <div id="mention-route" role="status" hidden></div>
        <input id="file-picker" type="file" multiple hidden>
        <ul id="draft-files" aria-label="Draft attachments" hidden></ul>
        <div id="draft-status" role="status" hidden></div>
      </div>
      <div id="actions">
        <button id="send" type="submit" disabled></button>
        <button id="abort" type="button" disabled></button>
        <button id="attach" type="button" disabled></button>
        <button id="expand" type="button" aria-expanded="false" aria-controls="input"></button>
      </div>
    </form>
    <dialog id="branch-editor" class="branch-dialog" aria-labelledby="branch-editor-heading">
      <h2 id="branch-editor-heading">New branch</h2>
      <p id="branch-editor-context" hidden></p>
      <form id="branch-editor-form">
        <label id="branch-editor-title-field">Title <input id="branch-editor-title" maxlength="100" required></label>
        <label>Role (optional) <input id="branch-editor-role" type="text" maxlength="${2 * maxBranchRole}" dir="auto" aria-describedby="branch-editor-role-help"></label>
        <p id="branch-editor-role-help">${branchRoleHelp} Roles describe a branch; its number is its address.</p>
        <p id="branch-editor-status" role="status"></p>
        <div class="branch-editor-actions">
          <button id="branch-editor-cancel" type="button">Cancel</button>
          <button id="branch-editor-save" class="primary" type="submit">Create</button>
        </div>
      </form>
    </dialog>
    <dialog id="delegations-dialog" class="branch-dialog" aria-labelledby="delegation-heading" aria-describedby="delegation-branch">
      <div class="dialog-heading"><h2 id="delegation-heading">Delegated tasks</h2><button id="delegations-close" type="button" autofocus>Close</button></div>
      <p id="delegation-branch"></p>
      <p id="delegation-count" role="status">No delegated tasks in this branch.</p>
      <p id="delegation-error" role="status"></p>
      <ul id="delegation-tasks" aria-label="Delegated tasks" aria-live="polite"></ul>
    </dialog>
    <dialog id="schedules-dialog" class="schedule-dialog" aria-labelledby="schedules-heading" aria-describedby="schedules-branch">
      <div class="schedule-row-heading"><h2 id="schedules-heading">Schedules</h2><button id="schedules-close" type="button" autofocus>Close</button></div>
      <p class="schedule-branch" id="schedules-branch"></p>
      <p class="schedule-help">Pending prompts and recent outcomes. Cancelling stops future occurrences but does not withdraw any already queued or submitted.</p>
      <p id="schedules-status" role="status"></p>
      <ul id="schedule-jobs" aria-label="Scheduled prompts"></ul>
    </dialog>
    <dialog id="schedule-editor" class="schedule-dialog" aria-labelledby="schedule-editor-heading" aria-describedby="schedule-editor-branch schedule-editor-next">
      <h2 id="schedule-editor-heading">Edit schedule</h2>
      <p id="schedule-editor-branch" class="schedule-branch"></p>
      <p id="schedule-editor-next" class="schedule-state"></p>
      <form id="schedule-edit-form">
        <fieldset id="schedule-edit-fields" aria-labelledby="schedule-editor-heading">
          <label>Scheduled prompt <textarea id="schedule-edit-prompt" rows="4" required></textarea></label>
          <div id="schedule-edit-calendar">
            <label>Repeat
              <select id="schedule-edit-pattern">
                <option value="once">One time</option><option value="daily">Daily</option>
                <option value="weekdays">Weekdays (Mon–Fri)</option><option value="weekly">Weekly</option>
              </select>
            </label>
            <label id="schedule-edit-local-field">Date and time <input id="schedule-edit-local" type="datetime-local" required></label>
            <div id="schedule-edit-recurrence" hidden>
              <label id="schedule-edit-weekday-field">Day of week
                <select id="schedule-edit-weekday" required>
                  <option value="">Choose a day</option>
                </select>
              </label>
              <label>Time <input id="schedule-edit-clock" type="time" required></label>
              <label>Start date (optional) <input id="schedule-edit-start" type="date"></label>
              <p class="schedule-help">A run that is missed or more than a minute late is skipped, not made up.</p>
            </div>
          </div>
          <div id="schedule-edit-messages" hidden>
            <label>Message trigger
              <select id="schedule-edit-message-kind"><option value="after">Once, after</option><option value="every">Every</option></select>
            </label>
            <label>Message count
              <input id="schedule-edit-message-count" type="number" min="1" max="${scheduleMaxCount}" step="1" inputmode="numeric" required aria-describedby="schedule-edit-count-help">
              <small id="schedule-edit-count-help">Counts new saved user and assistant messages in this branch. Changing the count restarts counting from zero and drops any occurrence waiting to post.</small>
            </label>
          </div>
          <label>Time zone
            <input id="schedule-edit-zone" type="text" aria-describedby="schedule-edit-zone-help" required spellcheck="false">
            <small id="schedule-edit-zone-help">Use a name like America/New_York, or UTC.</small>
          </label>
          <div id="schedule-edit-end" hidden>
            <label>Deadline (optional)
              <input id="schedule-edit-deadline" type="datetime-local" aria-describedby="schedule-edit-deadline-help schedule-edit-current-deadline">
              <small id="schedule-edit-deadline-help">A new deadline uses the schedule’s time zone. An unchanged deadline keeps its original time zone.</small>
            </label>
            <p class="schedule-state" id="schedule-edit-current-deadline" hidden></p>
            <button id="schedule-edit-clear-deadline" type="button">Clear deadline</button>
            <label>Stop after total deliveries (optional)
              <input id="schedule-edit-deliveries" type="number" min="1" max="${scheduleMaxCount}" step="1" inputmode="numeric" aria-describedby="schedule-edit-delivered">
            </label>
            <p class="schedule-state" id="schedule-edit-delivered" hidden></p>
          </div>
          <p id="schedule-edit-remove-end" class="schedule-help" hidden>Saving as a one-time schedule removes its end conditions.</p>
          <p id="schedule-edit-prompt-help" class="schedule-help"></p>
        </fieldset>
        <p id="schedule-edit-status" role="status"></p>
        <div class="schedule-edit-actions">
          <button id="schedule-edit-discard" type="button">Discard</button>
          <button id="schedule-edit-save" class="primary" type="submit">Save</button>
        </div>
      </form>
    </dialog>
  </main>
  <aside id="pi-run" aria-labelledby="pi-run-heading" hidden>
    <div class="run-controls masthead">
      <h2 id="pi-run-heading">Pi run</h2>
      <button id="pi-run-jump" type="button" aria-controls="pi-run-view" hidden>Jump to latest</button>
      <button id="pi-run-close" type="button" aria-label="Close Pi run">Close</button>
    </div>
    <p class="run-status"><span id="pi-run-message" role="status"></span><span id="pi-run-elapsed"></span></p>
    <div class="run-scope" id="pi-run-scope" hidden>
      <button id="pi-run-back" type="button">← Parent run</button>
      <span id="pi-run-context"></span>
    </div>
    <div class="run-sections" id="pi-run-sections" role="group" aria-label="Run sections" hidden>
      <button id="pi-run-timeline" type="button" aria-pressed="true">Timeline</button>
      <button id="pi-run-files" type="button" aria-pressed="false">Files &amp; raw</button>
    </div>
    <div id="pi-run-view" tabindex="0" aria-label="Run details">
      <p id="pi-run-task" hidden></p>
      <div id="pi-run-data"></div>
    </div>
  </aside>
</div>
</body>
</html>
`;

export const pageJs = ({ appHostnames, chatOrigins, pagesAvailable }: {
  appHostnames: readonly string[]; chatOrigins: readonly string[]; pagesAvailable: boolean;
}) => `import markdownit from ${JSON.stringify(markdownScriptPath)};
import katex from ${JSON.stringify(katexScriptPath)};
import { attachmentComposer, downloadAttachment, fileSize, requestId } from "/web/attachments.ts";
import { createBranchTree } from "/web/branch-tree.ts";
import { derive, scopeAppStep } from "/web/cards.ts";
import { drawButtonIcon } from "/web/icons.ts";
import { mathMarkdown } from "/web/math.ts";
import { mentionComposer } from "/web/mentions.ts";
import { createRunInspector } from "/web/pi-run.ts";
import { scheduleControls } from "/web/schedules.ts";
import { branchRoleHelp, canCancelDelegation, entryAttachments, isOwnMessage, validBranchRole } from "/web/shared.ts";
import { builtInSteps as baseSteps, runIdOf, webEvidenceStep } from "/web/steps.ts";
${pagesAvailable ? `import { pagePreviews } from "${pagesPreviewScript}";` : ""}

const $ = id => document.getElementById(id);
const rootId = ${ROOT_CONVERSATION_ID};
const codemodeTool = ${JSON.stringify(CODEMODE_TOOL_NAME)};
const builtInSteps = [...baseSteps, webEvidenceStep(codemodeTool)];
const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const branchRequestMs = 8000;
// What the page holds: the agent data of the selected branch (entries, live), and what the reader has done to the
// view (the pane they opened and the button that opened it).
const app = {
  branch: null, branches: [], totalCost: 0, entries: [], before: null, live: {}, socket: null, models: [],
  pane: undefined, opener: undefined,
};
// The selected branch's app steps follow the built-ins. Switching invalidates any import still in flight.
let steps = builtInSteps;
let appKey = "";
let appRevision = 0;

function money(value) { return "$" + value.toFixed(value > 0 && value < 0.01 ? 4 : 2); }

async function api(path, options = {}) {
  const init = { ...options };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
    init.headers = { "Content-Type": "application/json" };
  }
  const response = await fetch(path, init);
  if (response.ok) return response.json();
  const value = await response.json().catch(() => undefined);
  throw Object.assign(new Error(value?.error || "HTTP " + response.status), {
    status: response.status, notAccepted: response.status < 500 && value?.notAccepted === true,
  });
}

function notice(text, copyDraft = false) {
  $("notice").textContent = text || "";
  $("notice").hidden = !text;
  $("notice").classList.toggle("copy-draft", copyDraft);
}

function guard(fn) {
  return async (...args) => {
    try { notice(""); await fn(...args); } catch (error) { notice(error.message); }
  };
}

// The run a "pi-run" pane is about (see piRunStep). One opened from a result names its run. One opened from a live
// card names the call: read the run from the call's live slot, and once that is gone, from the result it left.
function resolveRun(ref) {
  if (ref.runId) return { id: ref.runId, durationMs: ref.durationMs };
  const slot = app.live.tools?.find(slot => slot.name === "pi" && slot.callId === ref.callId);
  if (slot && slot.status !== "done") return { id: runIdOf(slot.details), pending: true };
  for (let i = app.entries.length - 1; i >= 0; i--) {
    for (const message of (app.entries[i].model || []).toReversed()) {
      if (message.role === "toolResult" && message.toolName === "pi" && message.toolCallId === ref.callId) {
        return { id: runIdOf(message.details), durationMs: message.durationMs, settled: true };
      }
      // An earlier round that reused the ID is not this call: stop at the call itself.
      if (message.role === "assistant" && message.content.some(block => block.type === "toolCall" && block.id === ref.callId)) return {};
    }
  }
  return {};
}

// Stay at the bottom, or keep the first visible entry at the same offset when the chat reflows.
function keepChatPlace(change) {
  const box = $("transcript");
  const top = box.getBoundingClientRect().top;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 2;
  const children = $("entries").children;
  let lo = 0, hi = children.length;
  while (lo < hi) {
    const i = (lo + hi) >>> 1;
    if (children[i].getBoundingClientRect().bottom <= top) lo = i + 1; else hi = i;
  }
  const anchor = children[lo];
  const offset = anchor && anchor.getBoundingClientRect().top - top;
  change();
  if (atBottom) box.scrollTop = box.scrollHeight;
  else if (anchor) box.scrollTop += anchor.getBoundingClientRect().top - box.getBoundingClientRect().top - offset;
}

const runInspector = createRunInspector({
  resolveRun, keepChatPlace, getOpener: () => app.opener,
  onClose: () => { app.pane = undefined; render(); },
});

function current() { return app.branches.find(branch => branch.id === app.branch); }

/*
 * A stream frame arrives about ten times a second while a branch answers. Rendering one must leave the nodes already
 * on the page in place: a node replaced between a press and its release gets no click, and loses its selection and
 * scroll position. So the branch list is updated in place, and a frame only adds the transcript's new entries.
 */
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

// A watermark covers only entries loaded into this tab's selected transcript while visible. The branch list
// can discover newer messages, but never marks them read. Keep a memory copy if localStorage is blocked.
const readWatermarks = new Map();
const readKey = id => "aipatty.read-through." + id;
let loadedMessageId = 0;
function readThrough(id) {
  const memory = readWatermarks.get(id) ?? 0;
  try {
    const saved = Number(localStorage.getItem(readKey(id)));
    if (Number.isSafeInteger(saved)) return Math.max(memory, saved);
  } catch {}
  return memory;
}

function markViewedMessages() {
  if (!loadedMessageId || document.visibilityState !== "visible" || loadedMessageId <= readThrough(app.branch)) return false;
  readWatermarks.set(app.branch, loadedMessageId);
  try { localStorage.setItem(readKey(app.branch), String(loadedMessageId)); } catch {}
  return true;
}

function noteLoadedMessages(entries) {
  const message = entries.findLast(entry => isOwnMessage(entry, app.branch));
  if (!message) return false;
  loadedMessageId = Math.max(loadedMessageId, message.id);
  const branch = current();
  const advanced = branch && message.id > (branch.latestMessageId ?? 0);
  if (advanced) branch.latestMessageId = message.id;
  return markViewedMessages() || advanced;
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  markViewedMessages();
  renderBranchTree(); // Another tab may have advanced a shared watermark while this one was hidden.
});

function renderBranchTree(reveal = false) {
  branchTree.render(app.branches.map(branch => ({
    ...branch, unread: (branch.latestMessageId ?? 0) > readThrough(branch.id),
  })), app.branch, reveal);
}

function renderBranches(reveal = false) {
  renderBranchTree(reveal);
  renderBranchControls();
}

function renderBranchControls() {
  const branch = current();
  $("archive").hidden = !branch || branch.id === rootId;
  $("title").classList.toggle("is-busy", !!branch?.busy);
  if (!branch) return;
  setText($("title"), "#" + branch.id + " · " + branch.title);
  document.title = branch.title + " · aipatty";
  setText($("cost"), money(branch.cost) + " / " + money(app.totalCost));
  const ref = branch.model ? branch.model.provider + "/" + branch.model.modelId : "";
  const picker = $("model");
  if (![...picker.options].some(option => option.value === ref)) {
    const option = document.createElement("option");
    option.value = ref;
    option.textContent = (branch.model ? branch.model.modelId : "(none)") + " (unavailable)";
    picker.prepend(option);
  }
  if (picker.value !== ref) picker.value = ref;
  if ($("thinking").value !== branch.thinking) $("thinking").value = branch.thinking;
}

/*
 * Drawing the card pipeline's output. A stream frame arrives about ten times a second while a branch answers, and
 * the whole pipeline runs again for each. A card on screen is kept and only the parts of it that changed are
 * touched, for the same reason as the branch list above.
 */

const appHostnames = ${JSON.stringify(appHostnames.map(host => host.replace(/\.$/, "")))};
const hostname = url => url.hostname.replace(/\\.$/, "");
const originKey = url => url.protocol + "//" + hostname(url) + (url.port ? ":" + url.port : "");
const chatOrigins = new Set([...${JSON.stringify(chatOrigins)}, location.origin].map(origin => originKey(new URL(origin))));
// Inline the route patterns so chat startup doesn't depend on Pages or app assets being served.
const pagePathPattern = ${pagePathPattern};
const appRootPathPattern = ${appRootPathPattern};
const isInternalLinkPath = href => pagePathPattern.test(href) || appRootPathPattern.test(href);
function sameOriginInternalPath(href) {
  // Check the literal path, not URL.pathname, which repairs some noncanonical inputs.
  // The authority cannot contain userinfo, escapes, backslashes or whitespace.
  const raw = /^https?:\\/\\/[^/\\\\?#@%\\s\\x00-\\x1f\\x7f]+(\\/.*)$/i.exec(href);
  if (!raw || !isInternalLinkPath(raw[1])) return;
  try { if (new URL(href).origin === location.origin) return raw[1]; }
  catch { /* Not an absolute URL. */ }
}
function httpLink(href) {
  if (!/^https?:\\/\\//i.test(href)) return;
  try {
    const url = new URL(href);
    if (!url.username && !url.password) return url;
  } catch { /* Not an HTTP(S) URL. */ }
}

// Keep the older hostname-wide filter for tool Markdown, web evidence and delegation links.
function allowCardLink(href) {
  if (isInternalLinkPath(href)) return true;
  const url = httpLink(href);
  return !!url && !appHostnames.includes(hostname(url));
}
function allowChatLink(href) {
  if (isInternalLinkPath(href)) return true;
  const url = httpLink(href);
  return !!url && !chatOrigins.has(originKey(url));
}

function makeMarkdown(allowLink, exactDestinations = false) {
  const markdown = markdownit({ html: false, breaks: true });
  const parseLinkDestination = markdown.helpers.parseLinkDestination;
  const isLiteralPath = exactDestinations ? isInternalLinkPath : href => appRootPathPattern.test(href);
  markdown.helpers = { ...markdown.helpers, parseLinkDestination(source, start, max) {
    const parsed = parseLinkDestination(source, start, max);
    // Inline links and references unescape Markdown before normalizeLink. Check literal paths
    // before granting the internal exception, including relative Pages paths in chat prose.
    if (parsed.ok && (isLiteralPath(parsed.str) || sameOriginInternalPath(parsed.str))) {
      const raw = source.slice(start, parsed.pos);
      if ((raw.startsWith("<") ? raw.slice(1, -1) : raw) !== parsed.str) return { ...parsed, ok: false };
    }
    return parsed;
  } };
  const normalizeLink = markdown.normalizeLink.bind(markdown);
  markdown.normalizeLink = href => {
    const path = sameOriginInternalPath(href);
    if (path) return path;
    // Normalization can drop an empty userinfo marker. Reject it before it disappears.
    if (exactDestinations && /^https?:[/\\\\]+[^/\\\\?#]*@/i.test(href.trim())) return "";
    const normalized = normalizeLink(href);
    // Don't let normalization (e.g. trimming spaces) turn a noncanonical destination into an internal link.
    return isInternalLinkPath(normalized) ? href : normalized;
  };
  markdown.validateLink = allowLink;
  markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
    const token = tokens[index];
    // The parser can emit an empty href for [label](); don't navigate back to the app.
    if (!allowLink(token.attrGet("href") || "")) return "<a>";
    token.attrSet("target", "_blank");
    token.attrSet("rel", "noopener noreferrer");
    return renderer.renderToken(tokens, index, options);
  };
  markdown.renderer.rules.image = () => "[image]";
  markdown.renderer.rules.table_open = () => '<div class="markdown-table"><table>\\n';
  markdown.renderer.rules.table_close = () => "</table></div>\\n";
  markdown.renderer.rules.th_open = renderTableCell;
  markdown.renderer.rules.td_open = renderTableCell;
  return mathMarkdown(markdown, katex);
}

function renderTableCell(tokens, index, options, _env, renderer) {
  const token = tokens[index];
  const style = token.attrIndex("style");
  if (style !== -1) {
    // markdown-it sets a style attribute for alignment. Use stylesheet classes under the page's CSP.
    const [, value] = token.attrs[style];
    token.attrs.splice(style, 1);
    if (value === "text-align:center") token.attrJoin("class", "align-center");
    if (value === "text-align:right") token.attrJoin("class", "align-right");
    // Left is already the stylesheet default.
  }
  return renderer.renderToken(tokens, index, options);
}
const renderToolMarkdown = makeMarkdown(allowCardLink);
const renderChatMarkdown = makeMarkdown(allowChatLink, true);

// Only draw a body when its inputs change, so nested nodes survive stream updates.
const bodyText = new WeakMap();
function webEvidenceLabel(card) {
  const args = card.call?.arguments;
  const input = args?.query ?? args?.url;
  const label = typeof input === "string" ? input.replace(/\\s+/g, " ").trim() : "";
  return card.message.toolName + (label ? " · " + label.slice(0, 160) + (label.length > 160 ? "…" : "") : "");
}
const formats = {
  text(body, text) { body.textContent = text; },
  markdown(body, text, card) {
    if (card.kind !== "prose") return renderToolMarkdown(body, text);
    renderChatMarkdown(body, text);
    for (const link of body.querySelectorAll("a[href]")) {
      if (isInternalLinkPath(link.getAttribute("href"))) continue;
      const destination = document.createElement("bdi");
      destination.className = "markdown-destination";
      destination.dir = "ltr";
      // Use the browser-resolved href, not the label or the source Markdown spelling.
      destination.textContent = "(" + link.href + ")";
      link.after(" ", destination);
    }
  },
  "web-evidence"(body, text, card) {
    const details = document.createElement("details");
    details.open = body.querySelector("details")?.open === true;
    const summary = document.createElement("summary");
    summary.textContent = webEvidenceLabel(card);
    const evidence = document.createElement("div");
    evidence.textContent = text;
    const links = document.createElement("ul");
    for (const source of card.links) {
      if (!allowCardLink(source.href)) continue;
      const item = document.createElement("li");
      item.append(linkNode(source));
      links.append(item);
    }
    details.append(summary, ...(links.childElementCount ? [links] : []), evidence);
    body.replaceChildren(details);
  },
};

function sendMessage(branch, message, signal) {
  return api("/api/conversations/" + branch + "/messages", { method: "POST", body: { ...message, whenBusy: "followUp" }, signal });
}

// Carry out a button's action against the selected branch. These are all the actions there are (see Action in
// src/web/cards.ts).
async function act(action, button) {
  if (action.type === "send") await sendMessage(app.branch, { content: action.content, requestId: requestId() });
  else if (action.type === "abort") await api("/api/conversations/" + app.branch + "/abort", { method: "POST" });
  else if (action.type === "fork") openBranchEditor("fork", button, action.at);
  else if (action.type === "openPane") {
    app.pane = action.pane;
    app.opener = button;
    // Pressing the button of the pane that is open starts it again.
    shownPane = undefined;
    render();
  } else throw new Error("Unknown action " + action.type);
}

function buttonNode({ label, action }) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.action = action.type;
  if (action.type === "fork") {
    drawButtonIcon(button, "fork", label);
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", "branch-editor");
  } else button.textContent = label;
  button.addEventListener("click", guard(() => act(action, button)));
  return button;
}

// An absolute http(s) URL opens in a new tab and a path stays on this server. Anything else is not a link.
function linkNode({ label, href = "" }) {
  const external = /^https?:\\/\\//i.test(href) && URL.canParse(href);
  const local = href[0] === "/" && href[1] !== "/" && href[1] !== "\\\\";
  const node = document.createElement(external || local ? "a" : "span");
  node.textContent = label;
  if (external || local) node.href = href;
  if (external) {
    node.target = "_blank";
    node.rel = "noopener noreferrer";
  }
  return node;
}

// Use the regular fragment navigation (including Back and links to a branch not yet in the sidebar).
function sourceBranchLink(id, label) {
  const link = document.createElement("a");
  link.href = "#" + id;
  link.className = "source-branch";
  link.textContent = label;
  return link;
}

function drawCard(node, precard) {
  const toolError = precard.kind === "toolResult" && precard.message.isError;
  const roleClass = precard.kind === "prose" ? precard.displayRole : precard.message?.role;
  const classes = new Set(["entry", precard.kind, roleClass, precard.inherited && "inherited", toolError && "tool-error", precard.style]);
  const className = [...classes].filter(Boolean).join(" ");
  if (node.className !== className) node.className = className;
  if (node.hidden !== precard.hidden) node.hidden = precard.hidden;
  const [head, body] = node.children;
  const [role, inherited] = head.firstChild.children;
  setText(role, precard.label);
  inherited.hidden = !precard.inherited;
  const headerLinks = precard.format === "web-evidence" ? [] : precard.message?.toolName === codemodeTool
    ? precard.links.filter(source => allowCardLink(source.href)) : precard.links;
  const controls = JSON.stringify([headerLinks, precard.buttons]);
  if (node.dataset.controls !== controls) {
    node.dataset.controls = controls;
    head.replaceChildren(head.firstChild, ...headerLinks.map(linkNode), ...precard.buttons.map(buttonNode));
  }
  head.hidden = !precard.label && !headerLinks.length && !precard.buttons.length;
  const attached = precard.kind === "prose" && precard.message.role === "user" ? entryAttachments(precard.entry) : [];
  let files = node.children[2];
  const renderedFiles = attached.length ? JSON.stringify(attached) : "";
  if (!renderedFiles) files?.remove();
  else if (files?.dataset.items !== renderedFiles) {
    if (!files) {
      files = document.createElement("ul");
      files.className = "sent-files";
      files.setAttribute("aria-label", "Message attachments");
      node.append(files);
    }
    files.dataset.items = renderedFiles;
    files.replaceChildren(...attached.map(file => {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = file.name + " · " + fileSize(file.size);
      button.title = "Download " + file.name;
      button.setAttribute("aria-label", button.title);
      button.addEventListener("click", guard(() => downloadAttachment(precard.branch, precard.entry.id, file)));
      li.append(button);
      return li;
    }));
  }
  ${pagesAvailable ? "if (drawPagePreview(body, precard)) return;" : ""}
  const format = Object.hasOwn(formats, precard.format) ? precard.format : "text";
  const key = format === "web-evidence" ? JSON.stringify([precard.text, webEvidenceLabel(precard), precard.links]) : precard.text;
  if (body.dataset.format !== format || bodyText.get(body) !== key) {
    formats[format](body, precard.text, precard);
    body.dataset.format = format;
    bodyText.set(body, key);
  }
}

/** Make a container show the given precards, in order, keeping the card of every key it already shows. */
function drawCards(container, precards) {
  // Prune first: moving a surviving card past a stale one would restart any iframe inside it.
  const keys = new Set(precards.map(card => card.key));
  const old = new Map();
  for (const node of [...container.children]) {
    if (keys.has(node.dataset.key)) old.set(node.dataset.key, node);
    else node.remove();
  }
  precards.forEach((precard, index) => {
    let node = old.get(precard.key);
    if (!node) {
      node = document.createElement("div");
      node.dataset.key = precard.key;
      const head = document.createElement("div");
      head.className = "card-head";
      const label = document.createElement("div");
      label.className = "card-label";
      const linkedBranch = precard.sourceBranch ?? precard.destinationBranch;
      const role = linkedBranch ? sourceBranchLink(linkedBranch, precard.label) : document.createElement("span");
      role.classList.add("role");
      const inherited = document.createElement("span");
      inherited.className = "inherited-marker";
      inherited.textContent = "Inherited";
      label.append(role, inherited);
      head.append(label);
      const body = document.createElement("div");
      body.className = "card-body";
      node.append(head, body);
    }
    drawCard(node, precard);
    if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
  });
}

function drawSurround(surround) {
  const header = $("card-header");
  const items = JSON.stringify(surround.header);
  if (header.dataset.items !== items) {
    header.dataset.items = items;
    header.replaceChildren(...surround.header.map(linkNode));
  }
  header.hidden = !surround.header.length;
  if (document.body.className !== surround.style) document.body.className = surround.style;
}

// The pane on screen, as the JSON of its reference.
let shownPane;
function showPane(ref) {
  const key = ref && JSON.stringify(ref);
  if (key === shownPane) return;
  shownPane = key;
  if (ref?.type === "pi-run") runInspector.open(ref);
  else {
    runInspector.close();
    if (ref) notice("This page has no pane of type " + ref.type + ".");
  }
}

// A failure is reported once per selection, not once a frame. Keep it separate from composer/action notices.
const cardProblems = new Map();
function showCardProblems() {
  $("card-notice").textContent = [...cardProblems.values()].join("\\n");
  $("card-notice").hidden = !cardProblems.size;
}
function reportStep(step, error) {
  if (cardProblems.has(step)) return;
  cardProblems.set(step, "Card step " + step + " failed (" + error + "). The cards it could not change are shown without it.");
  showCardProblems();
}
function setAppSteps(ids) {
  const key = ids.join(",");
  if (appKey === key) return;
  appKey = key;
  const revision = ++appRevision;
  steps = builtInSteps;
  cardProblems.clear();
  showCardProblems();
  if (!ids.length) return;
  void Promise.all(ids.map(async id => {
    try {
      const { steps } = await import("/apps/" + id + "/web.ts");
      if (!Array.isArray(steps) || steps.some(step => typeof step?.name !== "string"
        || (step.card !== undefined && typeof step.card !== "function")
        || (step.surround !== undefined && typeof step.surround !== "function"))) {
        throw new Error("Expected an array of named card steps");
      }
      return { id, steps: steps.map(step => scopeAppStep(id, step)) };
    } catch (error) { return { id, error }; }
  })).then(results => {
    if (revision !== appRevision) return;
    for (const { id, error } of results) {
      if (error) cardProblems.set(id, "Could not load cards for app " + id + " (" + error + "). Showing the built-in cards instead.");
    }
    showCardProblems();
    steps = [...builtInSteps, ...results.flatMap(result => result.steps || [])];
    render();
  });
}

/** Change the transcript, and keep it scrolled to the bottom if it was there. */
function keepAtBottom(change) {
  const box = $("transcript");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  change();
  if (atBottom) box.scrollTop = box.scrollHeight;
}

${pagesAvailable ? "const drawPagePreview = pagePreviews(keepAtBottom, codemodeTool);" : ""}

/** Change the transcript above what is shown, and keep what is shown where it is. */
function keepBelow(change) {
  const box = $("transcript");
  const { scrollHeight, scrollTop } = box;
  change();
  box.scrollTop = scrollTop + box.scrollHeight - scrollHeight;
}

/** Run the card pipeline on what the page holds, and make the screen show the result. */
function render(keep = keepAtBottom) {
  const { precards, surround } = derive(
    { branch: app.branch, entries: app.entries, live: app.live }, steps, { pane: app.pane, report: reportStep },
  );
  keep(() => {
    drawCards($("entries"), precards.filter(precard => precard.entry));
    drawCards($("live"), precards.filter(precard => !precard.entry));
    $("older").hidden = app.before === null;
    drawSurround(surround);
  });
  $("abort").disabled = !app.live.run;
  showPane(surround.pane);
  runInspector.resolve();
}

// A branch switch or replacement snapshot supersedes any pending load for the old transcript.
let transcriptRevision = 0;
function newTranscript() {
  transcriptRevision++;
  $("older").disabled = false;
}

const delegationsDialog = $("delegations-dialog");
$("show-delegations").addEventListener("click", () => {
  const branch = current();
  if (!branch || delegationsDialog.open) return;
  $("delegation-branch").textContent = "Branch #" + branch.id + " · " + branch.title;
  $("delegation-error").textContent = "";
  $("branch-more").focus({ preventScroll: true }); // Like Edit role, restore focus to the visible opener on close.
  delegationsDialog.showModal();
});
$("delegations-close").addEventListener("click", () => delegationsDialog.close());

function drawDelegations(tasks) {
  const list = $("delegation-tasks");
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  const focusedCard = focused?.closest("#delegation-tasks > li");
  const previous = new Map(Array.from(list.children, node => [node.dataset.id, node]));
  let cursor = list.firstChild;
  for (const task of tasks) {
    const card = previous.get(task.id) || document.createElement("li");
    card.dataset.id = task.id;
    previous.delete(task.id);
    const key = JSON.stringify(task);
    if (key !== card.dataset.revision) {
      card.dataset.revision = key;
      const heading = document.createElement("strong");
      heading.textContent = task.status[0].toUpperCase() + task.status.slice(1) + " · ";
      const id = document.createElement("small");
      id.textContent = " · " + task.id;
      const prompt = document.createElement("p");
      prompt.textContent = task.prompt;
      const destination = sourceBranchLink(task.delegate, "Branch #" + task.delegate);
      destination.addEventListener("click", event => {
        // Let normal fragment navigation (and modified clicks) work as on the transcript.
        if (!event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) delegationsDialog.close();
      });
      card.replaceChildren(heading, destination, id, prompt);
      if (task.summary || task.reason) {
        const detail = document.createElement("p");
        detail.textContent = task.summary || task.reason;
        card.append(detail);
      }
      for (const url of task.links || []) {
        const path = sameOriginInternalPath(url);
        const href = path && pagePathPattern.test(path) ? path : url;
        if (!allowCardLink(href)) continue;
        const link = document.createElement("a");
        link.href = href;
        link.textContent = url;
        link.rel = "noopener noreferrer";
        link.target = "_blank";
        card.append(link);
      }
      if (task.remaining?.length) {
        const items = document.createElement("ul");
        for (const issue of task.remaining) {
          const item = document.createElement("li");
          item.textContent = issue;
          items.append(item);
        }
        card.append("Unresolved:", items);
      }
      if (canCancelDelegation(task)) {
        const parent = app.branch;
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.textContent = "Cancel tracking";
        cancel.addEventListener("click", async () => {
          const warning = task.submissionId === undefined ? "This prevents delivery only if the message has not already been admitted."
            : "This does not stop work in the delegate branch.";
          if (!confirm("Cancel tracking this task? " + warning)) return;
          $("delegation-error").textContent = "";
          if (document.activeElement === cancel) destination.focus({ preventScroll: true });
          cancel.disabled = true;
          try { await api("/api/conversations/" + parent + "/delegations/" + task.id, { method: "DELETE" }); }
          catch (error) {
            if (app.branch !== parent) return;
            if (delegationsDialog.open) $("delegation-error").textContent = error.message;
            else notice(error.message);
          }
          finally { cancel.disabled = false; }
        });
        card.append(cancel);
      }
    }
    if (card !== cursor) list.insertBefore(card, cursor);
    cursor = card.nextSibling;
  }
  for (const card of previous.values()) card.remove();
  const active = tasks.filter(canCancelDelegation).length;
  setText($("delegation-count"), tasks.length ? active + " active · " + (tasks.length - active) + " recent outcomes"
    : "No delegated tasks in this branch.");
  if (focused && focused !== document.activeElement) {
    // Only restore focus if the update displaced it. A finished task may have lost its cancel button.
    const next = focused.isConnected ? focused : focusedCard?.isConnected
      ? (focused.matches("button") && focusedCard.querySelector("button")) || focusedCard.querySelector(".source-branch")
      : null;
    (next ?? $("delegations-close")).focus({ preventScroll: true });
  }
}

// Once the selected branch has supplied a frame, a list response must not replace its running state.
let streamBusy;
function connect(id) {
  if (app.socket) app.socket.close();
  const url = new URL("/api/conversations/" + id + "/stream", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  app.socket = socket;
  socket.addEventListener("message", event => {
    if (app.socket !== socket) return;
    const frame = JSON.parse(event.data);
    if (frame.type === "delegations") {
      drawDelegations(frame.tasks);
      return;
    }
    let received;
    if (frame.type === "state") {
      received = app.entries = frame.entries;
      app.before = frame.before;
      loadedMessageId = 0;
      newTranscript();
    } else if (frame.type === "update") {
      received = frame.appended;
      app.entries = app.entries.concat(received);
    } else {
      return;
    }
    app.live = frame.live || {};
    if (frame.apps) setAppSteps(frame.apps);
    const branch = current();
    const wasBusy = branch?.busy;
    streamBusy = frame.busy;
    if (branch) {
      branch.busy = streamBusy;
      branch.cost = frame.usage.cost;
      if (wasBusy && !streamBusy) refreshBranches();
    }
    render();
    if (noteLoadedMessages(received) || wasBusy !== streamBusy) renderBranchTree();
    renderBranchControls();
  });
  socket.addEventListener("close", () => {
    if (app.socket !== socket) return;
    streamBusy = undefined; // Let ordinary polling update the running state during a disconnect.
    setTimeout(() => { if (app.socket === socket) connect(id); }, 2000);
  });
}

let branchListRequest = 0;
let branchListApplied = 0;
let pendingBranchLink = null;
function reportUnavailableBranchLink(id) {
  const unavailable = "Branch #" + id + " is not available.";
  notice(unavailable);
  // An archived source still has a by-ID history. The normal sidebar and selection stay unchanged.
  const readById = " To read its history, run: aipatty branches read " + id;
  void api("/api/conversations/" + id + "?limit=1", { signal: AbortSignal.timeout(branchRequestMs) }).then(({ branch }) => {
    if (branch?.archived && $("notice").textContent === unavailable) notice("Branch #" + id + " is archived." + readById);
  }, error => {
    if (error.status !== 404 && $("notice").textContent === unavailable) {
      notice(unavailable + " Could not check whether it is archived." + readById);
    }
  });
}
async function refreshBranches() {
  const request = ++branchListRequest;
  const { branches, totalCost } = await api("/api/branches");
  // A poll started before a branch change can return after the new list.
  if (request < branchListApplied) return;
  branchListApplied = request;
  // An in-flight poll can be older than a message just delivered by the stream, even after switching away.
  const known = new Map(app.branches.map(branch => [branch.id, branch.latestMessageId]));
  for (const branch of branches) {
    branch.latestMessageId = Math.max(branch.latestMessageId ?? 0, known.get(branch.id) ?? 0) || null;
    if (branch.id === app.branch && streamBusy !== undefined) branch.busy = streamBusy;
  }
  app.branches = branches;
  app.totalCost = totalCost;
  mentions.draw();
  if (pendingBranchLink !== null) {
    const { id, afterRequest } = pendingBranchLink;
    if (request > afterRequest) {
      pendingBranchLink = null;
      if (branches.some(branch => branch.id === id)) return selectBranch(id);
      reportUnavailableBranchLink(id);
    }
  }
  if (app.branch !== null && !current()) await leaveArchivedBranch();
  else renderBranches();
}

async function selectBranch(id) {
  if (delegationsDialog.open) delegationsDialog.close();
  pendingBranchLink = null;
  notice("");
  // Reset even if the next branch has the same app list: its stream supplies the authoritative selection.
  appKey = null;
  setAppSteps([]);
  app.branch = id;
  composer.select(id);
  scheduler.select();
  streamBusy = undefined;
  loadedMessageId = 0;
  app.entries = [];
  app.before = null;
  app.live = {};
  drawDelegations([]); // Clear on branch changes, not while retrying the same branch's stream.
  app.pane = app.opener = undefined;
  history.replaceState(null, "", "#" + id);
  newTranscript();
  render();
  renderBranches(true);
  connect(id);
}

function reportArchive({ text, hadFiles, routed, pendingRoute, source }, copyDraft) {
  const archived = hadFiles ? "Branch archived. Unsent files were discarded." : "Branch archived.";
  if (pendingRoute !== undefined) {
    notice(archived + " Send to #" + pendingRoute + " was not confirmed. Check the source receipt with aipatty branches read "
      + source + " before sending again. Original draft:\\n\\n" + text, true);
  } else if (text.trim() && (copyDraft || routed)) {
    notice(archived + " The current composer is unchanged. Copy any draft text you want to keep from below:\\n\\n" + text, true);
  } else if (text.trim()) notice(archived + (hadFiles ? " Your draft text was kept;" : " Your draft was kept;")
    + " sending it now goes to the root branch.");
  else if (hadFiles) notice(archived);
}

async function leaveArchivedBranch() {
  const rootHasDraft = composer.hasScopedDraft(rootId);
  const discarded = composer.discard(app.branch);
  await selectBranch(rootId);
  reportArchive(discarded, rootHasDraft);
}

const branchEditor = $("branch-editor");
const editorTitle = $("branch-editor-title");
const editorRole = $("branch-editor-role");
const editorFeedback = $("branch-editor-status");
const editorSave = $("branch-editor-save");
const editorCancel = $("branch-editor-cancel");
let editingBranch;
function openBranchEditor(mode, opener, at) {
  if (branchEditor.open) return;
  const branch = current();
  if (mode !== "new" && !branch) return;
  editingBranch = { mode, branch: branch?.id, at };
  const edit = mode === "role";
  $("branch-editor-heading").textContent = edit ? "Edit branch role" : mode === "fork" ? "Fork branch" : "New branch";
  const detail = $("branch-editor-context");
  detail.hidden = mode === "new";
  detail.textContent = detail.hidden ? "" : "Branch #" + branch.id + " · " + branch.title + (at === undefined ? "" : " · entry " + at);
  $("branch-editor-title-field").hidden = editorTitle.disabled = edit;
  editorTitle.value = "";
  editorRole.value = edit ? branch.role ?? "" : "";
  editorFeedback.textContent = "";
  editorSave.textContent = edit ? "Save role" : mode === "fork" ? "Fork" : "Create";
  opener.focus(); // Native dialog close returns focus here, not to a hidden overflow item.
  branchEditor.showModal();
  (edit ? editorRole : editorTitle).focus();
}
editorCancel.addEventListener("click", () => branchEditor.close());
branchEditor.addEventListener("cancel", event => { if (editorSave.disabled) event.preventDefault(); });
$("branch-editor-form").addEventListener("submit", guard(async event => {
  event.preventDefault();
  if (editorSave.disabled) return;
  const { mode, branch, at } = editingBranch;
  const role = validBranchRole(editorRole.value);
  if (role === undefined) { editorFeedback.textContent = branchRoleHelp; editorRole.focus(); return; }
  const target = "/api/conversations/" + branch;
  const title = editorTitle.value;
  const signal = AbortSignal.timeout(branchRequestMs);
  editorCancel.disabled = editorSave.disabled = true;
  let result;
  try {
    if (mode === "role") result = await api(target + "/role", { method: "PUT", body: { role }, signal });
    else if (mode === "fork") result = await api(target + "/fork", { method: "POST", body: { title, role, at }, signal });
    else result = await api("/api/branches", { method: "POST", body: { title, role }, signal });
  } catch (error) {
    const uncertain = signal.aborted || error.status === undefined || error.status >= 500;
    const guidance = mode !== "role" && uncertain ? " Check the branch list before retrying; the branch may already exist." : "";
    editorFeedback.textContent = (signal.aborted ? "The request timed out." : error.message) + guidance;
    return;
  } finally {
    editorCancel.disabled = editorSave.disabled = false;
  }
  branchEditor.close();
  await refreshBranches();
  if (mode !== "role") await selectBranch(result.id);
}));

async function loadModels() {
  const { models } = await api("/api/models");
  app.models = models;
  $("model").replaceChildren(...models.map(model => {
    const option = document.createElement("option");
    option.value = model.provider + "/" + model.modelId;
    option.textContent = model.modelId + " (" + model.provider + ")";
    return option;
  }));
  $("thinking").replaceChildren(...thinkingLevels.map(level => {
    const option = document.createElement("option");
    option.value = option.textContent = level;
    return option;
  }));
}

$("skip-to-chat").addEventListener("click", event => {
  event.preventDefault(); // The fragment names the selected branch.
  $("input").focus();
});

const expand = $("expand");
drawButtonIcon($("send"), "play", "Send");
drawButtonIcon($("abort"), "stop", "Abort");
drawButtonIcon($("attach"), "attach", "Attach files");
drawButtonIcon(expand, "expand", "Expand message box");
expand.addEventListener("pointerdown", event => {
  // A tap during editing keeps the input focused; don't focus it when the keyboard is closed.
  if (document.activeElement === $("input")) event.preventDefault();
});
expand.addEventListener("click", () => {
  const expanded = expand.ariaExpanded !== "true";
  keepChatPlace(() => { expand.ariaExpanded = String(expanded); });
  drawButtonIcon(expand, expanded ? "collapse" : "expand", expanded ? "Collapse message box" : "Expand message box");
});

const mentions = mentionComposer({ input: $("input"), list: $("mention-picker"), status: $("mention-route"),
  send: $("send"), branches: () => app.branches, reflow: keepChatPlace });
const composer = attachmentComposer({
  input: $("input"), picker: $("file-picker"), attach: $("attach"), send: $("send"),
  chips: $("draft-files"), status: $("draft-status"), reflow: keepChatPlace, post: sendMessage, mentions,
  async postRoute(branch, body, signal) {
    const receipt = await api("/api/conversations/" + branch + "/route-message", { method: "POST", body, signal });
    if (receipt?.destination !== body.destination || !Number.isSafeInteger(receipt?.submissionId)) {
      throw new Error("Invalid branch mention receipt");
    }
  },
});
const scheduler = scheduleControls({ api, current, followBranch: () => {
  showBranches(false);
  if (menu.getClientRects().length) menu.focus();
} });
$("composer").addEventListener("submit", guard(async event => {
  event.preventDefault();
  await composer.submit();
}));
$("input").addEventListener("keydown", event => {
  if (event.defaultPrevented || event.key !== "Enter" || event.shiftKey || event.altKey) return;
  // Safari can report isComposing=false on the Enter that commits an IME candidate.
  if (event.isComposing || event.keyCode === 229) return;
  if (!event.ctrlKey && !event.metaKey && window.matchMedia("(hover: none) and (pointer: coarse)").matches) return;
  event.preventDefault();
  if (!event.repeat && $("mention-picker").hidden) $("composer").requestSubmit();
});
$("abort").addEventListener("click", guard(() => act({ type: "abort" })));
$("new").addEventListener("click", guard(() => openBranchEditor("new", $("new"))));
$("edit-role").addEventListener("click", guard(() => openBranchEditor("role", $("branch-more"))));
$("rename").addEventListener("click", guard(async () => {
  const branch = current();
  const title = prompt("Branch title", branch ? branch.title : "");
  if (!title) return;
  await api("/api/conversations/" + app.branch + "/title", { method: "PUT", body: { title } });
  await refreshBranches();
}));
$("archive").addEventListener("click", guard(async () => {
  const branch = current();
  if (!branch || branch.id === rootId) return;
  const { id, title } = branch;
  const conflict = $("input").value.trim() && composer.hasScopedDraft(rootId)
    ? "\\n\\nThe root branch has its own draft. This branch's unsent text will be shown in a notice to copy, not added to that draft." : "";
  if (!confirm("Archive “" + title + "” (#" + id + ")? It will be removed from the sidebar and any pending schedules will be cancelled. Its history and forks will be kept." + conflict)) return;
  await api("/api/conversations/" + id + "/archive", { method: "POST" });
  if (app.branch === id) await leaveArchivedBranch();
  else reportArchive(composer.discard(id), true);
  await refreshBranches();
}));
$("search").addEventListener("click", guard(async () => {
  const q = prompt("Search this branch for");
  if (!q) return;
  const { matches } = await api("/api/conversations/" + app.branch + "/search?q=" + encodeURIComponent(q));
  if (!matches.length) { notice("No matches"); return; }
  const results = $("notice");
  results.replaceChildren(...matches.flatMap((m, index) => {
    const label = m.label ?? m.role;
    return [(index ? "\\n" : "") + "[" + m.entryId + "] ", m.sourceBranch ? sourceBranchLink(m.sourceBranch, label) : label, ": " + m.excerpt];
  }));
  results.hidden = false;
}));
$("model").addEventListener("change", guard(async event => {
  const [provider, ...rest] = event.target.value.split("/");
  try {
    await api("/api/conversations/" + app.branch + "/model", { method: "PUT", body: { provider, modelId: rest.join("/") } });
  } finally {
    await refreshBranches();
  }
}));
$("thinking").addEventListener("change", guard(async event => {
  try {
    await api("/api/conversations/" + app.branch + "/thinking", { method: "PUT", body: { level: event.target.value } });
  } finally {
    await refreshBranches();
  }
}));
$("older").addEventListener("click", guard(async () => {
  const button = $("older");
  if (button.disabled || app.before === null) return;
  const revision = transcriptRevision;
  button.disabled = true;
  try {
    const page = await api("/api/conversations/" + app.branch + "?before=" + app.before);
    if (revision !== transcriptRevision) return;
    app.entries = page.entries.concat(app.entries);
    app.before = page.before;
    render(keepBelow);
    if (noteLoadedMessages(page.entries)) renderBranchTree();
  } finally {
    if (revision === transcriptRevision) button.disabled = false;
  }
}));
const menu = $("menu");
const branches = $("branches");
function showBranches(open) {
  branches.classList.toggle("open", open);
  menu.ariaExpanded = String(open);
  scheduler.sidebarVisibility();
}
const branchTree = createBranchTree($("branch-list"), id => {
  selectBranch(id);
  showBranches(false);
  if (menu.getClientRects().length) menu.focus();
});
menu.addEventListener("click", () => {
  const open = menu.ariaExpanded !== "true";
  showBranches(open);
  if (open && !scheduler.focusSidebar()) branchTree.focus();
});
document.addEventListener("focusin", event => {
  if (menu.ariaExpanded === "true" && event.target !== menu && !branches.contains(event.target) && !scheduler.isOpen()) showBranches(false);
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || menu.ariaExpanded !== "true" || !menu.getClientRects().length
    || runInspector.isOpen() || scheduler.isOpen() || delegationsDialog.open) return;
  showBranches(false);
  menu.focus();
});

window.addEventListener("popstate", () => {
  // Back can leave a pending link's entry without changing the canonical fragment.
  if (pendingBranchLink === null) return;
  pendingBranchLink = null;
  notice("");
});
window.addEventListener("hashchange", guard(() => {
  if (app.branch === null) return; // Startup reads the fragment after it has the list.
  const id = Number(location.hash.slice(1));
  if (!app.branches.some(branch => branch.id === id)) {
    // A fork from another client might not be listed yet. Keep the URL on the branch shown and
    // let the next regular refresh resolve the link, rather than fetching a second list.
    history.replaceState(null, "", "#" + app.branch);
    if (Number.isSafeInteger(id) && id > 0) {
      pendingBranchLink = { id, afterRequest: branchListRequest };
      notice("Waiting for the sidebar to find branch #" + id + ". Still on branch #" + app.branch + ".");
    }
    return;
  }
  if (id !== app.branch) return selectBranch(id);
  pendingBranchLink = null;
  renderBranches(true);
}));

guard(async () => {
  await loadModels();
  await refreshBranches();
  const id = Number(location.hash.slice(1));
  const listed = app.branches.some(branch => branch.id === id);
  await selectBranch(listed ? id : rootId);
  if (!listed && Number.isSafeInteger(id) && id > 0) reportUnavailableBranchLink(id);
  setInterval(() => { refreshBranches().catch(() => {}); }, 10000);
})();
`;
