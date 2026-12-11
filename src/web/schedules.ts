import { scheduleWeekdays, type Schedule, type ScheduleEditTime, type ScheduleSummary } from "./shared.ts";

type Patch = { revision: string; content?: string; time?: ScheduleEditTime };
type Api = <T>(path: string, options?: { method?: "DELETE" | "PATCH"; body?: Patch; signal?: AbortSignal }) => Promise<T>;
const schedulesPath = (id: number) => `/api/conversations/${id}/schedules`;
const localDateTime = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
function timeout(controller?: AbortController) {
  const limit = AbortSignal.timeout(8_000);
  return { signal: controller ? AbortSignal.any([limit, controller.signal]) : limit };
}
type Branch = { id: number; title: string };
type View = { branch: Branch; jobs: Schedule[]; reading?: { controller: AbortController; polling: boolean };
  busy?: boolean; rendered?: string; result?: string };
type Editable = Schedule & { edit: NonNullable<Schedule["edit"]> };
type Editor = { job: Editable; opened: View; originalPrompt: string; originalTime: string; saving?: boolean };

function time(at: number, zone?: string, displayTime?: string): HTMLTimeElement {
  const node = document.createElement("time");
  node.dateTime = new Date(at).toISOString();
  node.title = node.dateTime;
  const subMinute = at % 60_000 !== 0;
  const fractional = at % 1_000 !== 0;
  try {
    node.textContent = displayTime ?? new Intl.DateTimeFormat(undefined, {
      year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset", timeZone: zone,
      second: subMinute ? "2-digit" : undefined, fractionalSecondDigits: fractional ? 3 : undefined,
    }).format(at);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // An older browser may not know the server's zone. Show the same instant, explicitly in UTC.
    node.textContent = `${node.dateTime.slice(0, fractional ? 23 : subMinute ? 19 : 16).replace("T", " ")} UTC`;
  }
  return node;
}

function due(job: Schedule) {
  return time(job.dueAt, job.recurrence?.zone ?? job.edit?.zone, job.recurrence ? undefined : job.displayTime);
}

function label({ status, late, unanswered }: {
  status: Schedule["status"] | NonNullable<Schedule["last"]>["status"];
  late?: boolean;
  unanswered?: boolean;
}): string {
  switch (status) {
    case "pending": return late ? "Overdue · pending" : "Pending";
    case "queued": return "Queued · waiting for the next turn";
    case "submitted": return unanswered ? "Submitted · no reply" : "Submitted to chat";
    case "not_posted": return "Not posted · withdrawn from queue";
    case "cancelled": return "Cancelled";
    case "failed": return "Failed · not posted";
    case "skipped_late": return "Skipped · too late";
    case "skipped_unavailable": return "Skipped · host unavailable";
    case "skipped_queued": return "Skipped · previous occurrence still queued";
  }
}

