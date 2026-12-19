/**
 * The Schedules sidebar tab, a branch's schedules dialog and its editor. The page loads this file as it is, so it may
 * import types only, or the other modules in this directory.
 */
import type { ScheduleEditTime } from "../schedule-time.ts";
import type { SchedulePatch } from "../schedule-triggers.ts";
import { isScheduleSeries as series, scheduleWeekdays, type Schedule, type ScheduleSummary } from "./shared.ts";

type Api = <T>(path: string, options?: { method?: "DELETE" | "PATCH"; body?: SchedulePatch; signal?: AbortSignal }) => Promise<T>;
type Draft = Omit<SchedulePatch, "revision">;
type Branch = { id: number; title: string };
type Editable = Schedule & { edit: NonNullable<Schedule["edit"]> };
const schedulesPath = (id: number) => `/api/conversations/${id}/schedules`;
const bounded = () => ({ signal: AbortSignal.timeout(8_000) });
const pollMs = 5_000;

const messageCount = (count: number) => `${count} ${count === 1 ? "message" : "messages"}`;

function time(at: number, zone?: string, display?: string): HTMLTimeElement {
  const node = document.createElement("time");
  node.dateTime = new Date(at).toISOString();
  node.textContent = display ?? new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset", timeZone: zone,
  }).format(at);
  return node;
}

function nextRun(job: Schedule, current = false): (string | Node)[] {
  if (job.messages) return [job.messages.waiting ? "Count reached · waiting for branch activity"
    : `${messageCount(job.messages.remaining)} remaining`];
  if (job.waitingSince !== undefined) {
    return ["Due since ", time(job.waitingSince, job.zone), " · waiting for the branch to become idle"];
  }
  if (job.dueAt === undefined) return [];
  return [current ? (job.late ? "Current run (overdue): " : "Current next run: ") : "Next: ", time(job.dueAt, job.zone)];
}

