import type { Schedule } from "./shared.ts";

type Api = <T>(path: string, options?: { method?: "DELETE"; signal?: AbortSignal }) => Promise<T>;
const schedulesPath = (id: number) => `/api/conversations/${id}/schedules`;
type View = { branch: number; reading?: symbol; cancelling?: boolean; rendered?: string };

function time(at: number, zone?: string, displayTime?: string): HTMLTimeElement {
  const node = document.createElement("time");
  node.dateTime = new Date(at).toISOString();
  node.title = node.dateTime;
  try {
    node.textContent = displayTime ?? new Intl.DateTimeFormat(undefined, {
      year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset", timeZone: zone,
    }).format(at);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // An older browser may not know the server's zone. Show the same instant, explicitly in UTC.
    node.textContent = `${node.dateTime.slice(0, 16).replace("T", " ")} UTC`;
  }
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

export function scheduleControls({ api, current }: {
  api: Api;
  current: () => { id: number; title: string } | undefined;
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
  let view: View | undefined;
  const showing = (candidate: View) => view === candidate && dialog.open;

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

  function busy(cancelling: boolean) {
    for (const button of list.querySelectorAll("button[data-job]")) button.ariaDisabled = String(cancelling);
  }

  async function cancel(job: Schedule, opened: View) {
    if (!showing(opened) || opened.cancelling) return;
    opened.cancelling = true;
    opened.reading = undefined; // A list fetched before the cancellation cannot confirm its outcome.
    busy(true);
    status.textContent = "Cancelling…";
    let error: string | undefined;
    try {
      await api(`${schedulesPath(opened.branch)}/${job.id}`, { method: "DELETE", signal: AbortSignal.timeout(8_000) });
    } catch (problem) {
      error = `Could not confirm cancellation of #${job.id}: ${(problem as Error).message}. Check the list before retrying.`;
    }
    if (!showing(opened)) return;
    await refresh(opened, error ?? `Schedule #${job.id} cancelled.`);
    if (!showing(opened)) return;
    opened.cancelling = false;
    busy(false);
  }

  function draw(jobs: Schedule[], opened: View) {
    const encoded = JSON.stringify(jobs);
    if (opened.rendered === encoded) return;
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.job : undefined;
    list.replaceChildren(...jobs.map(job => {
      const row = document.createElement("li");
      const heading = document.createElement("div");
      heading.className = "schedule-row-heading";
      const summary = job.recurrence ? document.createElement("strong") : time(job.dueAt, undefined, job.displayTime);
      if (job.recurrence) summary.textContent = job.displayTime ?? "Recurring schedule";
      const state = document.createElement("span");
      state.className = "schedule-state";
      state.textContent = `${label(job)}${job.late && job.status !== "pending" ? " · queued late" : ""} · #${job.id}`;
      heading.append(summary, state);
      if (job.status === "pending") {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.job = String(job.id);
        button.textContent = job.recurrence ? "Cancel series" : "Cancel";
        button.ariaLabel = job.recurrence ? `Cancel series for schedule #${job.id}` : `Cancel schedule #${job.id}`;
        button.ariaDisabled = String(!!opened.cancelling);
        button.addEventListener("click", () => { void cancel(job, opened); });
        heading.append(button);
      }
      row.append(heading);
      if (job.recurrence && job.status === "pending") {
        const next = document.createElement("p");
        next.className = "schedule-state";
        next.append("Next: ", time(job.dueAt, job.recurrence.zone));
        row.append(next);
      }
      if (job.status === "failed") {
        const action = document.createElement("p");
        action.className = "schedule-state";
        action.textContent = `No future runs. Check the server log for task #${job.id}, then schedule it again in chat if needed.`;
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
    if (focused) (list.querySelector<HTMLElement>(`[data-job="${focused}"]`) ?? close).focus({ preventScroll: true });
    opened.rendered = encoded;
  }

  async function refresh(opened: View, result?: string) {
    const reading = opened.reading = Symbol();
    const latest = () => showing(opened) && opened.reading === reading;
    let text: string;
    try {
      const { jobs } = await api<{ jobs: Schedule[] }>(schedulesPath(opened.branch), { signal: AbortSignal.timeout(8_000) });
      if (!latest()) return;
      draw(jobs, opened);
      text = jobs.length ? "" : "No scheduled prompts in this branch.";
    } catch (problem) {
      if (!latest()) return;
      text = `Could not refresh schedules: ${(problem as Error).message}`;
    }
    opened.reading = undefined;
    text = [result, text].filter(Boolean).join(" ");
    if (status.textContent !== text) status.textContent = text;
  }

  open.addEventListener("click", () => {
    const branch = current();
    if (!branch || dialog.open) return;
    showActions(false);
    more.focus(); // The dialog restores focus here, not to the now-hidden action.
    view = { branch: branch.id };
    $("schedules-branch").textContent = `Branch #${branch.id} · ${branch.title}`;
    status.textContent = "Loading schedules…";
    list.replaceChildren();
    dialog.showModal();
    void refresh(view);
  });
  setInterval(() => {
    if (dialog.open && view && !view.cancelling && view.reading === undefined) void refresh(view);
  }, 5_000);

  return { select() {
    if (actions.contains(document.activeElement)) more.focus();
    showActions(false);
    dialog.close();
    view = undefined;
    more.disabled = !current();
  } };
}
