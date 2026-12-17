import { drawButtonIcon } from "../web/icons.ts";
import { pagePath, pagesLibraryApi, type PageDetails, type PagesLibrary } from "./shared.ts";

const list = document.getElementById("page-list")!;
const status = document.getElementById("status")!;
let busy = false;

type Direction = "up" | "down";
type Change = { action: "step"; id: string; direction: Direction } | { id: string };

function button(icon: Direction | "trash", label: string, click: (event: MouseEvent) => void) {
  const element = document.createElement("button");
  element.type = "button";
  element.dataset.action = icon;
  drawButtonIcon(element, icon, label);
  element.addEventListener("click", click);
  return element;
}

function draw(pages: PageDetails[]) {
  // Use focus at response time; don't pull it away if the user has since tabbed out of the list.
  const active = document.activeElement as HTMLElement | null;
  const activeRow = list.contains(active) ? active?.closest("li") : null;
  const previousIndex = activeRow ? Array.from(list.children).indexOf(activeRow) : -1;

  const rows = pages.map(({ id, title, mode }, index) => {
    const row = document.createElement("li");
    row.dataset.page = id;
    const link = document.createElement("a");
    link.className = "page-title";
    link.textContent = title;
    link.href = pagePath(id);
    const badge = document.createElement("small");
    badge.className = "page-mode";
    const full = document.createElement("span");
    full.className = "mode-full";
    full.textContent = mode === "interactive" ? "JavaScript" : "Static HTML";
    const short = document.createElement("span");
    short.className = "mode-short";
    short.textContent = mode === "interactive" ? "JS" : "HTML";
    short.setAttribute("aria-hidden", "true");
    badge.append(full, short);
    const actions = document.createElement("div");
    actions.className = "page-actions";
    const step = (direction: Direction) => button(direction, `Move ${title} ${direction}`,
      () => void update({ action: "step", id, direction }));
    const up = step("up");
    const down = step("down");
    up.disabled = index === 0;
    down.disabled = index === pages.length - 1;
    const remove = button("trash", `Delete ${title}`, event => {
      // After a fast DELETE, the next row can be under the second click of the same gesture.
      if (event.detail <= 1) void update({ id });
    });
    remove.classList.add("danger");
    actions.append(up, down, remove);
    row.append(link, badge, actions);
    return row;
  });
  list.replaceChildren(...rows);
  list.hidden = !rows.length;

  if (activeRow) {
    const sameRow = rows.find(row => row.dataset.page === activeRow.dataset.page);
    const sameAction = active?.dataset.action && sameRow?.querySelector<HTMLButtonElement>(`button[data-action="${active.dataset.action}"]:enabled`);
    const nearbyRow = sameRow ?? rows[Math.min(previousIndex, rows.length - 1)];
    // On deletion prefer the nearby title, not another destructive button.
    (sameAction || nearbyRow?.querySelector("a") || status).focus();
  }
}

function setBusy(pending: boolean) {
  busy = pending;
  list.setAttribute("aria-busy", String(pending));
  // Unlike native disabled, this keeps keyboard focus on the action while its request is pending.
  for (const action of list.querySelectorAll("button:enabled")) {
    if (pending) action.setAttribute("aria-disabled", "true");
    else action.removeAttribute("aria-disabled");
  }
}

async function update(change?: Change) {
  if (busy) return;
  setBusy(true);
  if (change) status.textContent = "Saving…";
  try {
    const step = change && "action" in change ? change : undefined;
    const response = await fetch(pagesLibraryApi, change && {
      method: step ? "POST" : "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change),
    });
    const data = await response.json() as PagesLibrary & { error?: string };
    if (!response.ok) throw new Error(data.error || (change ? "Could not update Pages." : "Could not load Pages."));
    const pages = data.sections.flatMap(section => section.pages);
    const count = pages.length === 1 ? "1 page" : `${pages.length} pages`;
    if (step) status.textContent = `Moved page ${step.direction}.`;
    else if (change) status.textContent = pages.length ? `Page deleted. ${count}.` : "Page deleted. No pages left.";
    else status.textContent = pages.length ? count : "No pages yet. Ask aipatty to publish one in chat.";
    draw(pages);
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    setBusy(false);
  }
}

void update();
