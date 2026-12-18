import type { BranchInfo } from "../branches.ts";
import type { OperatorRoute } from "./shared.ts";

type Address = { kind: "id" | "title" | "partial"; value: string; end: number; quoted?: boolean };

/** Only a column-one @ in the browser composer is special. An address ends at EOL or whitespace. */
export function mentionAddress(text: string): Address | undefined {
  if (!text.startsWith("@")) return;
  if (text[1] !== '"') {
    const value = /^@([^\s]*)/.exec(text)![1];
    // Leave email-like handles alone, but never turn a malformed branch address into a local send.
    if (/^[^@]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u.test(value)) return;
    const kind = /^\d+$/.test(value) ? "id" : value && !value.includes("@") ? "title" : "partial";
    return { kind, value, end: value.length + 1 };
  }
  let value = "";
  for (let end = 2; end < text.length; end++) {
    const char = text[end];
    if (char === '\n' || char === '\r') return { kind: "partial", value, end, quoted: true };
    if (char === '"') {
      if (!text[end + 1] || /\s/.test(text[end + 1])) return { kind: "title", value, end: end + 1, quoted: true };
      return { kind: "partial", value, end: end + 1, quoted: true };
    }
    if (char === "\\") {
      const next = text[end + 1];
      if (next !== '"' && next !== "\\") return { kind: "partial", value, end: end + 1, quoted: true };
      value += next;
      end++;
    } else value += char;
  }
  return { kind: "partial", value, end: text.length, quoted: true };
}

export type MentionBranch = Pick<BranchInfo, "id" | "title" | "role" | "archived" | "modelStatus">;
const active = (branch: MentionBranch) => !branch.archived;
const numericId = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;

function matchesAddress(address: Address, branches: readonly MentionBranch[]) {
  const id = address.kind === "id" ? numericId(address.value) : undefined;
  return branches.filter(branch => active(branch) && (address.kind === "id" ? branch.id === id
    : address.kind === "title" && branch.title === address.value));
}

const literalHelp = "Type \\@ to send a literal leading @ here.";
const attachmentHelp = "Mentions are text-only. Remove attachments to send to another branch, or type \\@ to send here with files.";
const branchLabel = (branch: MentionBranch) => `${branch.title} · #${branch.id}`;

type Resolution = { plain: string } | { problem: string } | { target: MentionBranch; content: string; expectedTitle?: string };

export function resolveMention(text: string, source: number, branches: readonly MentionBranch[]): Resolution {
  const address = mentionAddress(text);
  if (!address) return { plain: text.startsWith("\\@") ? text.slice(1) : text };
  const matches = matchesAddress(address, branches);
  if (matches.length > 1) return { problem: "That branch title is ambiguous. Choose a row or use its numeric ID." } as const;
  const [target] = matches;
  if (!target) return { problem: address.kind === "id" && numericId(address.value) !== undefined
    ? `Branch #${address.value} is unavailable (missing or archived). Choose another branch.`
    : `No exact branch address. Choose a row, use @ID, or quote a title with spaces. ${literalHelp}` } as const;
  if (target.id === source) return { problem: `Branch #${source} is already open here. Remove the address to send here.` } as const;
  if (target.modelStatus === "unavailable") return { problem: `${branchLabel(target)} has no available model. Choose another branch or set its model.` } as const;
  // Consume the first separator only, so line breaks and whitespace in the actual message survive.
  return { target, content: text.slice(address.end + 1), ...(address.kind === "title" && { expectedTitle: address.value }) } as const;
}

function choices(text: string, caret: number, source: number, branches: readonly MentionBranch[]) {
  const address = mentionAddress(text);
  if (!address || caret < 1) return;
  let { end, value } = address;
  const exact = matchesAddress(address, branches);
  // Allow bare multi-word search only when the leading token is not already an exact address, and only on its
  // first line. A numeric address or a closed quote always ends the search at the token, even if unresolved.
  if (!address.quoted && address.kind === "title" && !exact.length && caret > end) {
    const lineEnd = text.search(/[\r\n]/);
    end = lineEnd < 0 ? text.length : lineEnd;
    if (caret !== end) return;
    value = text.slice(1, end).trimEnd();
  }
  if (caret > end) return;
  // A complete available address with a body doesn't need a popup unless it is ambiguous.
  if (exact.length === 1 && end < text.length && exact[0].id !== source) return;
  const query = value.toLowerCase();
  const rows = branches.filter(branch => active(branch) && branch.id !== source
    && (address.kind === "id" ? String(branch.id).startsWith(query) : branch.title.toLowerCase().includes(query)))
    .sort((a, b) => Number(exact.includes(b)) - Number(exact.includes(a)) || a.title.localeCompare(b.title) || a.id - b.id)
    .slice(0, 30);
  return { end, rows };
}

