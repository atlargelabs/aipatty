import type { BranchInfo } from "../branches.ts";

type Branch = Pick<BranchInfo, "id" | "title" | "parent" | "busy"> & { unread: boolean };
interface Row {
  li: HTMLLIElement;
  item: HTMLButtonElement;
  name: HTMLSpanElement;
  ring: HTMLSpanElement;
  toggle: HTMLButtonElement;
  group: HTMLUListElement;
  parent?: Row;
  children: Row[];
  collapsed: boolean;
}

function makeRow(id: number): Row {
  const li = document.createElement("li");
  li.dataset.branch = String(id);
  const row = document.createElement("div");
  row.className = "branch-row";
  const item = document.createElement("button");
  item.type = "button";
  item.className = "branch-item";
  const ring = document.createElement("span");
  ring.className = "branch-ring";
  ring.setAttribute("aria-hidden", "true");
  const name = document.createElement("span");
  name.className = "branch-name";
  item.append(ring, name);
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "branch-toggle";
  const group = document.createElement("ul");
  group.id = `branch-forks-${id}`;
  group.className = "branch-forks";
  toggle.setAttribute("aria-controls", group.id);
  row.append(item, toggle);
  li.append(row, group);
  return { li, item, name, ring, toggle, group, children: [], collapsed: false };
}

function setDisclosure(row: Row) {
  const hideToggle = row.children.length === 0;
  const hideGroup = hideToggle || row.collapsed;
  const expanded = String(!row.collapsed);
  const label = `${row.collapsed ? "Expand" : "Collapse"} forks of ${row.name.textContent}`;
  if (row.toggle.hidden !== hideToggle) row.toggle.hidden = hideToggle;
  if (row.group.hidden !== hideGroup) row.group.hidden = hideGroup;
  if (row.toggle.ariaExpanded !== expanded) row.toggle.ariaExpanded = expanded;
  if (row.toggle.ariaLabel !== label) row.toggle.ariaLabel = label;
}