export function scheduleControls({ api, current, followBranch }: {
  api: Api;
  current: () => Branch | undefined;
  followBranch: () => void;
}) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const overflow = $("branch-overflow");
  const more = $<HTMLButtonElement>("branch-more");
  const actions = $("branch-more-actions");
  const open = $("schedules");
  const dialog = $<HTMLDialogElement>("schedules-dialog");
  const close = $("schedules-close");
  const list = $("schedule-jobs");
  const status = $("schedules-status");
  const editor = $<HTMLDialogElement>("schedule-editor");
  const form = $<HTMLFormElement>("schedule-edit-form");
  const fields = $<HTMLFieldSetElement>("schedule-edit-fields");
  const prompt = $<HTMLTextAreaElement>("schedule-edit-prompt");
  const local = $<HTMLInputElement>("schedule-edit-local");
  const zone = $<HTMLInputElement>("schedule-edit-zone");
  const offset = $<HTMLInputElement>("schedule-edit-offset");
  const pattern = $<HTMLSelectElement>("schedule-edit-pattern");
  const weekday = $<HTMLSelectElement>("schedule-edit-weekday");
  const clock = $<HTMLInputElement>("schedule-edit-clock");
  const start = $<HTMLInputElement>("schedule-edit-start");
  const feedback = $("schedule-edit-status");
  const save = $("schedule-edit-save");
  const discard = $("schedule-edit-discard");
  for (const day of scheduleWeekdays) weekday.add(new Option(day, day));

  let view: View | undefined;
  let editing: Editor | undefined;
  const showing = (candidate: View) => view === candidate && dialog.open;

  const branchesTab = $<HTMLButtonElement>("branches-tab");
  const schedulesTab = $<HTMLButtonElement>("schedules-tab");
  const overview = $("schedule-overview");
  const overviewStatus = $("schedule-overview-status");
  const overviewList = $("schedule-branches");
  const visible = () => document.visibilityState === "visible";
  const overviewVisible = () => visible() && !dialog.open && overview.getClientRects().length > 0;
  let readingOverview: AbortController | undefined;
  const overviewRows = new Map<number, {
    row: HTMLLIElement; link: HTMLAnchorElement; details: HTMLSpanElement; manage: HTMLButtonElement; branch: Branch;
  }>();

  function chooseTab(tab: HTMLButtonElement) {
    const schedules = tab === schedulesTab;
    for (const button of [branchesTab, schedulesTab]) {
      button.setAttribute("aria-selected", String(button === tab));
      button.tabIndex = button === tab ? 0 : -1;
    }
    $("branch-forest").hidden = schedules;
    overview.hidden = !schedules;
    tab.focus();
    sidebarVisibility();
  }

  for (const tab of [branchesTab, schedulesTab]) tab.addEventListener("click", () => chooseTab(tab));
  $("sidebar-tabs").addEventListener("keydown", event => {
    const next = event.key === "Home" ? branchesTab : event.key === "End" ? schedulesTab
      : ["ArrowLeft", "ArrowRight"].includes(event.key) ? (event.target === branchesTab ? schedulesTab : branchesTab) : null;
    if (next) { event.preventDefault(); chooseTab(next); }
  });

  function drawOverview(branches: ScheduleSummary[]) {
    const ids = new Set(branches.map(branch => branch.id));
    for (const [id, { row }] of overviewRows) {
      if (ids.has(id)) continue;
      if (row.contains(document.activeElement)) schedulesTab.focus({ preventScroll: true });
      row.remove();
      overviewRows.delete(id);
    }
    // Place the suffix and then the prefix around a focused row without moving that row.
    let next: HTMLLIElement | null = null;
    for (const branch of [...branches].reverse()) {
      let item = overviewRows.get(branch.id);
      if (!item) {
        const row = document.createElement("li");
        const link = document.createElement("a");
        link.href = `#${branch.id}`;
        link.addEventListener("click", event => {
          if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
            followBranch(); // Let the anchor itself navigate (including in a new tab on modified clicks).
          }
        });
        const details = document.createElement("span");
        const manage = document.createElement("button");
        manage.type = "button";
        manage.textContent = "Manage";
        manage.setAttribute("aria-haspopup", "dialog");
        manage.setAttribute("aria-controls", dialog.id);
        const created = { row, link, details, manage, branch };
        manage.addEventListener("click", () => openBranch(created.branch, manage));
        row.append(link, details, manage);
        item = created;
        overviewRows.set(branch.id, item);
      }
      item.branch = branch;
      if (item.link.textContent !== branch.title) item.link.textContent = branch.title;
      item.manage.ariaLabel = `Manage schedules for ${branch.title}`;
      const when = time(branch.dueAt);
      const summary = `${branch.count} pending · ${branch.late ? "Overdue since" : "Next"}: `;
      if (item.details.textContent !== summary + when.textContent || item.details.querySelector("time")?.dateTime !== when.dateTime) {
        item.details.replaceChildren(summary, when);
      }
      item.row.classList.toggle("is-late", branch.late);
      if (!item.row.contains(document.activeElement) && (item.row.parentElement !== overviewList || item.row.nextElementSibling !== next)) {
        overviewList.insertBefore(item.row, next);
      }
      next = item.row;
    }
  }

  function stopOverview() {
    readingOverview?.abort();
    readingOverview = undefined;
  }

  function sidebarVisibility() {
    if (overviewVisible()) void refreshOverview();
    else stopOverview();
  }

  async function refreshOverview() {
    if (!overviewVisible() || readingOverview) return;
    const reading = readingOverview = new AbortController();
    const latest = () => readingOverview === reading && overviewVisible();
    if (!overviewRows.size && !overviewStatus.textContent) overviewStatus.textContent = "Loading schedules…";
    let text: string;
    try {
      const { branches } = await api<{ branches: ScheduleSummary[] }>("/api/schedules", timeout(reading));
      if (!latest()) return;
      drawOverview(branches);
      text = branches.length ? "" : "No pending scheduled prompts.";
    } catch (problem) {
      if (!latest()) return;
      text = `Could not refresh schedules: ${(problem as Error).message}. This list retries while open.`;
    } finally {
      if (readingOverview === reading) readingOverview = undefined;
    }
    if (overviewStatus.textContent !== text) overviewStatus.textContent = text;
  }

  function showActions(show: boolean) {
    actions.hidden = !show;
    more.ariaExpanded = String(show);
  }
  more.addEventListener("click", () => {
    const show = actions.hidden;
    showActions(show);
    if (show) open.focus();
  });
  for (const event of ["focusin", "pointerdown"]) {
    document.addEventListener(event, event => {
      if (!actions.hidden && !overflow.contains(event.target as Node)) showActions(false);
    });
  }
  overflow.addEventListener("keydown", event => {
    if (event.key !== "Escape" || actions.hidden) return;
    event.stopPropagation();
    showActions(false);
    more.focus();
  });
  close.addEventListener("click", () => dialog.close());

  function setBusy(opened: View, busy: boolean) {
    opened.busy = busy;
    for (const button of list.querySelectorAll("button")) button.ariaDisabled = String(busy);
  }

  async function cancel(job: Schedule, opened: View) {
    if (!showing(opened) || opened.busy) return;
    stopReading(opened); // A list fetched before the cancellation cannot confirm its outcome.
    setBusy(opened, true);
    status.textContent = "Cancelling…";
    let error: string | undefined;
    try {
      await api(`${schedulesPath(opened.branch.id)}/${job.id}`, { method: "DELETE", ...timeout() });
    } catch (problem) {
      error = `Could not confirm cancellation of #${job.id}: ${(problem as Error).message}. Check the list before retrying.`;
    }
    if (!showing(opened)) return;
    opened.result = error ?? `Schedule #${job.id} cancelled.`;
    await refresh(opened);
    if (showing(opened)) setBusy(opened, false);
  }

  function draw(jobs: Schedule[], opened: View) {
    const encoded = JSON.stringify(jobs);
    if (opened.rendered === encoded) return;
    const active = document.activeElement as HTMLElement;
    const focusedRow = list.contains(active) && active.closest<HTMLElement>("[data-schedule-id]")?.dataset.scheduleId;
    const focused = active.dataset.editJob ? `[data-edit-job="${active.dataset.editJob}"]`
      : active.dataset.job ? `[data-job="${active.dataset.job}"]` : undefined;
    list.replaceChildren(...jobs.map(job => {
      const row = document.createElement("li");
      row.dataset.scheduleId = String(job.id);
      row.tabIndex = -1;
      const heading = document.createElement("div");
      heading.className = "schedule-row-heading";
      const summary = job.recurrence ? document.createElement("strong") : due(job);
      if (job.recurrence) summary.textContent = job.displayTime ?? "Recurring schedule";
      const state = document.createElement("span");
      state.className = "schedule-state";
      state.textContent = `${label(job)}${job.late && job.status !== "pending" ? " · queued late" : ""} · #${job.id}`;
      heading.append(summary, state);
      const meta = job.edit;
      if (meta || job.status === "pending") {
        const controls = document.createElement("div");
        controls.className = "schedule-row-actions";
        if (meta) {
          const edit = document.createElement("button");
          edit.type = "button";
          edit.dataset.editJob = String(job.id);
          edit.textContent = "Edit";
          edit.ariaLabel = `Edit ${job.recurrence ? "series" : "schedule"} #${job.id}`;
          edit.setAttribute("aria-haspopup", "dialog");
          edit.setAttribute("aria-controls", editor.id);
          edit.ariaDisabled = String(!!opened.busy);
          edit.addEventListener("click", () => editJob({ ...job, edit: meta }, opened, edit));
          controls.append(edit);
        }
        if (job.status === "pending") {
          const button = document.createElement("button");
          button.type = "button";
          button.dataset.job = String(job.id);
          button.textContent = job.recurrence ? "Cancel series" : "Cancel";
          button.ariaLabel = job.recurrence ? `Cancel series for schedule #${job.id}` : `Cancel schedule #${job.id}`;
          button.ariaDisabled = String(!!opened.busy);
          button.addEventListener("click", () => { void cancel(job, opened); });
          controls.append(button);
        }
        heading.append(controls);
      }
      row.append(heading);
      if (job.recurrence && job.status === "pending") {
        const next = document.createElement("p");
        next.className = "schedule-state";
        next.append("Next: ", due(job));
        row.append(next);
      }
      if (job.status === "failed") {
        const action = document.createElement("p");
        action.className = "schedule-state";
        action.textContent = `No future runs. Check the server log for task #${job.taskId ?? job.id}, then schedule it again in chat if needed.`;
        row.append(action);
      }
      if (job.last) {
        const last = document.createElement("p");
        last.className = "schedule-state";
        last.append("Last: ", time(job.last.dueAt, job.recurrence?.zone), ` · ${label(job.last)}`);
        row.append(last);
      }
      const text = document.createElement("p");
      text.className = "schedule-text";
      text.textContent = job.content;
      row.append(text);
      return row;
    }));
    if (focusedRow) {
      const row = list.querySelector<HTMLElement>(`[data-schedule-id="${focusedRow}"]`);
      const action = focused && row?.querySelector<HTMLElement>(focused);
      (action || row || close).focus({ preventScroll: true });
    }
    opened.jobs = jobs;
    opened.rendered = encoded;
    return true;
  }

  function stopReading(opened: View) {
    opened.reading?.controller.abort();
    opened.reading = undefined;
  }

  async function refresh(opened: View, polling = false) {
    stopReading(opened);
    const reading = opened.reading = { controller: new AbortController(), polling };
    const latest = () => showing(opened) && opened.reading === reading;
    let text: string;
    try {
      const { jobs } = await api<{ jobs: Schedule[] }>(schedulesPath(opened.branch.id), timeout(reading.controller));
      if (!latest()) return;
      // Keep keyboard focus across refreshes, but don't replace an action during a press.
      if (polling && (!visible() || list.querySelector("button:active"))) return;
      if (draw(jobs, opened) && polling) opened.result = undefined;
      text = jobs.length ? "" : "No scheduled prompts in this branch.";
    } catch (problem) {
      if (!latest()) return;
      text = `Could not refresh schedules: ${(problem as Error).message}`;
    } finally {
      if (latest()) opened.reading = undefined;
    }
    text = [opened.result, text].filter(Boolean).join(" ");
    if (status.textContent !== text) status.textContent = text;
  }

  function openBranch(branch: Branch, opener: HTMLElement) {
    if (dialog.open) return;
    showActions(false);
    opener.focus(); // The dialog restores focus to the overflow button or the sidebar's Manage button.
    stopOverview();
    if (view) stopReading(view);
    view = { branch, jobs: [] };
    $("schedules-branch").textContent = `Branch #${branch.id} · ${branch.title}`;
    status.textContent = "Loading schedules…";
    list.replaceChildren();
    dialog.showModal();
    void refresh(view);
  }

  function showTimingFields() {
    const once = pattern.value === "once";
    const weekly = pattern.value === "weekly";
    $("schedule-edit-recurrence").hidden = once;
    $("schedule-edit-local-field").hidden = $("schedule-edit-offset-field").hidden = !once;
    $("schedule-edit-weekday-field").hidden = !weekly;
    clock.disabled = start.disabled = once;
    local.disabled = offset.disabled = !once;
    weekday.disabled = !weekly;
    weekday.required = weekly;
    clock.required = !once;
    local.required = once;
  }
  pattern.addEventListener("change", showTimingFields);

  function timing(job: Editable): ScheduleEditTime {
    const name = zone.value.trim();
    if (pattern.value !== "once") {
      const cadence = pattern.value as NonNullable<Schedule["recurrence"]>["pattern"];
      const day = cadence === "weekly" ? scheduleWeekdays.find(day => day === weekday.value) : undefined;
      return { kind: "recurring", pattern: cadence, weekday: day, time: clock.value, zone: name, startDate: start.value || undefined };
    }
    const value = local.value.trim();
    const match = localDateTime.exec(value);
    const wall = match ? `${match[1]}T${match[2]}:${match[3] ?? "00"}.${(match[4] ?? "").padEnd(3, "0")}` : value;
    const selectedOffset = offset.value.trim();
    const originalOffset = !job.recurrence && wall === job.edit.local && name === job.edit.zone ? job.edit.offset : undefined;
    return { kind: "local", local: wall, zone: name, offset: selectedOffset && selectedOffset !== originalOffset ? selectedOffset : undefined };
  }

  function editJob(job: Editable, opened: View, opener: HTMLButtonElement) {
    if (!showing(opened) || editor.open || opened.busy) return;
    stopReading(opened); // A poll started before the editor opened must not replace its row.
    const rule = job.recurrence;
    pattern.value = rule?.pattern ?? "once";
    weekday.value = scheduleWeekdays[(rule?.weekday ?? 0) - 1] ?? "";
    showTimingFields();
    clock.value = rule?.time ?? job.edit.local.slice(11, 16);
    start.value = rule ? (rule.startDate ?? "") : job.edit.local.slice(0, 10);
    local.value = job.edit.local;
    zone.value = rule?.zone ?? job.edit.zone;
    offset.value = ""; // The old offset is only a hint, never silently used for a new date or zone.
    offset.placeholder = `Current: ${job.edit.offset}`;
    prompt.value = job.content;
    feedback.textContent = "";
    $("schedule-editor-heading").textContent = `Edit ${rule ? "series" : "schedule"} #${job.id}`;
    $("schedule-editor-branch").textContent = `Branch #${opened.branch.id} · ${opened.branch.title}`;
    $("schedule-editor-next").replaceChildren(job.late ? "Current run (overdue): " : "Current next run: ", due(job));
    // Textareas normalize line endings. Compare against the value actually assigned to the control,
    // not the stored text, so an untouched prompt is never sent back as a content edit.
    editing = { job, opened, originalPrompt: prompt.value, originalTime: JSON.stringify(timing(job)) };
    opener.focus();
    editor.showModal();
    prompt.focus();
  }

  async function discardEdit() {
    if (!editing || editing.saving) return;
    const { job, opened, originalPrompt, originalTime } = editing;
    if ((prompt.value !== originalPrompt || JSON.stringify(timing(job)) !== originalTime)
      && !confirm("Discard unsaved schedule changes?")) return;
    editing = undefined;
    editor.close();
    setBusy(opened, true);
    status.textContent = "Refreshing schedules…";
    await refresh(opened); // Reload eligibility/revision before the next edit, including after a conflict.
    if (showing(opened)) setBusy(opened, false);
  }
  discard.addEventListener("click", () => { void discardEdit(); });
  editor.addEventListener("cancel", event => { event.preventDefault(); void discardEdit(); });

  async function saveEdit() {
    if (!editing || editing.saving) return;
    const draft = editing;
    const { job, opened, originalPrompt, originalTime } = draft;
    const changes: Patch = { revision: job.edit.revision };
    if (prompt.value !== originalPrompt) changes.content = prompt.value;
    const when = timing(job);
    if (JSON.stringify(when) !== originalTime) changes.time = when;
    if (changes.content === undefined && changes.time === undefined) {
      feedback.textContent = "No changes to save.";
      return;
    }
    if (changes.time?.kind === "local" && !localDateTime.test(changes.time.local)) {
      feedback.textContent = "Enter a local date and time as YYYY-MM-DDTHH:mm (seconds and milliseconds optional).";
      local.focus();
      return;
    }
    draft.saving = true;
    save.focus();
    fields.disabled = true;
    save.ariaDisabled = discard.ariaDisabled = "true";
    feedback.textContent = "Saving…";
    let updated: Schedule;
    let result: string;
    try {
      updated = await api<Schedule>(`${schedulesPath(opened.branch.id)}/${job.id}`, { method: "PATCH", body: changes, ...timeout() });
      if (updated?.id !== job.id || updated.branchId !== opened.branch.id || updated.status !== "pending"
        || typeof updated.content !== "string" || typeof updated.edit?.revision !== "string" || !Number.isFinite(updated.dueAt)) {
        throw new Error("Invalid save receipt");
      }
      result = `Schedule #${updated.id} saved. ${updated.late ? "Overdue since" : "Next run"}: ${due(updated).textContent}.`;
    } catch (problem) {
      const error = problem as Error & { status?: number };
      feedback.textContent = error.status === 409
        ? `Schedule not saved: ${error.message}. Your changes are still here. Copy anything you want to keep, then discard and reopen to load the latest schedule.`
        : error.status === 400 ? `Schedule not saved: ${error.message}. Correct the relevant fields and try again.`
        : `Could not confirm the save: ${error.message}. Your changes are still here. If retrying fails, copy them and reopen the schedule to check what was saved.`;
      return;
    } finally {
      draft.saving = fields.disabled = false;
      save.ariaDisabled = discard.ariaDisabled = "false";
    }
    editing = undefined;
    editor.close();
    opened.result = result;
    status.textContent = opened.result;
    try {
      const jobs = opened.jobs.map(prior => prior.id === updated.id ? updated : prior);
      draw(jobs.sort((a, b) => a.status === "pending" && b.status === "pending" ? a.dueAt - b.dueAt || a.id - b.id : 0), opened);
    } catch {
      close.focus();
      void refresh(opened);
    }
  }
  form.addEventListener("submit", event => { event.preventDefault(); void saveEdit(); });

  open.addEventListener("click", () => { const branch = current(); if (branch) openBranch(branch, more); });
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    if (view) stopReading(view);
    view = undefined;
    sidebarVisibility();
  });
  function poll() {
    if (!visible()) {
      stopOverview();
      if (view?.reading?.polling) stopReading(view);
      return;
    }
    if (!dialog.open) sidebarVisibility();
    else if (view && !editor.open && !view.busy && view.reading === undefined && !list.querySelector("button:active")) {
      void refresh(view, true);
    }
  }
  setInterval(poll, 5_000);
  document.addEventListener("visibilitychange", poll);

  return {
    select() {
      if (actions.contains(document.activeElement)) more.focus();
      showActions(false);
      more.disabled = !current();
    },
    isOpen: () => dialog.open,
    sidebarVisibility,
    focusSidebar() {
      if (overview.hidden) return false;
      schedulesTab.focus();
      void refreshOverview();
      return true;
    },
  };
}