/** Keep focus in the multiline textbox; the highlighted listbox row is an active descendant, not a Tab stop. */
export function mentionComposer({ input, list, status, send, branches, reflow }: {
  input: HTMLTextAreaElement; list: HTMLElement; status: HTMLElement; send: HTMLButtonElement;
  branches: () => readonly MentionBranch[]; reflow: (draw: () => void) => void;
}) {
  let source: number | null = null;
  let files = false;
  let retry: OperatorRoute | undefined;
  let localRetryText: string | undefined;
  let sending = false;
  let escaped: string | undefined;
  let lastText: string | undefined;
  let rows: MentionBranch[] = [];
  let end = 0;
  let highlight = 0;
  let drawn = "[]";
  function mark(scroll = false) {
    for (const [index, row] of [...list.children].entries()) {
      const selected = String(index === highlight);
      if (row.getAttribute("aria-selected") !== selected) row.setAttribute("aria-selected", selected);
    }
    const row = list.children[highlight];
    if (!list.hidden && row) {
      if (input.getAttribute("aria-activedescendant") !== row.id) input.setAttribute("aria-activedescendant", row.id);
    } else if (input.hasAttribute("aria-activedescendant")) input.removeAttribute("aria-activedescendant");
    if (scroll && !list.hidden) row?.scrollIntoView({ block: "nearest" });
  }
  function draw() {
    const text = input.value;
    const catalog = branches();
    const localRetry = text === localRetryText;
    const result = source === null || localRetry ? undefined : resolveMention(text, source, catalog);
    const retryDestination = retry?.destination;
    const target = retryDestination !== undefined ? catalog.find(branch => branch.id === retryDestination)
      : result && "target" in result ? result.target : undefined;
    const label = target ? branchLabel(target) : retry ? `branch #${retry.destination}` : undefined;
    const action = retry ? sending ? "Sending to " : "Retry send to " : "Send to ";
    const routeLabel = label ? action + label : localRetry && mentionAddress(text) ? "Retry saved send in this branch" : "";
    const problem = !retry && result && !("plain" in result) && (files ? attachmentHelp : "problem" in result && result.problem);
    const next = source !== null && !retry && !localRetry && document.activeElement === input && escaped !== text
      && input.selectionStart === input.selectionEnd ? choices(text, input.selectionStart, source, catalog) : undefined;
    const choosing = !!next?.rows.length && !label && !files;
    const guidance = choosing ? "Choose a branch with Tab, click, or tap." : problem;
    const message = [routeLabel, guidance].filter(Boolean).join(" — ");
    const previous = lastText === text ? rows[highlight]?.id : undefined;
    lastText = text;
    end = next?.end ?? 0;
    rows = next?.rows ?? [];
    highlight = Math.max(0, rows.findIndex(row => row.id === previous));
    const key = JSON.stringify(rows.map(({ id, title, role }) => [id, title, role]));
    const changed = status.textContent !== message || list.hidden !== (rows.length === 0) || key !== drawn;
    if (changed) reflow(() => {
      if (status.textContent !== message) status.textContent = message;
      status.hidden = !message;
      status.classList.toggle("mention-problem", !!problem && !choosing);
      if (key !== drawn) {
        drawn = key;
        list.replaceChildren(...rows.map(branch => {
          const row = document.createElement("li");
          row.id = `mention-branch-${branch.id}`;
          row.dataset.branch = String(branch.id);
          row.setAttribute("role", "option");
          const title = document.createElement("bdi");
          title.textContent = branch.title;
          const id = document.createElement("span");
          id.textContent = `#${branch.id}`;
          row.append(title, id);
          if (branch.role) {
            const role = document.createElement("bdi");
            role.className = "mention-role";
            role.textContent = branch.role;
            row.append(role);
          }
          return row;
        }));
      }
      list.hidden = !rows.length;
    });
    const sendName = routeLabel || (problem ? "Send branch mention" : "Send");
    if (send.ariaLabel !== sendName) send.ariaLabel = sendName;
    if (send.title !== sendName) send.title = sendName;
    mark();
  }
  function accept(id: number) {
    if (!rows.some(row => row.id === id)) return;
    const token = `@${id}`;
    const suffix = input.value.slice(end);
    // Keep the original delimiter and body if there was one. Canonical text is the recovered draft too.
    const caret = token.length + 1;
    input.value = token + (/^\s/.test(suffix) ? suffix : " " + suffix);
    escaped = input.value;
    input.focus({ preventScroll: true });
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  list.addEventListener("pointerdown", event => { if (event.isPrimary && event.button === 0) event.preventDefault(); });
  list.addEventListener("click", event => {
    const row = (event.target as Element).closest<HTMLElement>("[data-branch]");
    if (row) accept(Number(row.dataset.branch));
  });
  input.addEventListener("focus", draw);
  input.addEventListener("blur", draw);
  input.addEventListener("selectionchange", draw);
  input.addEventListener("input", () => {
    if (escaped !== input.value) escaped = undefined;
    draw();
  });
  input.addEventListener("keydown", event => {
    if (list.hidden || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      escaped = input.value;
      draw();
    } else if (event.key === "Tab" && !event.shiftKey) {
      if (!event.repeat) accept(rows[highlight].id);
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
      highlight = (highlight + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      mark(true);
    } else return;
    event.preventDefault();
  });
  return {
    draw,
    update(id: number | null, hasFiles: boolean, pending: OperatorRoute | undefined, inFlight: boolean, savedLocalText?: string) {
      if (source !== id) escaped = undefined;
      source = id;
      files = hasFiles;
      retry = pending;
      localRetryText = savedLocalText;
      sending = inFlight;
      draw();
    },
    prepare(text: string, id: number, hasFiles: boolean): Resolution {
      const result = resolveMention(text, id, branches());
      if (hasFiles && !("plain" in result)) return { problem: attachmentHelp };
      if ("target" in result && !result.content.trim()) return { problem: "Write a message after the branch address before sending." };
      return result;
    },
  };
}
