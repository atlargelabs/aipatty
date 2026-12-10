import type { attachmentComposer } from "./attachments.ts";
import type { Schedule } from "./shared.ts";

type Composer = ReturnType<typeof attachmentComposer>;
type Api = <T>(path: string, options?: { method?: string; signal?: AbortSignal }) => Promise<T>;
export const schedulesPath = (id: number) => `/api/conversations/${id}/schedules`;

const localTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset",
});

function label(job: Schedule): string {
  switch (job.status) {
    case "pending": return job.late ? "Overdue · pending" : "Pending";
    case "queued": return "Queued · waiting for the next turn";
    case "submitted": return job.unanswered ? "Submitted · no reply" : "Submitted to chat";
    case "not_posted": return "Not posted · withdrawn from queue";
    case "cancelled": return "Cancelled";
    case "failed": return "Failed · not posted";
  }
}

export function scheduleControls({ composer, api, current, notice }: {
  composer: Composer;
  api: Api;
  current: () => { id: number; title: string } | undefined;
  notice: (text: string) => void;
}) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const sendDialog = $<HTMLDialogElement>("schedule-dialog");
  const upcoming = $<HTMLDialogElement>("upcoming-dialog");
  const when = $<HTMLInputElement>("schedule-time");
  const preview = $("schedule-local");
  const error = $("schedule-error");
  const save = $<HTMLButtonElement>("schedule-save");
  const list = $("schedule-jobs");
  const listStatus = $("upcoming-status");
  let generation = 0;
  let request = 0;
  let rendered = "";
  let draft: ReturnType<Composer["scheduleDraft"]> | undefined;
  let cancelling = false;

  const branchLabel = ({ id, title }: { id: number; title: string }) => `Branch #${id} · ${title}`;
  const still = (dialog: HTMLDialogElement, opened: number) => dialog.open && generation === opened;
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-close-schedules]")) {
    button.addEventListener("click", () => button.closest("dialog")?.close());
  }
  function previewTime() {
    const ms = Date.parse(when.value + "Z");
    preview.textContent = Number.isFinite(ms) ? `Your time: ${localTime.format(ms)}` : "";
  }
  when.addEventListener("input", previewTime);
  $("send-later").addEventListener("click", () => {
    notice("");
    const branch = current();
    if (!branch) return;
    try { draft = composer.scheduleDraft(); }
    catch (problem) { notice((problem as Error).message); return; }
    generation++;
    $("schedule-branch").textContent = branchLabel(branch);
    $("schedule-text").textContent = draft.content;
    when.value = draft.retryAt?.slice(0, 16) ?? new Date(Date.now() + 60 * 60_000).toISOString().slice(0, 16);
    error.textContent = "";
    when.disabled = save.disabled = false;
    previewTime();
    sendDialog.showModal();
  });
  $("schedule-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (!draft || save.disabled) return;
    const opened = generation;
    error.textContent = "";
    when.disabled = save.disabled = true;
    try {
      // The editable fields are always UTC, including on a browser with a DST transition that day.
      const job = await draft.submit(when.value + "Z");
      if (!still(sendDialog, opened)) return;
      sendDialog.close();
      notice(job.status === "pending" ? `Scheduled prompt #${job.id} in branch #${job.branchId} for ${localTime.format(job.dueAt)}. Check Upcoming to manage it.`
        : `Schedule #${job.id} already exists in branch #${job.branchId}: ${label(job)}. Check Upcoming for details.`);
    } catch (problem) {
      if (!still(sendDialog, opened)) return;
      error.textContent = problem instanceof TypeError || (problem instanceof DOMException && problem.name === "TimeoutError")
        ? "No save confirmation. Check Upcoming or retry the same draft and time."
        : (problem as Error).message;
    } finally {
      if (still(sendDialog, opened)) when.disabled = save.disabled = false;
    }
  });

  function draw(jobs: Schedule[], branch: number, opened: number) {
    const encoded = JSON.stringify(jobs);
    if (rendered === encoded) return;
    rendered = encoded;
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.job : undefined;
    list.replaceChildren(...jobs.map(job => {
      const row = document.createElement("li");
      const heading = document.createElement("div");
      heading.className = "schedule-row-heading";
      const time = document.createElement("time");
      time.dateTime = new Date(job.dueAt).toISOString();
      time.textContent = localTime.format(job.dueAt);
      time.title = time.dateTime;
      const state = document.createElement("span");
      state.className = "schedule-state";
      state.textContent = `${label(job)}${job.late && job.status !== "pending" ? " · queued late" : ""} · #${job.id}`;
      heading.append(time, state);
      if (job.status === "pending") {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.job = String(job.id);
        button.textContent = "Cancel";
        button.setAttribute("aria-label", `Cancel schedule #${job.id}`);
        button.addEventListener("click", async () => {
          if (cancelling || !still(upcoming, opened)) return;
          cancelling = true;
          button.disabled = true;
          listStatus.textContent = "Cancelling…";
          try {
            await api<Schedule>(`${schedulesPath(branch)}/${job.id}`, { method: "DELETE", signal: AbortSignal.timeout(8_000) });
            if (still(upcoming, opened)) await refresh(branch, opened);
          } catch (problem) {
            if (!still(upcoming, opened)) return;
            await refresh(branch, opened);
            if (still(upcoming, opened)) listStatus.textContent = (problem as Error).message;
          } finally {
            if (still(upcoming, opened)) {
              cancelling = false;
              button.disabled = false;
            }
          }
        });
        heading.append(button);
      }
      const text = document.createElement("p");
      text.className = "schedule-text";
      text.textContent = job.content;
      row.append(heading, text);
      return row;
    }));
    if (focused) (list.querySelector<HTMLElement>(`[data-job="${focused}"]`) ?? $("upcoming-close")).focus();
  }

  async function refresh(branch: number, opened: number) {
    const seq = ++request;
    try {
      const { jobs } = await api<{ jobs: Schedule[] }>(schedulesPath(branch), { signal: AbortSignal.timeout(8_000) });
      if (!still(upcoming, opened) || seq !== request) return;
      draw(jobs, branch, opened);
      const text = jobs.length ? "" : "No scheduled prompts in this branch.";
      if (listStatus.textContent !== text) listStatus.textContent = text;
    } catch (problem) {
      if (still(upcoming, opened) && seq === request) listStatus.textContent = `Could not refresh schedules: ${(problem as Error).message}`;
    }
  }
  $("upcoming").addEventListener("click", () => {
    const branch = current();
    if (!branch) return;
    cancelling = false;
    const opened = ++generation;
    rendered = "";
    $("upcoming-branch").textContent = branchLabel(branch);
    listStatus.textContent = "Loading schedules…";
    list.replaceChildren();
    upcoming.showModal();
    void refresh(branch.id, opened);
  });
  setInterval(() => {
    const branch = current();
    if (upcoming.open && branch && !cancelling) void refresh(branch.id, generation);
  }, 5_000);

  return { select() {
    generation++;
    sendDialog.close();
    upcoming.close();
    $("upcoming").toggleAttribute("disabled", !current());
  } };
}