function label({ status, late, unanswered, disabled }: {
  status: Schedule["status"] | NonNullable<Schedule["last"]>["status"];
  late?: boolean;
  unanswered?: boolean;
  disabled?: Schedule["disabled"];
}): string {
  switch (status) {
    case "pending": return late ? "Overdue · pending" : "Pending";
    case "queued": return "Queued · waiting for the next turn";
    case "submitted": return unanswered ? "Submitted · no reply" : "Submitted to chat";
    case "not_posted": return "Not posted · withdrawn from queue";
    case "cancelled": return "Cancelled";
    case "disabled": return disabled?.reason === "deadline" ? "Disabled · deadline reached"
      : disabled?.reason === "delivery_limit" ? "Disabled · delivery limit reached" : "Disabled";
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
  const kind = $<HTMLSelectElement>("schedule-edit-message-kind");
  const count = $<HTMLInputElement>("schedule-edit-message-count");
  const deadline = $<HTMLInputElement>("schedule-edit-deadline");
  const clearDeadline = $<HTMLButtonElement>("schedule-edit-clear-deadline");
  const deliveries = $<HTMLInputElement>("schedule-edit-deliveries");
  const feedback = $("schedule-edit-status");
  const branchesTab = $<HTMLButtonElement>("branches-tab");
  const schedulesTab = $<HTMLButtonElement>("schedules-tab");
  const overview = $("schedule-overview");
  const overviewStatus = $("schedule-overview-status");
  const overviewList = $("schedule-branches");
  for (const day of scheduleWeekdays) weekday.add(new Option(day, day));

  /** The branch the dialog was last opened for, and the schedule its editor is changing. */
  let branch: Branch | undefined;
  let editing: { job: Editable; opened: Draft } | undefined;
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
        const summary = element("span", "", `${row.count} pending`);
        if (row.messageCount) summary.append(` · ${row.messageCount} by message count`);
        if (row.dueAt !== undefined) summary.append(` · ${row.late ? "Overdue since" : "Next"}: `, time(row.dueAt));
        return element("li", row.late ? "is-late" : "", link, summary, manage);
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
    const title = job.messages ? element("strong", "", `${job.messages.kind === "after" ? "After" : "Every"} ${messageCount(job.messages.count)}`)
      : job.recurrence ? element("strong", "", job.displayTime ?? "Recurring schedule")
        : job.dueAt === undefined ? element("strong", "", "Scheduled prompt") : time(job.dueAt, job.zone);
    const heading = element("div", "schedule-row-heading", title,
      element("span", "schedule-state", `${label(job)}${job.late && job.status !== "pending" ? " · queued late" : ""} · #${job.id}`));
    if (job.status === "pending") {
      const what = series(job) ? "series" : "schedule";
      const controls = element("div", "schedule-row-actions");
      const edit = job.edit;
      if (edit) {
        const open = button("Edit", `Edit ${what} #${job.id}`, () => editJob({ ...job, edit }, open));
        open.dataset.key = `edit-${job.id}`;
        controls.append(open);
      }
      const stop = button(series(job) ? "Cancel series" : "Cancel", `Cancel ${what} #${job.id}`, () => { void cancel(job); });
      stop.dataset.key = `cancel-${job.id}`;
      controls.append(stop);
      heading.append(controls);
    }
    item.append(heading);
    const note = (...parts: (string | Node)[]) => item.append(element("p", "schedule-state", ...parts));
    if ((job.recurrence || job.messages) && job.status === "pending") note(...nextRun(job));
    if (job.status === "failed") {
      note(`No future runs. Check the server log for task #${job.taskId ?? job.id}, then schedule it again in chat if needed.`);
    }
    const cutoff = job.end?.deadline;
    if (cutoff) note("Deadline: ", time(cutoff.at, cutoff.zone, cutoff.display));
    if (series(job) && job.delivered !== undefined) {
      note(`Delivered: ${job.delivered}${job.end?.deliveries === undefined ? "" : ` of ${job.end.deliveries}`}`);
    }
    if (job.last) {
      const at = job.last.placedAt ?? job.last.dueAt;
      note("Last: ", ...(at === undefined ? [] : [time(at, job.zone), " · "]), label(job.last));
    }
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

  const canEnd = (job: Editable) => job.messages ? kind.value === "every" : pattern.value !== "once";
  function showTimingFields(job: Editable) {
    const byMessage = !!job.messages;
    const once = !byMessage && pattern.value === "once";
    const recurring = !byMessage && !once;
    const weekly = recurring && pattern.value === "weekly";
    $("schedule-edit-messages").hidden = !byMessage;
    $("schedule-edit-calendar").hidden = byMessage;
    $("schedule-edit-recurrence").hidden = !recurring;
    $("schedule-edit-local-field").hidden = !once;
    $("schedule-edit-weekday-field").hidden = !weekly;
    const hasEndFields = canEnd(job);
    $("schedule-edit-end").hidden = !hasEndFields;
    $("schedule-edit-remove-end").hidden = hasEndFields || !job.end;
    // A disabled control is not validated, so a hidden one cannot block the save.
    kind.disabled = count.disabled = !byMessage;
    pattern.disabled = byMessage;
    clock.disabled = start.disabled = !recurring;
    local.disabled = !once;
    weekday.disabled = !weekly;
    deadline.disabled = deliveries.disabled = !hasEndFields;
    clearDeadline.disabled = !hasEndFields || !deadline.value;
  }
  for (const control of [pattern, kind]) control.addEventListener("change", () => {
    if (editing) showTimingFields(editing.job);
  });
  deadline.addEventListener("input", () => { clearDeadline.disabled = !deadline.value; });
  clearDeadline.addEventListener("click", () => {
    deadline.value = "";
    deadline.focus();
    clearDeadline.disabled = true;
  });

  function timing(): ScheduleEditTime {
    const name = zone.value.trim();
    if (pattern.value === "once") return { kind: "local", local: local.value, zone: name };
    const cadence = pattern.value as NonNullable<Schedule["recurrence"]>["pattern"];
    return { kind: "recurring", pattern: cadence, time: clock.value, zone: name, startDate: start.value || undefined,
      weekday: cadence === "weekly" ? scheduleWeekdays.find(day => day === weekday.value) : undefined };
  }
  function draft(job: Editable): Draft {
    return {
      content: prompt.value,
      ...(job.messages ? { messages: { kind: kind.value === "every" ? "every" : "after", count: count.valueAsNumber, zone: zone.value.trim() } }
        : { time: timing() }),
      end: canEnd(job) && (deadline.value || deliveries.value) ? {
        ...(deadline.value ? { deadline: deadline.value } : {}),
        ...(deliveries.value ? { deliveries: deliveries.valueAsNumber } : {}),
      } : null,
    };
  }

  function editJob(job: Editable, opener: HTMLButtonElement) {
    if (editor.open || busy) return;
    const rule = job.recurrence;
    const nextLocal = job.edit.local ?? "";
    pattern.value = rule?.pattern ?? "once";
    weekday.value = scheduleWeekdays[(rule?.weekday ?? 0) - 1] ?? "";
    clock.value = rule?.time ?? nextLocal.slice(11);
    start.value = rule ? (rule.startDate ?? "") : nextLocal.slice(0, 10);
    local.value = nextLocal;
    kind.value = job.messages?.kind ?? "after";
    count.value = job.messages ? String(job.messages.count) : "";
    zone.value = job.zone;
    const cutoff = job.end?.deadline;
    deadline.value = cutoff?.local ?? "";
    deliveries.value = job.end?.deliveries === undefined ? "" : String(job.end.deliveries);
    const currentDeadline = $("schedule-edit-current-deadline");
    currentDeadline.replaceChildren(...(cutoff ? ["Current deadline: ", time(cutoff.at, cutoff.zone, cutoff.display)] : []));
    currentDeadline.hidden = !cutoff;
    const delivered = $("schedule-edit-delivered");
    delivered.textContent = job.delivered === undefined ? "" : `Already delivered: ${job.delivered}. The total does not reset when you edit.`;
    delivered.hidden = job.delivered === undefined;
    showTimingFields(job);
    prompt.value = job.content;
    $("schedule-edit-prompt-help").textContent = job.waitingSince !== undefined
      ? "Changing the prompt applies to later slots. The waiting slot keeps its original prompt; cancelling the series discards it."
      : `Changing only the prompt keeps ${job.messages ? "the current count progress" : "the next run as shown, even if overdue"}. Prompts already queued or posted don’t change.`;
    feedback.textContent = "";
    $("schedule-editor-heading").textContent = `Edit ${series(job) ? "series" : "schedule"} #${job.id}`;
    $("schedule-editor-branch").textContent = $("schedules-branch").textContent;
    $("schedule-editor-next").replaceChildren(...nextRun(job, true));
    editing = { job, opened: draft(job) };
    opener.focus();
    editor.showModal();
    prompt.focus();
  }

  function discardEdit() {
    if (!editing || busy) return;
    if (JSON.stringify(draft(editing.job)) !== JSON.stringify(editing.opened) && !confirm("Discard unsaved schedule changes?")) return;
    editing = undefined;
    editor.close();
    void refresh(""); // Another tab may have changed it: reload its revision before the next edit.
  }
  $("schedule-edit-discard").addEventListener("click", discardEdit);
  editor.addEventListener("cancel", event => { event.preventDefault(); discardEdit(); });

  $<HTMLFormElement>("schedule-edit-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (!editing || busy) return;
    const { job, opened } = editing;
    const next = draft(job);
    const body: SchedulePatch = { revision: job.edit.revision };
    if (next.content !== opened.content) body.content = next.content;
    if (JSON.stringify(next.time) !== JSON.stringify(opened.time)) body.time = next.time;
    if (next.messages && JSON.stringify(next.messages) !== JSON.stringify(opened.messages)) {
      const { zone: newZone, ...trigger } = next.messages;
      body.messages = newZone === opened.messages?.zone ? trigger : next.messages;
    }
    if (JSON.stringify(next.end) !== JSON.stringify(opened.end)) body.end = next.end;
    if (Object.keys(body).length === 1) {
      feedback.textContent = "No changes to save.";
      return;
    }
    if (body.end === null && !canEnd(job) && !confirm("Save as a one-time schedule and remove its end conditions?")) return;
    feedback.textContent = "Saving…";
    const failure = await change(job, "saved", { method: "PATCH", body });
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
