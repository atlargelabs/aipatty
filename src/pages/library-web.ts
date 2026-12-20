import { drawButtonIcon } from "../web/icons.ts";
import { pagePath, pagesLibraryApi, type LibraryPage, type PagesLibrary } from "./shared.ts";

const library = document.getElementById("library")!;
const groups = Array.from(library.querySelectorAll(".page-group"));
const status = document.getElementById("status")!;
let busy = false;

type Direction = "up" | "down";
type Change = { action: "step"; id: string; direction: Direction } | { action: "save"; id: string } | { id: string };

function button(icon: Direction | "save" | "trash", label: string, click: (event: MouseEvent) => void) {
  const element = document.createElement("button");
  element.type = "button";
  element.dataset.action = icon;
  drawButtonIcon(element, icon, label);
  element.addEventListener("click", click);
  return element;
}

function pageRow({ id, title, mode, saved }: LibraryPage, index: number, pages: LibraryPage[]) {
  const row = document.createElement("li");
  row.dataset.page = id;
  const link = document.createElement("a");
  link.className = "page-title";
  link.textContent = title;
  link.href = pagePath(id);
  const badge = document.createElement("small");
  badge.className = "page-mode";
  badge.textContent = mode === "interactive" ? "JavaScript" : "Static HTML";
  const actions = document.createElement("div");
  actions.className = "page-actions";
  const step = (direction: Direction) => button(direction, `Move ${title} ${direction}`,
    () => void update({ action: "step", id, direction }));
  const up = step("up");
  const down = step("down");
  up.disabled = index === 0;
  down.disabled = index === pages.length - 1;
  // After a fast move to Saved or DELETE, the next row can be under the second click.
  const once = (change: Change) => (event: MouseEvent) => {
    if (event.detail <= 1) void update(change);
  };
  if (!saved) actions.append(button("save", `Save ${title}`, once({ action: "save", id })));
  const remove = button("trash", `Delete ${title}`, once({ id }));
  remove.classList.add("danger");
  actions.append(up, down, remove);
  row.append(link, badge, actions);
  return row;
}

function draw(pages: LibraryPage[]) {
  // Use focus at response time; don't pull it away if the user has since tabbed out of the list.
  const active = document.activeElement as HTMLElement | null;
  const activeRow = active?.closest<HTMLLIElement>(".page-list li");
  const previousList = activeRow?.parentElement;
  const previousIndex = activeRow && previousList ? Array.from(previousList.children).indexOf(activeRow) : -1;
  const rows = groups.flatMap(group => {
    const list = group.querySelector("ul")!;
    const members = pages.filter(page => Boolean(page.saved) === (group.id === "saved"));
    const rows = members.map(pageRow);
    list.replaceChildren(...rows);
    list.hidden = !rows.length;
    group.querySelector<HTMLParagraphElement>(".empty")!.hidden = !!rows.length;
    return rows;
  });
  library.hidden = false;

  if (activeRow && previousList) {
    const sameRow = rows.find(row => row.dataset.page === activeRow.dataset.page);
    const sameAction = active?.dataset.action && sameRow?.querySelector<HTMLButtonElement>(`button[data-action="${active.dataset.action}"]:enabled`);
    const nearbyRow = sameRow ?? previousList.children[Math.min(previousIndex, previousList.children.length - 1)];
    // After Save use the moved page's title; after deletion use a title in the same group.
    (sameAction || nearbyRow?.querySelector("a") || status).focus();
  }
}

function setBusy(pending: boolean) {
  busy = pending;
  library.setAttribute("aria-busy", String(pending));
  // Unlike native disabled, this keeps keyboard focus on the action while its request is pending.
  for (const action of library.querySelectorAll("button:enabled")) {
    if (pending) action.setAttribute("aria-disabled", "true");
    else action.removeAttribute("aria-disabled");
  }
}

async function update(change?: Change) {
  if (busy) return;
  setBusy(true);
  if (change) status.textContent = "Saving…";
  try {
    const edit = change && "action" in change ? change : undefined;
    const response = await fetch(pagesLibraryApi, change && {
      method: edit ? "POST" : "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change),
    });
    const data = await response.json() as PagesLibrary & { error?: string };
    if (!response.ok) throw new Error(data.error || (change ? "Could not update Pages." : "Could not load Pages."));
    const pages = data.sections.flatMap(section => section.pages);
    const count = pages.length === 1 ? "1 page" : `${pages.length} pages`;
    if (edit?.action === "step") status.textContent = `Moved page ${edit.direction}.`;
    else if (edit?.action === "save") status.textContent = "Page moved to Saved.";
    else if (change) status.textContent = pages.length ? `Page deleted. ${count}.` : "Page deleted. No pages left.";
    else status.textContent = count;
    draw(pages);
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    setBusy(false);
  }
}

void update();