export function createBranchTree(list: HTMLUListElement, select: (id: number) => void) {
  const forest = list.parentElement!;
  const ns = "http://www.w3.org/2000/svg";
  const edges = document.createElementNS(ns, "svg");
  edges.classList.add("branch-edges");
  edges.setAttribute("aria-hidden", "true");
  edges.setAttribute("focusable", "false");
  const base = document.createElementNS(ns, "path");
  const highlighted = document.createElementNS(ns, "path");
  highlighted.classList.add("branch-lineage");
  edges.append(base, highlighted); // The selected path paints last, over any shared trunk.
  forest.prepend(edges);

  const rows = new Map<number, Row>();
  let roots: Row[] = [];
  let visible: Row[] = [];
  let lineage = new Set<Row>();
  let selected: number | null = null;
  let signature = "";
  let paintPending = false;

  function paint() {
    paintPending = false;
    const box = forest.getBoundingClientRect();
    if (!box.width || !box.height) return; // The phone drawer is closed; ResizeObserver redraws when opened.
    const rings = new Map<Row, { x: number; bottom: number }>();
    const muted: string[] = [];
    const active: string[] = [];
    for (const row of visible) {
      const rect = row.ring.getBoundingClientRect();
      const left = rect.left - box.left;
      const y = rect.top - box.top + rect.height / 2;
      rings.set(row, { x: left + rect.width / 2, bottom: rect.bottom - box.top });
      if (!row.parent) continue;
      const { x, bottom } = rings.get(row.parent)!; // Visible rows are in parent-first order.
      const r = Math.min(5, (left - x) / 2, (y - bottom) / 2);
      (lineage.has(row) ? active : muted).push(`M ${x} ${bottom} V ${y - r} Q ${x} ${y} ${x + r} ${y} H ${left}`);
    }
    for (const [path, parts] of [[base, muted], [highlighted, active]] as const) {
      const d = parts.join(" ");
      if (path.getAttribute("d") !== d) path.setAttribute("d", d);
    }
  }

  function requestPaint() {
    if (paintPending) return;
    paintPending = true;
    requestAnimationFrame(paint);
  }

  // Observe rows as well as the list: e.g. two titles can rewrap without changing the total height.
  const sizes = new ResizeObserver(requestPaint);
  sizes.observe(forest);

  function layout() {
    visible = [];
    let maxDepth = 0;
    function visit(siblings: Row[], depth: number) {
      for (const row of siblings) {
        visible.push(row);
        maxDepth = Math.max(maxDepth, depth);
        if (!row.collapsed) visit(row.children, depth + 1);
      }
    }
    visit(roots, 0);
    forest.style.setProperty("--branch-depth", String(maxDepth));
    requestPaint();
  }

  list.addEventListener("click", event => {
    const button = (event.target as Element).closest("button");
    if (!button) return;
    const id = Number(button.closest("li")?.dataset.branch);
    const row = rows.get(id);
    if (button === row?.item) select(id);
    else if (row && button === row.toggle) {
      row.collapsed = !row.collapsed;
      setDisclosure(row);
      layout();
    }
  });

  return {
    render(branches: readonly Branch[], id: number | null, reveal = false) {
      // Only metadata that the sidebar shows belongs in this key, not streaming usage or model changes.
      const key = JSON.stringify(branches.map(branch => [branch.id, branch.parent?.id, branch.title, branch.busy, branch.unread]));
      const changed = key !== signature;
      if (!changed && id === selected && !reveal) return;
      let moved = false;
      const focused = document.activeElement;
      if (changed) {
        signature = key;
        const ids = new Set(branches.map(branch => branch.id));
        for (const [oldId, row] of rows) {
          if (ids.has(oldId)) continue;
          sizes.unobserve(row.item);
          row.li.remove();
          rows.delete(oldId);
          moved = true;
        }
        roots = [];
        // Make all rows before placing any of them, so order never determines ancestry.
        for (const branch of branches) {
          let row = rows.get(branch.id);
          if (!row) {
            row = makeRow(branch.id);
            rows.set(branch.id, row);
            sizes.observe(row.item);
          }
          row.children = [];
          if (row.name.textContent !== branch.title) row.name.textContent = branch.title;
          row.item.classList.toggle("is-busy", branch.busy);
          row.item.classList.toggle("is-unread", branch.unread);
          const status = `${branch.busy ? ", busy" : ""}${branch.unread ? ", unread" : ""}`;
          const label = status ? branch.title + status : null;
          if (row.item.ariaLabel !== label) row.item.ariaLabel = label;
        }
        for (const branch of branches) {
          const row = rows.get(branch.id)!;
          row.parent = branch.parent ? rows.get(branch.parent.id) : undefined;
          (row.parent?.children ?? roots).push(row);
        }
        function place(group: HTMLUListElement, siblings: Row[]) {
          let next = group.firstElementChild;
          for (const row of siblings) {
            if (row.li === next) next = next.nextElementSibling;
            else {
              group.insertBefore(row.li, next);
              moved = true;
            }
          }
        }
        place(list, roots);
        for (const row of rows.values()) place(row.group, row.children);
      }
      const current = id === null ? undefined : rows.get(id);
      let revealed = false;
      if (reveal) {
        for (let row = current?.parent; row; row = row.parent) {
          if (row.collapsed) revealed = true;
          row.collapsed = false;
        }
      }
      for (const row of rows.values()) {
        const value = row === current ? "page" : null;
        if (row.item.ariaCurrent !== value) row.item.ariaCurrent = value;
        setDisclosure(row);
      }
      if (moved || id !== selected) {
        selected = id;
        lineage = new Set();
        for (let row = current; row; row = row.parent) lineage.add(row);
        requestPaint();
      }
      if (moved || revealed) layout();
      if (focused instanceof HTMLButtonElement && list.contains(focused) && document.activeElement !== focused) {
        focused.focus({ preventScroll: true });
      }
    },
    focus() {
      // Focus the current name, or its nearest visible ancestor if the user has folded it away.
      for (let row = selected === null ? undefined : rows.get(selected); row; row = row.parent) {
        if (visible.includes(row)) { row.item.focus(); return; }
      }
      visible[0]?.item.focus();
    },
  };
}
