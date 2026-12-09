import { piChildLog, piChildLogs, piRunApiPath, piRunInspectionHeader } from "./shared.ts";
import type { PiDelegateRecord, PiEventPage, PiRecordedEvent, PiRecordedSpan, PiRunArtifact, PiRunInspection, PiRunText } from "../protocol.ts";

type RunRef = { title?: string };
type ResolvedRun = { id?: string; durationMs?: number; pending?: boolean; settled?: boolean };
interface Options {
  resolveRun(ref: RunRef): ResolvedRun;
  keepChatPlace(change: () => void): void;
  getOpener(): HTMLElement | undefined;
  onClose(): void;
}

type Section = "timeline" | "files";
type LogMode = "chronological" | "latest";
type Tool = Extract<PiRecordedEvent, { name: string }>;
const pollMs = 1500;
// Count projected records (even copies) to bound automatic growth in each stream.
const automaticWindowRecords = 600;
// Each API window reads at most 256 KiB of log bytes. A click can scan about 6 MiB or five seconds.
const eventScanWindows = 24;
const eventScanMs = 5000;
const moreEvents = "More recorded events are available.";
const bottomTolerance = 4;
const requestHeaders = { [piRunInspectionHeader]: "1" };
const $ = (id: string) => document.getElementById(id)!;
const shown = (output: PiRunText) => output.text + (output.truncated ? "\n[Excerpt]" : "");

function add<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, text = "", css?: string) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (css) node.className = css;
  parent.append(node);
  return node;
}

function text(node: HTMLElement, value: string) {
  if (node.textContent !== value) node.textContent = value;
}

function hide(node: HTMLElement, value: boolean) {
  if (node.hidden !== value) node.hidden = value;
}

function button(parent: HTMLElement, label: string, click: (control: HTMLButtonElement) => void, css?: string) {
  const control = add(parent, "button", label, css);
  control.type = "button";
  control.addEventListener("click", () => click(control));
  return control;
}

function disclosure(parent: HTMLElement, label: string, css = "run-row") {
  const details = add(parent, "details", "", css);
  const summary = add(details, "summary");
  add(summary, "span", label);
  const content = add(details, "div", "", "run-row-body");
  return { details, summary, content };
}

function path(runId: string, action: string, query: Record<string, string | number | undefined> = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
  return piRunApiPath + runId + "/" + action + (params.size ? "?" + params : "");
}

