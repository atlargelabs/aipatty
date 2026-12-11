/**
 * The Schedules sidebar tab, a branch's schedules dialog and its editor. The page loads this file as it is, so it may
 * import types only, or the other modules in this directory.
 */
import type { ScheduleEditTime } from "../schedule-time.ts";
import { scheduleWeekdays, type Schedule, type ScheduleSummary } from "./shared.ts";

type Patch = { revision: string; content: string; time: ScheduleEditTime };
type Api = <T>(path: string, options?: { method?: "DELETE" | "PATCH"; body?: Patch; signal?: AbortSignal }) => Promise<T>;
type Branch = { id: number; title: string };
type Editable = Schedule & { edit: NonNullable<Schedule["edit"]> };
const schedulesPath = (id: number) => `/api/conversations/${id}/schedules`;
const bounded = () => ({ signal: AbortSignal.timeout(8_000) });
const pollMs = 5_000;

function time(at: number, zone?: string): HTMLTimeElement {
  const node = document.createElement("time");
  node.dateTime = new Date(at).toISOString();
  node.textContent = new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset", timeZone: zone,
  }).format(at);
  return node;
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

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, ...children: (string | Node)[]) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

function button(text: string, name: string, onClick: () => void) {
  const node = element("button", "", text);
  node.type = "button";
  node.ariaLabel = name;
  node.addEventListener("click", onClick);
  return node;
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
  const dialog = $<HTMLDialogElement>("schedules-dialog");
  const list = $("schedule-jobs");
  const status = $("schedules-status");
  const editor = $<HTMLDialogElement>("schedule-editor");
  const prompt = $<HTMLTextAreaElement>("schedule-edit-prompt");
  const local = $<HTMLInputElement>("schedule-edit-local");
  const zone = $<HTMLInputElement>("schedule-edit-zone");
  const pattern = $<HTMLSelectElement>("schedule-edit-pattern");
  const weekday = $<HTMLSelectElement>("schedule-edit-weekday");
  const clock = $<HTMLInputElement>("schedule-edit-clock");
  const start = $<HTMLInputElement>("schedule-edit-start");
  const feedback = $("schedule-edit-status");
  const branchesTab = $<HTMLButtonElement>("branches-tab");
  const schedulesTab = $<HTMLButtonElement>("schedules-tab");
  const overview = $("schedule-overview");
  const overviewStatus = $("schedule-overview-status");
  const overviewList = $("schedule-branches");
  for (const day of scheduleWeekdays) weekday.add(new Option(day, day));

  /** The branch the dialog was last opened for, and the schedule its editor is changing. */
  let branch: Branch | undefined;
  let editing: { job: Editable; opened: string } | undefined;
  let busy = false;
  let reads = 0;
  const visible = () => document.visibilityState === "visible";
  const overviewVisible = () => visible() && !dialog.open && overview.getClientRects().length > 0;

  /** Replace a list's rows when its data changed, keeping keyboard focus on the same control if it is still there. */
  const drawn = new Map<HTMLElement, string>();
  function redraw<T>(target: HTMLElement, data: T[], row: (item: T) => HTMLElement, fallback: HTMLElement) {
    const next = JSON.stringify(data);
    if (drawn.get(target) === next) return;
    const focused = target.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
    target.replaceChildren(...data.map(row));
    drawn.set(target, next);
    if (focused) (target.querySelector<HTMLElement>(`[data-key="${focused}"]`) ?? fallback).focus({ preventScroll: true });
  }

  function chooseTab(tab: HTMLButtonElement) {
    for (const other of [branchesTab, schedulesTab]) {
      other.setAttribute("aria-selected", String(other === tab));
      other.tabIndex = other === tab ? 0 : -1;
    }
    $("branch-forest").hidden = tab === schedulesTab;
    overview.hidden = tab !== schedulesTab;
    tab.focus();
    void refreshOverview();
  }
  for (const tab of [branchesTab, schedulesTab]) tab.addEventListener("click", () => chooseTab(tab));
  $("sidebar-tabs").addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    chooseTab(event.key === "Home" ? branchesTab : event.key === "End" ? schedulesTab
      : event.target === branchesTab ? schedulesTab : branchesTab);
  });

  /** A newer read of either list supersedes one still in flight. */
  async function refreshOverview() {
    if (!overviewVisible()) return;
    const read = ++reads;
    let text: string;
    try {
      const { branches } = await api<{ branches: ScheduleSummary[] }>("/api/schedules", bounded());
      if (read !== reads || !overviewVisible()) return;
      redraw(overviewList, branches, row => {
        const link = element("a", "", row.title);
        link.href = `#${row.id}`;
        link.dataset.key = `open-${row.id}`;
        // The anchor itself navigates, including to a new tab on a modified click.
        link.addEventListener("click", event => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey) followBranch(); });
        const manage = button("Manage", `Manage schedules for ${row.title}`, () => openBranch(row, manage));
        manage.dataset.key = `manage-${row.id}`;
        return element("li", row.late ? "is-late" : "", link,
          element("span", "", `${row.count} pending · ${row.late ? "Overdue since" : "Next"}: `, time(row.dueAt)), manage);
      }, schedulesTab);
      text = branches.length ? "" : "No pending scheduled prompts.";
    } catch (problem) {
      if (read !== reads) return;
      text = `Could not refresh schedules: ${(problem as Error).message}. This list retries while open.`;
    }
    overviewStatus.textContent = text;
  }

  function showActions(show: boolean) {
    actions.hidden = !show;
    more.ariaExpanded = String(show);
  }
  more.addEventListener("click", () => {
    showActions(actions.hidden);
    if (!actions.hidden) $("schedules").focus();
  });
  for (const type of ["focusin", "pointerdown"]) {
    document.addEventListener(type, event => {
      if (!actions.hidden && !overflow.contains(event.target as Node)) showActions(false);
    });
  }
  overflow.addEventListener("keydown", event => {
    if (event.key !== "Escape" || actions.hidden) return;
    event.stopPropagation();
    showActions(false);
    more.focus();
  });

  function row(job: Schedule) {
    const item = element("li", "");
    const heading = element("div", "schedule-row-heading",
      job.recurrence ? element("strong", "", job.displayTime ?? "Recurring schedule") : time(job.dueAt, job.zone),
      element("span", "schedule-state", `${label(job)}${job.late && job.status !== "pending" ? " · queued late" : ""} · #${job.id}`));
    if (job.status === "pending") {
      const what = job.recurrence ? "series" : "schedule";
      const controls = element("div", "schedule-row-actions");
      const edit = job.edit;
      if (edit) {
        const open = button("Edit", `Edit ${what} #${job.id}`, () => editJob({ ...job, edit }, open));
        open.dataset.key = `edit-${job.id}`;
        controls.append(open);
      }
      const stop = button(job.recurrence ? "Cancel series" : "Cancel", `Cancel ${what} #${job.id}`, () => { void cancel(job); });
      stop.dataset.key = `cancel-${job.id}`;
      controls.append(stop);
      heading.append(controls);
    }
    item.append(heading);
    const note = (...parts: (string | Node)[]) => item.append(element("p", "schedule-state", ...parts));
    if (job.recurrence && job.status === "pending") note("Next: ", time(job.dueAt, job.zone));
    if (job.status === "failed") {
      note(`No future runs. Check the server log for task #${job.taskId ?? job.id}, then schedule it again in chat if needed.`);
    }
    if (job.last) note("Last: ", time(job.last.dueAt, job.zone), ` · ${label(job.last)}`);
    item.append(element("p", "schedule-text", job.content));
    return item;
  }

  /** Reload the open dialog. `result` reports the action that led here, and stays until the next one. */
  async function refresh(result?: string) {
    if (!branch || !dialog.open) return;
    const read = ++reads;
    if (result !== undefined) status.dataset.result = result;
    let text = "";
    try {
      const { jobs } = await api<{ jobs: Schedule[] }>(schedulesPath(branch.id), bounded());
      if (read !== reads) return;
      redraw(list, jobs, row, $("schedules-close"));
      if (!jobs.length) text = "No scheduled prompts in this branch.";
    } catch (problem) {
      if (read !== reads) return;
      text = `Could not refresh schedules: ${(problem as Error).message}`;
    }
    status.textContent = [status.dataset.result, text].filter(Boolean).join(" ");
  }

  function openBranch(target: Branch, opener: HTMLElement) {
    if (dialog.open) return;
    showActions(false);
    opener.focus(); // The dialog restores focus to the overflow button or the sidebar's Manage button.
    branch = target;
    $("schedules-branch").textContent = `Branch #${target.id} · ${target.title}`;
    status.textContent = "Loading schedules…";
    delete status.dataset.result;
    redraw(list, [], row, more);
    dialog.showModal();
    void refresh();
  }
  $("schedules").addEventListener("click", () => { const target = current(); if (target) openBranch(target, more); });
  $("schedules-close").addEventListener("click", () => dialog.close());
  // The event can arrive after the dialog has been opened again; the sidebar then stays as it is.
  dialog.addEventListener("close", () => { void refreshOverview(); });

  /** One change at a time; the dialog reloads afterwards whether or not it worked. */
  async function change(job: Schedule, verb: string, options: Parameters<Api>[1]): Promise<string | undefined> {
    if (!branch || busy) return "Another change is still being saved.";
    busy = true;
    try {
      await api(`${schedulesPath(branch.id)}/${job.id}`, { ...options, ...bounded() });
    } catch (problem) {
      return `Schedule #${job.id} not ${verb}: ${(problem as Error).message}.`;
    } finally { busy = false; }
  }

  async function cancel(job: Schedule) {
    status.textContent = "Cancelling…";
    await refresh(await change(job, "cancelled", { method: "DELETE" }) ?? `Schedule #${job.id} cancelled.`);
  }

  function showTimingFields() {
    const once = pattern.value === "once";
    const weekly = pattern.value === "weekly";
    $("schedule-edit-recurrence").hidden = once;
    $("schedule-edit-local-field").hidden = !once;
    $("schedule-edit-weekday-field").hidden = !weekly;
    // A disabled control is not validated, so a hidden one cannot block the save.
    clock.disabled = start.disabled = once;
    local.disabled = !once;
    weekday.disabled = !weekly;
  }
  pattern.addEventListener("change", showTimingFields);

  function timing(): ScheduleEditTime {
    const name = zone.value.trim();
    if (pattern.value === "once") return { kind: "local", local: local.value, zone: name };
    const cadence = pattern.value as NonNullable<Schedule["recurrence"]>["pattern"];
    return { kind: "recurring", pattern: cadence, time: clock.value, zone: name, startDate: start.value || undefined,
      weekday: cadence === "weekly" ? scheduleWeekdays.find(day => day === weekday.value) : undefined };
  }
  const draft = () => JSON.stringify([prompt.value, timing()]);

  function editJob(job: Editable, opener: HTMLButtonElement) {
    if (editor.open || busy) return;
    const rule = job.recurrence;
    pattern.value = rule?.pattern ?? "once";
    weekday.value = scheduleWeekdays[(rule?.weekday ?? 0) - 1] ?? "";
    showTimingFields();
    clock.value = rule?.time ?? job.edit.local.slice(11);
    start.value = rule ? (rule.startDate ?? "") : job.edit.local.slice(0, 10);
    local.value = job.edit.local;
    zone.value = job.zone;
    prompt.value = job.content;
    feedback.textContent = "";
    $("schedule-editor-heading").textContent = `Edit ${rule ? "series" : "schedule"} #${job.id}`;
    $("schedule-editor-branch").textContent = $("schedules-branch").textContent;
    $("schedule-editor-next").replaceChildren(job.late ? "Current run (overdue): " : "Current next run: ", time(job.dueAt, job.zone));
    editing = { job, opened: draft() };
    opener.focus();
    editor.showModal();
    prompt.focus();
  }

  function discardEdit() {
    if (!editing || busy) return;
    if (draft() !== editing.opened && !confirm("Discard unsaved schedule changes?")) return;
    editing = undefined;
    editor.close();
    void refresh(""); // Another tab may have changed it: reload its revision before the next edit.
  }
  $("schedule-edit-discard").addEventListener("click", discardEdit);
  editor.addEventListener("cancel", event => { event.preventDefault(); discardEdit(); });

  $<HTMLFormElement>("schedule-edit-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (!editing) return;
    const { job, opened } = editing;
    if (draft() === opened) {
      feedback.textContent = "No changes to save.";
      return;
    }
    feedback.textContent = "Saving…";
    // The server leaves the time alone when these are the values it sent.
    const failure = await change(job, "saved", { method: "PATCH", body: { revision: job.edit.revision, content: prompt.value, time: timing() } });
    if (failure) {
      feedback.textContent = `${failure} Your changes are still here: correct them and save again, or discard and reopen to load the latest schedule.`;
      return;
    }
    editing = undefined;
    editor.close();
    await refresh(`Schedule #${job.id} saved.`);
  });

  function poll() {
    if (!visible() || editor.open || busy) return;
    if (dialog.open) void refresh();
    else void refreshOverview();
  }
  setInterval(poll, pollMs);
  document.addEventListener("visibilitychange", poll);

  return {
    select() {
      if (actions.contains(document.activeElement)) more.focus();
      showActions(false);
      more.disabled = !current();
    },
    isOpen: () => dialog.open,
    sidebarVisibility: () => { void refreshOverview(); },
    focusSidebar() {
      if (overview.hidden) return false;
      schedulesTab.focus();
      return true;
    },
  };
}
