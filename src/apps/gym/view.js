// Shared by workout logging and analytics. Match SQLite NOCASE (ASCII only).
export const foldName = name => name.replace(/[A-Z]/g, letter => letter.toLowerCase());

export function initNavigation() {
  const branch = new URLSearchParams(location.search).get("branch");
  if (!/^[1-9]\d*$/.test(branch ?? "") || !Number.isSafeInteger(Number(branch))) return;
  const back = document.getElementById("chat-link");
  back.href = "/#" + branch;
  back.hidden = false;
  for (const link of document.querySelectorAll(".gym-nav a:not(#chat-link)")) link.href = link.pathname + "?branch=" + branch;
}

export function today() {
  const now = new Date();
  return new Date(+now - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

export function node(tag, text) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

export function measurementLine(set) {
  return " · " + set.duration + " " + set.durationUnit
    + (set.extraReps == null ? "" : " · " + set.extraReps + " reps")
    + (set.load == null ? "" : " · " + set.load + " " + set.loadUnit + (set.load === 0 ? " (bodyweight)" : ""));
}
export const setLine = set => set.exercise + measurementLine(set);
export const startsExerciseBlock = (sets, i) => i === 0 || foldName(sets[i - 1].exercise) !== foldName(sets[i].exercise);

export function renderSets(list, sets, renderRow = set => node("li", setLine(set))) {
  list.replaceChildren(...sets.map((set, i) => {
    const startsBlock = startsExerciseBlock(sets, i);
    const row = renderRow(set, i, startsBlock);
    if (i > 0 && startsBlock) row.classList.add("exercise-break");
    return row;
  }));
}
export function renderGroupedSets(list, sets, headingTag, withActions = line => line) {
  renderSets(list, sets, (set, i, startsBlock) => {
    const row = node("li");
    if (startsBlock) {
      const heading = node(headingTag, set.exercise);
      heading.className = "gym-exercise-heading";
      row.append(heading);
    }
    const line = node("div", measurementLine(set));
    line.className = "gym-measurement";
    row.append(withActions(line, set, i));
    return row;
  });
}
export function setList(sets, headingTag = "h4") {
  const list = node("ol");
  list.className = "gym-set-list";
  list.setAttribute("role", "list");
  renderGroupedSets(list, sets, headingTag);
  return list;
}

export async function api(path, method = "GET", body) {
  const response = await fetch("/apps/gym/api/" + path, {
    method, signal: AbortSignal.timeout(8_000),
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? "Gym request failed (" + response.status + ").");
  return value;
}