async function request(url: string, signal: AbortSignal) {
  const response = await fetch(url, { headers: requestHeaders, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw Object.assign(new Error(body.error ?? "HTTP " + response.status), { status: response.status });
  }
  return response;
}

interface ArtifactContext {
  runId: string;
  job?: string;
  signal: AbortSignal;
  keepPlace(change: () => void): void;
}
type RecordPreview = PiRecordedSpan & { version: string; pick?: "args" | "result" | "message" };

/** A preview holds one page, not a Blob of the log. A separate link streams the bytes to disk. */
function artifactPreview(parent: HTMLElement, ctx: ArtifactContext, file: string, record?: RecordPreview) {
  const base = { job: ctx.job, file, version: record?.version, end: record?.end };
  const download = add(parent, "a", record ? "Download recorded event" : "Download file", "run-download");
  download.href = path(ctx.runId, "download", { ...base, offset: record?.start });
  // On a 404/409, leave the chat and its open inspector where they are.
  download.target = "_blank";
  download.rel = "noopener noreferrer";
  const controls = add(parent, "div", "", "run-preview-controls");
  const hint = add(controls, "span", "", "run-muted");
  const pre = add(parent, "pre", "", "run-payload");
  pre.tabIndex = 0;
  pre.hidden = true;
  const start = record?.start ?? 0;
  let offset = start, version = record?.version, end = record?.end, loading = false;
  let displayedAt: number | undefined;
  let decoder = new TextDecoder();
  const next = button(controls, "Load next page", () => void read());
  next.hidden = true;
  const restart = button(controls, "Start of preview", () => void read(true));
  restart.hidden = true;
  async function read(fromStart = false) {
    if (loading || ctx.signal.aborted) return;
    const at = fromStart ? start : offset;
    loading = true;
    next.ariaDisabled = restart.ariaDisabled = "true";
    text(hint, "Loading recorded bytes…");
    try {
      const query = fromStart ? base : { ...base, version, end };
      const response = await request(path(ctx.runId, "preview", { ...query, offset: at }), ctx.signal);
      const bytes = await response.arrayBuffer();
      if (ctx.signal.aborted) return;
      const pageEnd = Number(response.headers.get("x-aipatty-artifact-end"));
      const pageVersion = response.headers.get("x-aipatty-artifact-version") ?? undefined;
      const after = at + bytes.byteLength;
      const more = after < pageEnd;
      const pageDecoder = fromStart ? new TextDecoder() : decoder;
      let output = pageDecoder.decode(bytes, { stream: more });
      if (record && at === start && !more && record.pick) {
        try {
          const event = JSON.parse(output);
          output = Object.hasOwn(event, record.pick) ? JSON.stringify(event[record.pick], null, 2)
            : "No " + (record.pick === "args" ? "arguments" : "result") + " field was recorded.";
        } catch { /* the original bytes remain available even for unrecognized records */ }
      }
      const hintText = at > start || more ? `Recorded bytes ${at - start + 1}–${after - start} of ${pageEnd - start}` : "";
      const content = output || (bytes.byteLength ? "" : "Empty file.");
      ctx.keepPlace(() => {
        const pageChanged = displayedAt !== undefined && (at !== displayedAt || pre.textContent !== content);
        text(hint, hintText);
        text(pre, content);
        pre.hidden = false;
        if (pageChanged) pre.scrollTo(0, 0);
        restart.hidden = !!record && at === start && !more;
        next.hidden = !more;
        if (!more && document.activeElement === next) pre.focus({ preventScroll: true });
      });
      displayedAt = at;
      offset = after;
      end = pageEnd;
      version = pageVersion;
      decoder = pageDecoder;
    } catch (error) {
      if (!ctx.signal.aborted) {
        ctx.keepPlace(() => {
          text(hint, (error as Error).message);
          restart.hidden = false;
        });
      }
    } finally {
      loading = false;
      next.ariaDisabled = restart.ariaDisabled = "false";
    }
  }
  return () => { if (displayedAt === undefined) void read(); };
}

function lazyPreview(...args: Parameters<typeof artifactPreview>) {
  let show: (() => void) | undefined;
  return () => { (show ??= artifactPreview(...args))(); };
}

interface ToolRow {
  node: HTMLDetailsElement;
  status: HTMLElement;
  args: HTMLElement;
  result: HTMLElement;
  links: HTMLElement;
  loads: (() => void)[];
  start?: Tool;
  end?: Tool;
  linked: Map<string, HTMLButtonElement>;
}

const unmatched = {
  pending: ["Pending result", "The run is active and no result has been recorded for this call yet."],
  unknown: ["No result yet", "No result has been seen. The parent is active; this attempt’s status is not recorded."],
  more: ["Result not loaded", "More records are available. Load the next event page to continue."],
  window: ["Result not loaded", "The Latest window stopped before a result was seen. Browse from start to check."],
  paused: ["Result not loaded", "Automatic updates are paused. Load the next event page to check for a result."],
  missing: ["Result not recorded", "No matching complete result was recorded in this log."],
  changed: ["Log unavailable", "This log was replaced or removed. Reopen the inspector to read the current archive."],
} as const;
type Unmatched = keyof typeof unmatched;

class Timeline {
  readonly node: HTMLElement;
  private readonly log: HTMLElement;
  private readonly tools = new Map<string, ToolRow>();
  private readonly pending = new Set<ToolRow>();
  private readonly delegateRows = new Set<ToolRow>();
  private group?: { rows: HTMLElement; count: HTMLElement; size: number };
  private unmatched: Unmatched = "missing";
  private automaticRecords = 0;
  private terminalEof = false;
  get full() { return !this.terminalEof && this.automaticRecords >= automaticWindowRecords; }
  get unavailable() { return this.unmatched === "changed"; }
  get canAdvance() { return this.more || (this.full && this.mode === "chronological" && !this.unavailable); }
  cursor?: string;
  more = false;
  partial = false;
  earlier = false;

  readonly file: string;
  readonly mode: LogMode;
  private readonly ctx: ArtifactContext;
  private readonly drill: (job: string, from: HTMLElement) => void;

  constructor(parent: HTMLElement, file: string, mode: LogMode, ctx: ArtifactContext, drill: (job: string, from: HTMLElement) => void) {
    this.file = file;
    this.mode = mode;
    this.ctx = ctx;
    this.drill = drill;
    this.node = add(parent, "div", "", "run-stream");
    this.log = add(this.node, "div", "", "run-log");
  }

  private tool(status: string): ToolRow {
    if (!this.group) {
      const { summary, content } = disclosure(this.log, "Tool activity", "run-group");
      this.group = { rows: content, count: add(summary, "span", "", "run-count"), size: 0 };
    }
    const { details, summary, content } = disclosure(this.group.rows, status);
    const size = ++this.group.size;
    text(this.group.count, `${size} ${size === 1 ? "call" : "calls"}`);
    const row: ToolRow = {
      node: details, status: add(summary, "span", "", "run-tool-status"),
      args: add(content, "div"), result: add(content, "div"), links: add(content, "div", "", "run-tool-links"),
      loads: [], linked: new Map(),
    };
    add(row.args, "p", this.earlier ? "No matching arguments in this tail. Browse from start for earlier records." : "Arguments not recorded.", "run-muted");
    add(row.result, "p", "", "run-muted");
    details.addEventListener("toggle", () => { if (details.open) row.loads.forEach(load => load()); });
    return row;
  }

  private status(row: ToolRow) {
    const [label, detail] = unmatched[this.unmatched];
    text(row.status, row.end ? row.end.error === true ? "Error" : row.end.error === false ? "Finished" : "Result recorded" : label);
    if (!row.end) text(row.result.firstElementChild as HTMLElement, detail);
  }

  private bind(row: ToolRow, event: Tool, version: string, argument: boolean) {
    const slot = argument ? row.args : row.result;
    slot.replaceChildren();
    add(slot, "h4", argument ? "Arguments" : "Result");
    const load = lazyPreview(slot, this.ctx, this.file, {
      ...event, version, pick: argument ? "args" : event.kind === "tool-result" ? "message" : "result",
    });
    row.loads.push(load);
    if (row.node.open) load();
  }

  apply(page: PiEventPage | undefined, state: Unmatched, jobs: ReadonlyMap<string, PiDelegateRecord>, advance: boolean, settled: boolean) {
    if (page && this.mode === "chronological") this.terminalEof = settled && !page.more;
    if (!page && this.unavailable) state = "changed"; // An overview can't revalidate this cursor.
    if (page || state === "changed") {
      this.more = page?.more ?? false;
      this.partial = page?.partial ?? false;
    }
    if (page?.earlier) this.earlier = true;
    if (page && page.cursor !== this.cursor && (!this.full || (advance && this.mode === "chronological"))) {
      this.cursor = page.cursor;
      for (const event of page.events) {
        // History finishes the current page so the next explicit seek has an exact cursor.
        if (this.mode === "latest" && this.full) break;
        if (this.mode === "latest" || !advance) this.automaticRecords++;
        if (event.kind === "text" || event.kind === "diagnostic") {
          this.group = undefined;
          if (event.kind === "text") add(this.log, "p", shown(event.output), "run-prose");
          if (event.kind === "diagnostic" || event.output.truncated) {
            const { details, content } = disclosure(this.log, event.kind === "diagnostic" ? event.label : "Full recorded message");
            const load = lazyPreview(content, this.ctx, this.file, { ...event, version: page.version, pick: event.kind === "text" ? "message" : undefined });
            details.addEventListener("toggle", () => { if (details.open) load(); });
          }
          continue;
        }
        const key = event.id === undefined ? undefined : JSON.stringify([event.id, event.name]);
        let row = key === undefined ? undefined : this.tools.get(key);
        if (event.kind === "start") {
          if (row?.start && !row.end) continue;
          row = this.tool(event.name);
          row.start = event;
          if (key !== undefined) this.tools.set(key, row);
          this.pending.add(row);
          this.bind(row, event, page.version, true);
        } else if (row?.end && event.kind === "tool-result") {
          // Keep the execution end's preview and fill only metadata it couldn't project.
          row.end = { ...row.end, error: row.end.error ?? event.error, jobs: row.end.jobs ?? event.jobs };
          if (row.end.jobs) this.delegateRows.add(row);
        } else {
          if (!row || row.end) row = this.tool(event.name);
          row.end = event;
          if (key !== undefined) this.tools.set(key, row);
          this.pending.delete(row);
          this.bind(row, event, page.version, false);
          if (event.jobs) this.delegateRows.add(row);
        }
        this.status(row);
      }
    }
    if (this.full) {
      // A full Latest window can't resume its cursor: its last page may have straddled the limit.
      if (this.mode === "latest") this.more = this.partial = false;
      if (state !== "changed") state = this.mode === "latest" ? "window" : "paused";
    }
    if (state !== this.unmatched) {
      this.unmatched = state;
      for (const row of this.pending) this.status(row);
    }
    for (const row of this.delegateRows) {
      for (const job of row.end?.jobs ?? []) {
        const item = jobs.get(job);
        if (!item || job === this.ctx.job) continue;
        const label = "Open delegate log · " + (item.name ?? job);
        const existing = row.linked.get(job);
        if (existing) text(existing, label);
        else {
          const control = button(row.links, label, from => this.drill(job, from), "run-link");
          control.title = job;
          row.linked.set(job, control);
        }
      }
    }
  }
}

interface Scope {
  job?: string;
  section: Section;
  scroll: Record<Section, number>;
  root: HTMLElement;
  timeline: HTMLElement;
  files: HTMLElement;
  outcome: HTMLElement;
  outcomeKey?: string;
  delegateSummary?: { name: HTMLElement; status: HTMLElement; task: HTMLElement; summary: HTMLElement };
  jobList: HTMLElement;
  jobRows: Map<string, { button: HTMLButtonElement; meta: HTMLElement }>;
  artifacts: Map<string, { node: HTMLDetailsElement; status: HTMLElement; initialized: boolean }>;
  logSelect: HTMLSelectElement;
  streams: Map<string, Timeline>;
  stream?: Timeline;
  mode: LogMode;
  logNamesKey?: string;
  followNewest: boolean;
  followPaused?: boolean;
  timelinePlace?: { record: HTMLElement; offset: number };
  refreshTimeline?: boolean;
  newestChild?: string;
  logBody: HTMLElement;
  logMessage: HTMLElement;
  browseStart: HTMLButtonElement;
  loadMore: HTMLButtonElement;
  scanMessage?: string;
  topOnDraw?: boolean;
  loaded: boolean;
}

interface Open {
  ref: RunRef;
  run?: ResolvedRun;
  lifetime: AbortController;
  request?: AbortController;
  scanning?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  scope: Scope;
  scopes: Map<string, Scope>;
  jobs: Map<string, PiDelegateRecord>;
  back: { scope: Scope; from: HTMLElement }[];
  active: boolean;
  bottom: number;
  width?: number;
  height?: number;
}

function outcome(block: HTMLElement, result: NonNullable<PiRunInspection["result"]>) {
  add(block, "h3", "Result");
  if (result.summary) add(block, "p", shown(result.summary));
  const links = add(block, "div", "", "run-link-list");
  for (const [label, link] of [["Confirmed PR", result.pr], ["Confirmed issue", result.issue]] as const) {
    if (!link) continue;
    const a = add(links, "a", label + " #" + link.url.split("/").at(-1));
    a.href = link.url;
    a.target = "_blank";
    a.rel = "noreferrer";
  }
  if (result.pr?.headSha) add(block, "p", "PR head: " + result.pr.headSha, "run-muted");
  if (result.review && result.review.status !== "none") {
    const review = result.review;
    add(block, "p", "Review: " + review.status + (review.verdict ? " · verdict: " + review.verdict : "")
      + "\nReviewed SHA: " + (review.sha ?? "unknown")
      + "\nFindings: " + (review.important ?? "unknown") + " important, " + (review.lesser ?? "unknown") + " lesser", "run-muted");
  }
  for (const [label, items] of [["Problems", result.problems], ["Remaining", result.remaining]] as const) {
    if (!items.length) continue;
    add(block, "h4", label);
    const list = add(block, "ul");
    for (const item of items) add(list, "li", shown(item));
  }
  if (result.listsTruncated) add(block, "p", "More in the recorded result.json.", "run-muted");
}

const fileLabels: Record<string, string> = {
  "events.jsonl": "Raw events", "prompt.md": "Task prompt", "instructions.md": "Instructions",
  "result.json": "Result & usage", "stderr.log": "Pi stderr", "job.json": "Job metadata & usage", "pr-body.md": "Recorded PR body",
};
const fileLabel = (name: string, job?: string) => name === "prompt.md" && job ? "Profile instructions"
  : fileLabels[name] ?? (piChildLog.test(name) ? "Child log" : "Diagnostic log");

export function createRunInspector(options: Options) {
  const pane = $("pi-run"), view = $("pi-run-view"), jump = $("pi-run-jump"), data = $("pi-run-data");
  const filesTab = $("pi-run-files");
  const narrow = matchMedia("(max-width: 900px)");
  let current: Open | undefined, filesFromReading: Scope | undefined;
  const bottom = () => view.scrollHeight - view.clientHeight;
  const atBottom = () => view.scrollTop + bottomTolerance >= bottom();
  const reading = () => {
    const selection = window.getSelection();
    const focused = document.activeElement;
    const visibleSelection = (node: Node | null) => {
      const el = node instanceof Element ? node : node?.parentElement;
      return !!el && view.contains(el) && el.getClientRects().length > 0;
    };
    return (!!filesFromReading && filesFromReading === current?.scope)
      || view.contains(focused) && focused !== view && focused !== current?.scope.logSelect
      || (!!selection && !selection.isCollapsed && (visibleSelection(selection.anchorNode) || visibleSelection(selection.focusNode)));
  };
  const canFollow = (scope: Scope) => scope.section === "timeline" && !scope.followPaused && !scope.stream?.full && atBottom() && !reading();
  const syncPane = () => {
    for (const el of document.querySelectorAll<HTMLElement>("header, #branches, main")) el.inert = !!current && narrow.matches;
  };
  function syncJump(resize = false) {
    if (!current) return;
    const { clientWidth: width, clientHeight: height } = pane;
    const resized = current.width !== width || current.height !== height;
    const scope = current.scope;
    if (resize && resized && scope.section === "timeline" && !scope.followPaused && !scope.stream?.full && !reading()
      && view.scrollTop + bottomTolerance >= current.bottom) view.scrollTop = view.scrollHeight;
    current.width = width;
    current.height = height;
    current.bottom = bottom();
    const hidden = scope.section !== "timeline" || (atBottom() && !scope.stream?.more && !scope.stream?.full && !nextChild(scope));
    if (hidden && document.activeElement === jump) view.focus({ preventScroll: true });
    hide(jump, hidden);
  }

  function keepPlace(change: () => void, place: "follow" | "preserve" | "top" = "follow") {
    const follow = place === "follow" && current && canFollow(current.scope);
    // Let scroll anchoring keep a reader's position through insertions above the viewport. Don't replace old rows.
    change();
    if (place === "top") view.scrollTop = 0;
    else if (follow) view.scrollTop = view.scrollHeight;
    syncJump();
  }

  function status(label: string, elapsed = "", detail = "") {
    const message = $("pi-run-message");
    text(message, label);
    if (message.title !== detail) message.title = detail;
    text($("pi-run-elapsed"), elapsed);
  }

  function makeScope(job?: string): Scope {
    const root = add(data, "div", "", "run-current");
    const timeline = add(root, "section", "", "run-timeline");
    const files = add(root, "section", "", "run-artifacts");
    files.hidden = true;
    add(files, "h3", "Files & raw");
    add(files, "p", "Recorded bytes only. Workspace spills, unrecorded output, and older missing files cannot be recovered here.", "run-muted");
    const outcome = add(timeline, "div", "", "run-outcome");
    let delegateSummary: Scope["delegateSummary"];
    if (job) {
      const name = add(outcome, "h3", "Delegate job");
      add(outcome, "p", job, "run-muted");
      delegateSummary = { name, status: add(outcome, "p", "No job status recorded", "run-muted"), task: add(outcome, "p"), summary: add(outcome, "p") };
    }
    const jobList = add(timeline, "section", "", "run-delegates");
    jobList.hidden = true;
    add(jobList, "h3", "Delegates");
    const bar = add(timeline, "div", "", "run-log-heading");
    add(bar, "h3", "Timeline");
    const logSelect = add(bar, "select");
    logSelect.setAttribute("aria-label", "Child log");
    logSelect.hidden = true;
    const browseStart = button(timeline, "Browse from start", () => { if (current) browseFromStart(current); }, "run-browse");
    browseStart.title = "Read recorded events from the start of this log";
    browseStart.hidden = true;
    const logBody = add(timeline, "div");
    const logMessage = add(timeline, "p", "", "run-muted");
    logMessage.setAttribute("role", "status");
    const loadMore = button(timeline, "Load next event page", () => {
      const o = current;
      if (!o || o.scope !== scope || scope.section !== "timeline" || !scope.stream?.canAdvance) return;
      if (o.scanning) o.request?.abort();
      else { stopRequest(o); void poll(o, true); }
    });
    loadMore.hidden = true;
    const scope: Scope = {
      job, root, section: "timeline", scroll: { timeline: 0, files: 0 }, timeline, files, outcome, delegateSummary, jobList, jobRows: new Map(),
      artifacts: new Map(), streams: new Map(), mode: "chronological", logSelect, logMessage, logBody, browseStart, loadMore, followNewest: true, loaded: false,
    };
    logSelect.addEventListener("change", () => {
      const o = current;
      if (!o || o.scope !== scope) return;
      scope.followPaused = false;
      scope.followNewest = !logSelect.value;
      scope.mode = scope.followNewest ? "latest" : "chronological";
      const latest = logSelect.options[logSelect.options.length - 1]?.value;
      const file = logSelect.value || latest;
      if (file) {
        stopRequest(o);
        selectLog(o, scope, file);
        scope.topOnDraw = scope.mode === "chronological" && !scope.stream?.cursor;
        view.scrollTop = scope.followNewest ? view.scrollHeight : 0;
        void poll(o);
      }
    });
    return scope;
  }

  function ctx(o: Open, scope: Scope): ArtifactContext {
    return {
      runId: o.run!.id!, job: scope.job, signal: o.lifetime.signal,
      keepPlace: change => { if (current === o && o.scope === scope) keepPlace(change); else change(); },
    };
  }

  const streamKey = (file: string, mode: LogMode) => mode + ":" + file;

  function selectLog(o: Open, scope: Scope, file: string) {
    const key = streamKey(file, scope.mode);
    let stream = scope.streams.get(key);
    if (stream && scope.stream === stream) return;
    if (scope.stream) scope.stream.node.hidden = true;
    if (!stream) {
      stream = new Timeline(scope.logBody, file, scope.mode, ctx(o, scope), drill);
      scope.streams.set(key, stream);
    }
    stream.node.hidden = false;
    scope.stream = stream;
    scope.scanMessage = undefined;
  }

  function nextChild(scope: Scope) {
    return scope.followNewest && scope.newestChild !== scope.stream?.file ? scope.newestChild : undefined;
  }

  function selectNewest(o: Open) {
    const file = nextChild(o.scope);
    if (!file) return false;
    selectLog(o, o.scope, file);
    text(o.scope.logMessage, "Loading newest child log…");
    view.scrollTop = view.scrollHeight;
    syncJump();
    return true;
  }

  function browseFromStart(o: Open) {
    stopRequest(o);
    const scope = o.scope, file = scope.stream?.file;
    scope.followPaused = false;
    scope.mode = "chronological";
    if (file) {
      if (scope.job) {
        scope.followNewest = false;
        scope.logSelect.value = file;
      }
      selectLog(o, scope, file);
    }
    scope.topOnDraw = !scope.stream?.cursor;
    view.focus({ preventScroll: true });
    view.scrollTop = 0;
    void poll(o);
  }

  function drawFiles(o: Open, scope: Scope, files: PiRunArtifact[]) {
    for (const file of files) {
      let row = scope.artifacts.get(file.name);
      if (!row) {
        const { details, summary, content } = disclosure(scope.files, fileLabel(file.name, scope.job));
        add(summary, "span", file.name, "run-filename");
        row = { node: details, status: add(content, "p", "", "run-muted"), initialized: false };
        const item = row;
        details.addEventListener("toggle", () => {
          if (!details.open || item.initialized || details.dataset.present !== "true") return;
          item.initialized = true;
          artifactPreview(content, ctx(o, scope), file.name)();
        });
        scope.artifacts.set(file.name, row);
      }
      const present = String(file.present);
      if (row.node.dataset.present !== present) {
        row.node.dataset.present = present;
        text(row.status, file.present ? "" : "Not recorded or removed.");
        if (row.node.open && file.present && !row.initialized) row.node.dispatchEvent(new Event("toggle"));
      }
    }
    for (const [name, row] of scope.artifacts) {
      if (row.node.dataset.present === "false" || files.some(file => file.name === name)) continue;
      row.node.dataset.present = "false";
      text(row.status, "Recorded file no longer available.");
    }
  }

  function drawJobs(o: Open, scope: Scope, jobs: PiDelegateRecord[]) {
    // Keep the buttons from earlier polls, including a button that led to the currently selected delegate.
    for (const job of jobs) o.jobs.set(job.id, job);
    if (scope.job) return;
    hide(scope.jobList, !o.jobs.size);
    for (const job of o.jobs.values()) {
      let row = scope.jobRows.get(job.id);
      if (!row) {
        const item = add(scope.jobList, "div", "", "run-delegate");
        row = { button: button(item, "", from => drill(job.id, from), "run-link"), meta: add(item, "div", "", "run-muted") };
        scope.jobRows.set(job.id, row);
      }
      text(row.button, "Open delegate log · " + (job.name ?? job.id));
      const label = job.invalidManifest ? "job metadata unreadable" : job.execution ? "last recorded: " + job.execution : "no job status recorded";
      text(row.meta, [job.name ? job.id : undefined, job.profile, label,
        job.parentId ? "parent job: " + job.parentId : undefined].filter(Boolean).join(" · "));
    }
  }

  function drawResult(scope: Scope, snapshot: PiRunInspection) {
    const { result, delegate } = snapshot;
    if (delegate && scope.delegateSummary) {
      const fields = scope.delegateSummary;
      text(fields.name, delegate.name ?? "Delegate job");
      const label = delegate.invalidManifest ? "Job metadata unreadable" : delegate.execution ? "Last recorded: " + delegate.execution : "No job status recorded";
      text(fields.status, [delegate.profile, label].filter(Boolean).join(" · "));
      text(fields.task, delegate.task ? shown(delegate.task) : "");
      text(fields.summary, delegate.summary ? shown(delegate.summary) : "");
      text($("pi-run-context"), delegate.name ?? "Delegate job");
    } else if (!scope.job && result) {
      const key = JSON.stringify(result);
      if (key !== scope.outcomeKey) {
        // Settle the outcome in its own block, never the activity or any opened payload.
        scope.outcomeKey = key;
        scope.outcome.replaceChildren();
        outcome(scope.outcome, result);
      }
    }
  }

  function draw(o: Open, scope: Scope, snapshot: PiRunInspection, overview: boolean, advance: boolean, scanMessage?: string) {
    const { page } = snapshot;
    drawJobs(o, scope, snapshot.delegates ?? []);
    drawResult(scope, snapshot);
    drawFiles(o, scope, snapshot.files);
    if (page) selectLog(o, scope, page.file);
    const logs = piChildLogs(snapshot.files);
    const latest = logs.at(-1);
    scope.newestChild = latest;
    const logKey = JSON.stringify(logs);
    if (scope.job && logKey !== scope.logNamesKey) {
      scope.logNamesKey = logKey;
      scope.logSelect.replaceChildren(new Option("Follow newest child log", ""), ...logs.map(name => new Option(name, name)));
      scope.logSelect.value = scope.followNewest ? "" : scope.stream?.file ?? "";
      scope.logSelect.hidden = logs.length === 0;
    }
    const currentFile = scope.stream?.file;
    const currentChildIsFinished = scope.job && snapshot.delegate?.finishedAt !== undefined && currentFile
      && snapshot.delegate.finishedAt >= Number(currentFile.slice(6, -4));
    const stream = scope.stream;
    const state = snapshot.changed ? "changed" : (overview ? stream?.more : page?.more) ? "more" : !o.active ? "missing"
      : !scope.job ? "pending" : currentFile === latest && !currentChildIsFinished ? "unknown" : "missing";
    stream?.apply(page, state, o.jobs, advance, !o.active);
    if (!stream?.canAdvance && document.activeElement === scope.loadMore) view.focus({ preventScroll: true });
    hide(scope.loadMore, !stream?.canAdvance);
    hide(scope.browseStart, !stream?.earlier && !(stream?.full && stream.mode === "latest"));
    if (!overview) scope.scanMessage = scanMessage;
    text(scope.logMessage, snapshot.changed || stream?.unavailable ? "This log was replaced or removed. Reopen the inspector to read the current archive."
      : stream?.full ? stream.mode === "latest" ? "Latest window is full. Jump to latest for a fresh tail, or use Browse from start or Files & raw."
        : scope.scanMessage ?? "Automatic updates paused at the window limit. Load the next event page to check for more."
      : !page && !overview ? scope.job ? "No child log recorded or available yet." : "No activity log available."
      : stream?.more ? scope.scanMessage ?? moreEvents
      : stream?.partial ? "The last record is incomplete. Files & raw includes its recorded bytes."
      : scope.job && latest && latest !== currentFile ? `Viewing ${currentFile}. Choose ${latest} for the newest log.` : "");
    scope.loaded = true;
  }

  function setScanning(o: Open, scanning: boolean) {
    o.scanning = scanning;
    text(o.scope.loadMore, scanning ? "Cancel scan" : "Load next event page");
  }

  function stopRequest(o: Open) {
    clearTimeout(o.timer);
    o.request?.abort();
    o.request = undefined;
    if (o.scanning) {
      setScanning(o, false);
      text(o.scope.logMessage, o.scope.scanMessage ?? moreEvents);
    }
  }

  async function poll(o: Open, advance = false, jumpFile?: string) {
    if (o.request || !o.run?.id) return;
    clearTimeout(o.timer);
    const scope = o.scope;
    const controller = new AbortController();
    o.request = controller;
    const valid = () => current === o && o.request === controller;
    let switched = false, catchUp = false;
    try {
      const overview = !jumpFile && !advance && (scope.section === "files" || scope.stream?.full || scope.stream?.more === true
        && (scope.mode === "chronological" || !canFollow(scope)));
      const previous = scope.stream, previousCursor = previous?.cursor;
      if (scope.section === "files") scope.refreshTimeline = true;
      else if (!overview) scope.refreshTimeline = false;
      let cursor = overview || jumpFile ? undefined : previousCursor || undefined;
      const log = scope.job ? jumpFile ?? previous?.file : undefined;
      const signal = advance ? AbortSignal.any([controller.signal, AbortSignal.timeout(eventScanMs)]) : controller.signal;
      if (advance) {
        setScanning(o, true);
        text(scope.logMessage, `Scanning for recorded events (up to ${eventScanWindows} windows or ${eventScanMs / 1000} seconds)…`);
      }
      let snapshot: PiRunInspection | undefined, scanMessage: string | undefined;
      const seen = new Set([cursor]);
      for (let windows = 1; ; windows++) {
        const url = path(o.run.id, "inspect", { job: scope.job, log, cursor,
          overview: overview ? 1 : undefined, tail: !overview && !cursor && (jumpFile || scope.mode === "latest") ? 1 : undefined });
        let next: PiRunInspection;
        try {
          next = await (await request(url, signal)).json() as PiRunInspection;
          signal.throwIfAborted();
        } catch (error) {
          if (!advance) throw error;
          scanMessage = controller.signal.aborted ? "Scan canceled. Load the next event page to continue."
            : signal.aborted ? "Scan time limit reached. Load the next event page to continue."
            : `Could not load more recorded events: ${(error as Error).message}`;
          break;
        }
        if (!valid()) return;
        const page = next.page;
        if (advance && page?.more && (!page.cursor || seen.has(page.cursor))) {
          scanMessage = "The log cursor did not advance. Retry or reopen the inspector.";
          break;
        }
        snapshot = next;
        if (!advance || !page?.more || page.events.length) break;
        if (windows === eventScanWindows) {
          scanMessage = "No recorded events in this scan. Load the next event page to continue.";
          break;
        }
        // Save the last empty page, but draw only once. An explicit seek does not require live follow.
        seen.add(page.cursor);
        cursor = page.cursor;
      }
      if (!valid()) return;
      if (!snapshot) {
        scope.scanMessage = scanMessage;
        text(scope.logMessage, scanMessage ?? moreEvents);
        return;
      }
      if (jumpFile && scope.section !== "timeline") return;
      if (jumpFile && !snapshot.page) throw new Error("No activity log available.");
      o.active = snapshot.status === "running";
      const ms = snapshot.durationMs ?? o.run.durationMs;
      status(snapshot.runId + " · " + snapshot.status.replaceAll("_", " "),
        ms === undefined ? "" : " · " + Math.floor(ms / 60_000) + "m " + Math.floor(ms / 1000) % 60 + "s");
      const follow = !advance && (!!jumpFile || canFollow(scope));
      const place = advance ? "preserve" : scope.topOnDraw && scope.section === "timeline" && view.scrollTop === 0 ? "top" : "follow";
      keepPlace(() => {
        if (jumpFile) {
          // A failed Jump leaves the old window (including open payloads) in place and retryable.
          const key = streamKey(jumpFile, "latest");
          scope.streams.get(key)?.node.remove();
          scope.streams.delete(key);
          scope.mode = "latest";
          scope.followPaused = false;
          view.focus({ preventScroll: true });
        }
        draw(o, scope, snapshot, overview, advance, scanMessage);
        if (jumpFile) view.scrollTop = view.scrollHeight;
      }, jumpFile ? "preserve" : place);
      scope.topOnDraw = false;
      switched = follow && !jumpFile && !scope.stream?.full && selectNewest(o);
      // A cached tail can have a backlog, even after settlement. Advance only while making progress.
      catchUp = follow && scope.mode === "latest" && scope.stream?.more === true && snapshot.page?.more === true
        && (scope.stream !== previous || snapshot.page.cursor !== previousCursor);
    } catch (error) {
      if (!valid()) return;
      const failure = error as Error & { status?: number };
      if (jumpFile) {
        if (scope.section === "timeline") text(scope.logMessage, `Could not load latest activity. Use Jump to latest to retry. ${failure.message}`);
        return;
      }
      const unavailable = failure.status === 404 || failure.status === 400;
      o.active = o.active && !unavailable;
      const detail = (scope.loaded ? "Could not refresh run " : "Could not open run ") + o.run.id + ": " + failure.message;
      if (!scope.loaded || unavailable) text(scope.logMessage, detail);
      status(o.active ? "Could not get new output. Retrying…"
        : scope.loaded ? "Run unavailable. Updates stopped." : "Could not open Pi run.", "", detail);
    } finally {
      if (valid()) {
        o.request = undefined;
        if (advance) setScanning(o, false);
        if (switched || o.active || catchUp) o.timer = setTimeout(() => {
          if (switched || o.active || canFollow(scope)) void poll(o);
        }, switched ? 0 : catchUp ? 100 : pollMs);
      }
    }
  }

  function visibleRecord(scope: Scope): Scope["timelinePlace"] {
    const stream = scope.stream;
    if (!stream) return;
    const { top, bottom } = view.getBoundingClientRect();
    for (const record of stream.node.querySelectorAll<HTMLElement>(".run-prose, summary, h4, .run-payload")) {
      const rect = record.getBoundingClientRect();
      if (rect.height && rect.bottom > top && rect.top < bottom && record.checkVisibility()) {
        return { record, offset: rect.top - top };
      }
    }
  }

  function section(scope: Scope, restoreBottom = false) {
    scope.timeline.hidden = scope.section !== "timeline";
    scope.files.hidden = scope.section !== "files";
    $("pi-run-timeline").setAttribute("aria-pressed", String(scope.section === "timeline"));
    $("pi-run-files").setAttribute("aria-pressed", String(scope.section === "files"));
    view.scrollTop = restoreBottom ? view.scrollHeight : scope.scroll[scope.section];
    if (scope.section === "timeline") {
      const place = scope.timelinePlace;
      scope.timelinePlace = undefined;
      if (!restoreBottom && place?.record.checkVisibility()) {
        // Metadata can grow above the log while Files is open. Restore the record, not just its old scrollTop.
        view.scrollTop += place.record.getBoundingClientRect().top - view.getBoundingClientRect().top - place.offset;
      }
      if (!atBottom()) scope.followPaused = false;
    }
    syncJump();
  }

  function show(o: Open, scope: Scope) {
    stopRequest(o);
    o.scope.scroll[o.scope.section] = view.scrollTop;
    o.scope.root.hidden = true;
    scope.root.hidden = false;
    o.scope = scope;
    $("pi-run-scope").hidden = !scope.job;
    $("pi-run-task").hidden = !!scope.job || !o.ref.title;
    const previous = o.back.at(-1)?.scope;
    text($("pi-run-back"), !previous?.job ? "← Parent run" : "← Back to delegate");
    text($("pi-run-context"), scope.job ? o.jobs.get(scope.job)?.name ?? "Delegate job" : "");
    section(scope);
    if (!scope.loaded) text(scope.logMessage, "Loading recorded activity…");
    void poll(o);
  }

  function drill(job: string, from: HTMLElement) {
    const o = current;
    if (!o || !o.jobs.has(job)) return;
    let scope = o.scopes.get(job);
    if (!scope) {
      scope = makeScope(job);
      if (o.active) scope.mode = "latest";
      o.scopes.set(job, scope);
    }
    o.back.push({ scope: o.scope, from });
    show(o, scope);
    $("pi-run-back").focus({ preventScroll: true });
  }

  function resolve() {
    const o = current;
    if (!o || o.run) return;
    const run = options.resolveRun(o.ref);
    if (!run.id) {
      if (run.settled) o.run = run;
      status(run.settled ? "This request did not start a Pi run. See the tool result in chat."
        : run.pending ? "Waiting for this call to start a Pi run…" : "No Pi run record is available for this call.");
      return;
    }
    o.run = run; // Stay on this exact run after the live card settles or is replaced.
    o.active = !!run.pending;
    if (o.active) o.scope.mode = "latest";
    $("pi-run-sections").hidden = false;
    status("Loading Pi run…");
    text(o.scope.logMessage, "Loading recorded activity…");
    void poll(o);
  }

  function stop() {
    if (!current) return;
    stopRequest(current);
    current.lifetime.abort();
    current = undefined;
    filesFromReading = undefined;
  }

  narrow.addEventListener("change", syncPane);
  // Clicking or tabbing to Files moves focus before activation. Carry a payload's reading pause to that tab.
  view.addEventListener("focusout", event => {
    const scope = current?.scope;
    if (scope?.section === "timeline" && event.relatedTarget === filesTab && event.target !== view && event.target !== scope.logSelect) {
      filesFromReading = scope;
    }
  });
  filesTab.addEventListener("blur", () => { filesFromReading = undefined; });
  view.addEventListener("scroll", () => {
    const scope = current?.scope;
    if (scope?.section === "timeline" && !atBottom()) scope.followPaused = false;
    syncJump(true);
  });
  new ResizeObserver(() => syncJump(true)).observe(pane);
  jump.addEventListener("click", () => {
    const o = current;
    if (!o) return;
    const stream = o.scope.stream;
    const file = nextChild(o.scope) ?? (stream?.more || stream?.full ? stream.file : undefined);
    if (file) {
      stopRequest(o);
      void poll(o, false, file);
    } else {
      o.scope.followPaused = false;
      view.scrollTop = view.scrollHeight;
      syncJump();
    }
  });
  $("pi-run-close").addEventListener("click", options.onClose);
  document.addEventListener("keydown", event => { if (event.key === "Escape" && current) options.onClose(); });
  $("pi-run-back").addEventListener("click", () => {
    const o = current;
    const back = o?.back.pop();
    if (o && back) {
      show(o, back.scope);
      back.from.focus({ preventScroll: true });
    }
  });
  for (const name of ["timeline", "files"] as const) $("pi-run-" + name).addEventListener("click", () => {
    const o = current;
    if (!o || o.scope.section === name) return;
    const scope = o.scope;
    scope.scroll[scope.section] = view.scrollTop;
    if (name === "files") {
      // A restored position can clamp to the new bottom. Don't mistake that for opting in.
      scope.followPaused = !canFollow(scope);
      scope.timelinePlace = scope.followPaused || !scope.followNewest ? visibleRecord(scope) : undefined;
      filesFromReading = undefined;
    }
    const interrupted = name === "files" && o.scanning;
    if (interrupted) stopRequest(o);
    scope.section = name;
    section(scope, name === "timeline" && !scope.followPaused && scope.followNewest);
    if (interrupted && o.active) void poll(o);
    if (name === "timeline") {
      const more = scope.stream?.more;
      const resume = canFollow(scope) && (selectNewest(o) || scope.mode === "latest" && more);
      if (resume || scope.refreshTimeline && (scope.mode === "latest" || !more)) {
        stopRequest(o);
        void poll(o);
      }
    }
  });

  return {
    open(ref: RunRef) {
      stop();
      data.replaceChildren();
      if (pane.hidden) options.keepChatPlace(() => { pane.hidden = false; });
      const scope = makeScope();
      current = { ref, scope, back: [], scopes: new Map(), jobs: new Map(), lifetime: new AbortController(), active: false, bottom: 0 };
      text($("pi-run-task"), ref.title ?? "");
      $("pi-run-task").hidden = !ref.title;
      $("pi-run-scope").hidden = true;
      $("pi-run-sections").hidden = true;
      jump.hidden = true;
      section(scope);
      syncPane();
      $("pi-run-close").focus({ preventScroll: true });
      resolve();
    },
    close() {
      if (!current) return;
      stop();
      options.keepChatPlace(() => { pane.hidden = true; });
      data.replaceChildren();
      syncPane();
      const opener = options.getOpener();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    },
    resolve,
    isOpen: () => !!current,
  };
}
