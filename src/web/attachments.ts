import {
  attachmentHeader, attachmentId, attachmentLimits, attachmentNameHeader, attachmentTimeoutMs, isAttachment, scheduledPromptBytes, scheduleStatuses,
  type Attachment, type Schedule,
} from "./shared.ts";

export function requestId(): string {
  // Unlike randomUUID, getRandomValues works when the interface is reached over an HTTP port forward.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

const headers = { [attachmentHeader]: "1" };
const path = (branch: number) => `/api/conversations/${branch}/attachments`;
const key = (branch: number) => `aipatty.attachment-draft.${branch}`;

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

async function expectOk(response: Response): Promise<Response> {
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `HTTP ${response.status}`);
  return response;
}

export async function downloadAttachment(branch: number, entry: number, file: Attachment): Promise<void> {
  const response = await expectOk(await fetch(`${path(branch)}/${entry}/${file.id}`, { headers }));
  const url = URL.createObjectURL(await response.blob());
  // An opaque download (no direct navigation to the API), triggered only by a user-card control.
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Pending = { name: string; size: number; cancel: AbortController } | Attachment;
type Send = { content: string; requestId: string; attachments?: string[] };
export type ScheduleSend = { content: string; sourceId: string; dueAt: string };
const noScheduleConfirmation = "No save confirmation. Check Upcoming or retry the same draft and time.";

function confirmedSchedule(saved: Schedule, branch: number, sent: ScheduleSend): boolean {
  return !!saved && Number.isSafeInteger(saved.id) && saved.id > 0 && saved.branchId === branch && saved.content === sent.content
    && saved.dueAt === Date.parse(sent.dueAt) && scheduleStatuses.includes(saved.status) && typeof saved.late === "boolean";
}
type Draft = {
  files: Pending[];
  text: string;
  retry?: Send;
  scheduleRetry?: ScheduleSend;
  /** Text written while sending, or kept with files, must not move to another branch. */
  keepText?: boolean;
  revision: number;
  sending?: boolean;
  error?: string;
  unsaved?: boolean;
  restoreFailed?: boolean;
};

type SavedDraft = Pick<Draft, "text" | "retry" | "scheduleRetry" | "keepText"> & { files: Attachment[] };

function restore(id: number): SavedDraft | undefined {
  const raw = sessionStorage.getItem(key(id));
  if (raw === null) return;
  const saved = JSON.parse(raw) as SavedDraft | null;
  if (!saved || typeof saved.text !== "string" || !Array.isArray(saved.files) || !saved.files.every(isAttachment)) {
    throw new Error("Invalid attachment draft");
  }
  const { retry } = saved;
  if (retry !== undefined && (!retry || typeof retry.content !== "string" || typeof retry.requestId !== "string"
    || !Array.isArray(retry.attachments) || !retry.attachments.every(id => typeof id === "string" && attachmentId.test(id)))) {
    throw new Error("Invalid attachment retry");
  }
  const schedule = saved.scheduleRetry;
  if (schedule !== undefined && (!schedule || typeof schedule.content !== "string"
    || typeof schedule.sourceId !== "string" || typeof schedule.dueAt !== "string")) throw new Error("Invalid schedule retry");
  return saved;
}

function ready(files: Pending[]): Attachment[] {
  return files.filter(file => "id" in file);
}

/** Own the picker, per-branch drafts, and the snapshot sent now or scheduled. */
export function attachmentComposer({ input, picker, attach, send, later, chips, status, reflow, post, schedule }: {
  input: HTMLTextAreaElement;
  picker: HTMLInputElement;
  attach: HTMLButtonElement;
  send: HTMLButtonElement;
  later: HTMLButtonElement;
  chips: HTMLElement;
  status: HTMLElement;
  reflow: (draw: () => void) => void;
  post: (branch: number, value: Send, signal?: AbortSignal) => Promise<unknown>;
  schedule: (branch: number, value: ScheduleSend) => Promise<Schedule>;
}) {
  const drafts = new Map<number, Draft>();
  let branch: number | null = null;
  let pickedFor: { id: number; draft: Draft } | undefined;

  function forBranch(id: number): Draft {
    let draft = drafts.get(id);
    if (draft) return draft;
    let saved: SavedDraft | undefined;
    let restoreFailed = false;
    try { saved = restore(id); } catch { restoreFailed = true; }
    draft = {
      files: saved?.files ?? [], text: saved?.text ?? "", retry: saved?.retry, scheduleRetry: saved?.scheduleRetry,
      keepText: saved?.keepText === true, revision: 0, restoreFailed,
    };
    drafts.set(id, draft);
    return draft;
  }

  function save(id: number, draft: Draft) {
    if (drafts.get(id) !== draft) return; // An archive discarded this generation of the draft.
    const files = ready(draft.files);
    const hasDraft = !!(files.length || (draft.keepText && draft.text));
    let unsaved = false;
    try {
      if (hasDraft) sessionStorage.setItem(key(id), JSON.stringify({
        files, text: draft.text, retry: draft.retry, scheduleRetry: draft.scheduleRetry, keepText: draft.keepText,
      }));
      else if (!draft.restoreFailed) sessionStorage.removeItem(key(id));
    } catch { unsaved = hasDraft; }
    const restored = hasDraft && !unsaved && draft.restoreFailed;
    const changed = draft.unsaved !== unsaved || restored;
    draft.unsaved = unsaved;
    if (restored) draft.restoreFailed = false;
    if (changed && branch === id) reflow(() => showStatus(draft));
  }

  function showStatus(draft?: Draft) {
    const notice = [draft?.error,
      draft?.unsaved && "This tab could not save the draft. Keep it open to avoid losing the draft or its retry ID.",
      draft?.restoreFailed && "This tab could not restore its saved draft. Check the transcript or Upcoming before retrying.",
    ].filter(Boolean).join("\n");
    if (status.textContent !== notice) status.textContent = notice;
    status.hidden = !notice;
  }

  function render() {
    const draft = branch === null ? undefined : forBranch(branch);
    const files = draft?.files ?? [];
    attach.disabled = later.disabled = !draft || !!draft.sending;
    send.disabled = !draft || !!draft.sending || files.some(file => "cancel" in file);
    reflow(() => {
      // Keep the actual Remove buttons across other files finishing, so a click or keyboard focus isn't lost.
      for (const item of [...chips.children]) {
        if (!files.some(file => chipNodes.get(file) === item)) item.remove();
      }
      files.forEach((file, at) => {
        let item = chipNodes.get(file);
        if (!item) {
          const id = branch!;
          item = document.createElement("li");
          const label = document.createElement("span");
          label.textContent = `${file.name} · ${fileSize(file.size)}${"cancel" in file ? " · Uploading…" : ""}`;
          const remove = document.createElement("button");
          remove.type = "button";
          remove.textContent = "×";
          remove.title = `Remove ${file.name}`;
          remove.setAttribute("aria-label", remove.title);
          remove.addEventListener("click", () => {
            const draft = forBranch(id);
            if (draft.sending) return;
            draft.files = draft.files.filter(candidate => candidate !== file);
            draft.retry = undefined;
            draft.error = undefined;
            if (branch === id) draft.text = input.value;
            save(id, draft);
            render();
            if (branch === id) attach.focus({ preventScroll: true });
            if ("cancel" in file) file.cancel.abort();
            else void discardFile(id, file).catch(() => {
              draft.error = "File removed from this draft. It could not be deleted now and will expire on the host.";
              if (branch === id) render();
            });
          });
          item.append(label, remove);
          chipNodes.set(file, item);
        }
        item.querySelector("button")!.disabled = !!draft?.sending;
        if (chips.children[at] !== item) chips.insertBefore(item, chips.children[at] ?? null);
      });
      chips.hidden = !files.length;
      showStatus(draft);
    });
  }
  const chipNodes = new WeakMap<Pending, HTMLLIElement>();

  async function discardFile(id: number, file: Attachment) {
    await expectOk(await fetch(`${path(id)}/${file.id}`, { method: "DELETE", headers }));
  }

  async function stage(id: number, draft: Draft, file: File, pending: Pending & { cancel: AbortController }) {
    const { signal } = pending.cancel;
    const timer = setTimeout(() => pending.cancel.abort(), attachmentTimeoutMs + 2_000);
    try {
      let response: Response;
      try {
        response = await fetch(path(id), { method: "POST", body: file, signal, headers: {
          ...headers, "Content-Type": "application/octet-stream", [attachmentNameHeader]: encodeURIComponent(file.name),
        } });
      } catch {
        throw new Error("Upload did not finish. Select the file again to retry.");
      }
      const uploaded: Attachment = await (await expectOk(response)).json();
      const index = draft.files.indexOf(pending);
      if (index < 0 || drafts.get(id) !== draft) {
        // A discard that raced the response still cleans up the token if it reached us.
        await discardFile(id, uploaded);
        return;
      }
      draft.files[index] = uploaded;
      save(id, draft);
    } catch (error) {
      if (draft.files.includes(pending) && drafts.get(id) === draft) {
        draft.files = draft.files.filter(candidate => candidate !== pending);
        draft.error = `${file.name}: ${error instanceof Error ? error.message : "Upload failed"}`;
        save(id, draft);
      }
    } finally {
      clearTimeout(timer);
      if (branch === id) render();
    }
  }

  attach.addEventListener("click", () => {
    if (branch === null || pickedFor) return;
    const draft = forBranch(branch);
    draft.text = input.value;
    pickedFor = { id: branch, draft };
    picker.value = ""; // Selecting the same file again must fire change.
    picker.click();
  });
  picker.addEventListener("cancel", () => { pickedFor = undefined; });
  picker.addEventListener("change", () => {
    const target = pickedFor;
    pickedFor = undefined;
    if (!target) return;
    const { id, draft } = target;
    if (drafts.get(id) !== draft || draft.sending) return;
    if (branch === id) draft.text = input.value;
    draft.error = undefined;
    const { fileBytes, messageBytes, messageFiles } = attachmentLimits;
    let size = draft.files.reduce((sum, file) => sum + file.size, 0);
    for (const file of picker.files ?? []) {
      if (file.size > fileBytes) { draft.error = `${file.name} is over the 16 MiB per-file limit.`; continue; }
      if (draft.files.length >= messageFiles || size + file.size > messageBytes) {
        draft.error = `Attach at most ${messageFiles} files and 48 MiB per message.`;
        break;
      }
      size += file.size;
      const pending = { name: file.name, size: file.size, cancel: new AbortController() };
      draft.files.push(pending);
      void stage(id, draft, file, pending);
    }
    if (branch === id) render();
  });
  input.addEventListener("input", () => {
    if (branch === null) return;
    const draft = forBranch(branch);
    draft.revision++;
    draft.text = input.value;
    save(branch, draft);
  });

  return {
    hasScopedDraft(id: number) {
      const draft = forBranch(id);
      return !!(draft.files.length || draft.keepText);
    },
    select(id: number) {
      if (id === branch) return;
      const previous = branch === null ? undefined : forBranch(branch);
      const next = forBranch(id);
      // Preserve the movable text-only draft between ordinary branches. A draft with files (or new text written
      // while it was sending) stays on its branch; save any displaced text when opening one of those drafts.
      const nextScoped = next.files.length || next.keepText;
      if (previous) previous.text = input.value; // Also remember it until an in-flight Archive finishes.
      if (previous && (previous.files.length || previous.keepText || nextScoped)) {
        previous.keepText = !!previous.text;
        save(branch!, previous);
        input.value = nextScoped ? next.text : "";
      } else if (nextScoped) input.value = next.text;
      branch = id;
      render();
    },
    discard(id: number) {
      const draft = forBranch(id);
      const text = branch === id ? input.value : draft.text;
      const hadFiles = draft.files.length > 0;
      for (const file of draft.files) {
        if ("cancel" in file) file.cancel.abort();
        else if (!draft.sending) void discardFile(id, file).catch(() => {}); // Archive also reaps unadmitted files server-side.
      }
      draft.files = [];
      draft.keepText = false;
      draft.restoreFailed = false;
      save(id, draft);
      drafts.delete(id);
      if (branch === id) {
        branch = null; // The next selection can keep the textarea, but never save it under the archived ID.
        render();
      }
      return { hadFiles, text };
    },
    scheduleDraft() {
      if (branch === null) throw new Error("Select a destination branch first");
      const id = branch;
      const draft = forBranch(id);
      const content = input.value;
      const revision = draft.revision;
      function check() {
        if (branch !== id || drafts.get(id) !== draft || draft.revision !== revision || input.value !== content) {
          throw new Error("The destination or draft changed. Reopen Send later to schedule it.");
        }
        if (draft.sending) throw new Error("Wait for the current send to finish");
        if (draft.restoreFailed) throw new Error("This tab could not restore its saved draft. Open the branch in a new tab to schedule text without changing that draft.");
        if (draft.files.length || pickedFor?.draft === draft) {
          throw new Error("Send later is text only. Remove any draft attachments first; unsent files are not scheduled.");
        }
        if (!content.trim()) throw new Error("Write a text prompt to send later");
        if (new TextEncoder().encode(content).length > scheduledPromptBytes) throw new Error("This draft is too long to schedule (8 KiB maximum)");
      }
      check();
      return {
        content,
        retryAt: draft.scheduleRetry?.content === content ? draft.scheduleRetry.dueAt : undefined,
        async submit(dueAt: string) {
          check();
          const retry = draft.scheduleRetry;
          const value = retry?.content === content && retry.dueAt === dueAt
            ? retry : { content, sourceId: requestId(), dueAt };
          draft.sending = true;
          draft.keepText = true; // Do not carry a sending or retryable draft across branches.
          draft.text = content;
          draft.scheduleRetry = value;
          draft.error = undefined;
          save(id, draft);
          render();
          try {
            const saved = await schedule(id, value);
            if (!confirmedSchedule(saved, id, value)) throw new TypeError("Missing or invalid schedule receipt");
            draft.scheduleRetry = undefined;
            if (revision === draft.revision && draft.text === content) {
              draft.text = "";
              if (branch === id && drafts.get(id) === draft && input.value === content) input.value = "";
            }
            draft.keepText = !!draft.text;
            return saved;
          } catch (error) {
            draft.error = error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")
              ? noScheduleConfirmation : (error as Error).message;
            throw new Error(draft.error, { cause: error });
          } finally {
            draft.sending = false;
            save(id, draft);
            if (branch === id) render();
          }
        },
      };
    },
    async submit() {
      const id = branch;
      if (id === null || send.disabled) return;
      const draft = forBranch(id);
      const files = ready(draft.files).map(file => file.id);
      const content = input.value;
      if (!content.trim() && !files.length) return;
      const revision = draft.revision;
      const retry = draft.retry;
      const value = retry && retry.content === content && retry.attachments?.join() === files.join()
        ? retry : { content, requestId: requestId(), ...(files.length && { attachments: files }) };
      draft.sending = true;
      draft.error = undefined;
      draft.text = content;
      draft.retry = files.length ? value : undefined;
      save(id, draft); // If the response is lost or the tab reloads, the same payload retries the same request ID.
      render();
      try {
        await post(id, value, files.length ? AbortSignal.timeout(attachmentTimeoutMs) : undefined);
        draft.files = [];
        draft.retry = undefined;
        if (revision === draft.revision && draft.text === content) {
          draft.text = "";
          if (branch === id && drafts.get(id) === draft && input.value === content) input.value = "";
        }
        draft.keepText = !!draft.text && (files.length > 0 || draft.keepText);
      } catch (error) {
        draft.error = error instanceof DOMException && error.name === "TimeoutError"
          ? "No send confirmation. Send the unchanged draft again to retry safely."
          : error instanceof Error ? error.message : "Send failed";
      } finally {
        draft.sending = false;
        save(id, draft);
        if (branch === id) render();
      }
    },
  };
}
