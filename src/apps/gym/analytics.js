import { api, foldName, initNavigation, node, setList, today } from "./view.js";

const $ = id => document.getElementById(id);
const dates = $("calendar-days");
const monthTitle = $("calendar-month");
const monthStatus = $("calendar-status");
const dayStatus = $("day-status");
const dayWorkouts = $("day-workouts");
const previous = $("previous-month");
const next = $("next-month");
const exercise = $("history-exercise");
const unit = $("history-unit");
const chart = $("history-chart");
const historyStatus = $("history-status");
const estimateStatus = $("history-estimate");
const weightButton = $("history-weight");
const volumeButton = $("history-volume");
const get = (resource, params) => api("analytics/" + resource + (params ? "?" + new URLSearchParams(params) : ""));

// UTC here is just a coordinate system for date-only strings, never a zone conversion.
const calendarDate = iso => new Date(iso + "T00:00:00Z");
const monthFormat = new Intl.DateTimeFormat("en", { timeZone: "UTC", month: "long", year: "numeric" });
const dayFormat = new Intl.DateTimeFormat("en", { timeZone: "UTC", dateStyle: "full" });
const showDay = iso => dayFormat.format(calendarDate(iso));
const chartNumber = new Intl.NumberFormat("en", { maximumSignificantDigits: 12 });
const axisNumber = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 4 });
const roundedEstimate = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const smallEstimate = new Intl.NumberFormat("en", { maximumSignificantDigits: 2 });
const measurement = (value, format) => value < 0.001 ? value.toExponential(2) : format.format(value);

let anchor = today();
let selected = anchor, month = anchor.slice(0, 7), dayButtons = [];
let monthRevision = 0, dayRevision = 0, historyRevision = 0;
let metric = "weight", preferredUnit, history = [];

function updateAnchor() {
  const localDate = today();
  if (localDate === anchor) return false;
  anchor = localDate;
  dates.querySelector('[aria-current="date"]')?.removeAttribute("aria-current");
  dayButtons.find(button => button.dataset.date === anchor)?.setAttribute("aria-current", "date");
  return true;
}
function showSelection() {
  for (const button of dayButtons) {
    const isSelected = button.dataset.date === selected;
    button.tabIndex = isSelected ? 0 : -1;
    button.setAttribute("aria-pressed", isSelected);
  }
}
function renderMonth() {
  monthTitle.textContent = monthFormat.format(calendarDate(month + "-01"));
  previous.disabled = month === "0001-01";
  next.disabled = month === "9999-12";
  dates.replaceChildren();
  dayButtons = [];
  const cursor = calendarDate(month + "-01");
  for (let i = 0; i < (cursor.getUTCDay() + 6) % 7; i++) {
    const spacer = node("span");
    spacer.setAttribute("aria-hidden", "true");
    dates.append(spacer);
  }
  for (let day = 1; cursor.toISOString().startsWith(month + "-"); cursor.setUTCDate(++day)) {
    const date = cursor.toISOString().slice(0, 10);
    const button = node("button");
    button.type = "button";
    button.dataset.date = date;
    button.setAttribute("aria-label", showDay(date));
    if (date === anchor) button.setAttribute("aria-current", "date");
    const badge = node("span", "✓");
    badge.className = "logged-badge";
    badge.hidden = true;
    badge.setAttribute("aria-hidden", "true");
    button.append(node("span", day), badge);
    button.addEventListener("click", () => selectDay(date));
    dates.append(button);
    dayButtons.push(button);
  }
  showSelection();
}
async function loadMonth() {
  const revision = ++monthRevision;
  renderMonth();
  monthStatus.textContent = "Loading calendar…";
  try {
    const logged = new Set(await get("month", { month }));
    if (revision !== monthRevision) return;
    for (const button of dayButtons) {
      const date = button.dataset.date;
      if (!logged.has(date)) continue;
      button.classList.add("logged");
      button.lastElementChild.hidden = false;
      button.setAttribute("aria-label", showDay(date) + ", workout logged");
    }
    monthStatus.textContent = logged.size ? "" : "No workouts logged this month.";
  } catch {
    if (revision === monthRevision) monthStatus.textContent = "Could not mark workout days. Reload Analytics to retry.";
  }
}
async function loadDay() {
  const revision = ++dayRevision;
  $("selected-date").textContent = showDay(selected);
  dayWorkouts.replaceChildren();
  dayStatus.textContent = "Loading workouts…";
  try {
    const workouts = await get("day", { date: selected });
    if (revision !== dayRevision) return;
    dayStatus.textContent = workouts.length ? `${workouts.length} ${workouts.length === 1 ? "workout" : "workouts"} logged.` : "No workouts logged on this date.";
    for (const [index, workout] of workouts.entries()) {
      const card = node("article");
      card.append(node("h4", "Workout " + (index + 1)), setList(workout.sets, "h5"));
      dayWorkouts.append(card);
    }
  } catch {
    if (revision === dayRevision) dayStatus.textContent = "Could not load workouts for this date. Select it again to retry.";
  }
}
function selectDay(date) {
  selected = date;
  showSelection();
  void loadDay();
}
function stepMonth(offset) {
  const first = calendarDate(month + "-01");
  first.setUTCMonth(first.getUTCMonth() + offset);
  month = first.toISOString().slice(0, 7);
  selected = month === anchor.slice(0, 7) ? anchor : month + "-01";
  void loadMonth();
  void loadDay();
}
previous.addEventListener("click", () => stepMonth(-1));
next.addEventListener("click", () => stepMonth(1));
dates.addEventListener("keydown", event => {
  const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
  if (!Object.hasOwn(offsets, event.key) || !dayButtons.includes(event.target)) return;
  event.preventDefault();
  const button = dayButtons[dayButtons.indexOf(event.target) + offsets[event.key]];
  if (button) {
    selectDay(button.dataset.date);
    button.focus();
  }
});

function svg(tag, attrs) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
  return element;
}
function buildPlot(points) {
  const first = points[0].date, last = points.at(-1).date;
  const start = +calendarDate(first), span = +calendarDate(last) - start;
  let min = points[0][metric], max = min;
  for (const point of points) {
    min = Math.min(min, point[metric]);
    max = Math.max(max, point[metric]);
  }
  const coords = points.map(point => [
    span ? 6 + 468 * (+calendarDate(point.date) - start) / span : 240,
    max > min ? 130 - 120 * (point[metric] - min) / (max - min) : 70,
  ]);
  const graphic = svg("svg", { viewBox: "0 0 480 140", preserveAspectRatio: "none", "aria-hidden": "true" });
  if (points.length > 1) graphic.append(svg("polyline", { points: coords.map(pair => pair.join(",")).join(" ") }));
  // Non-scaling, round point markers stay legible when the plot is narrow.
  graphic.append(svg("path", { d: coords.map(([x, y]) => `M${x} ${y}h.01`).join(" ") }));
  const scale = node("div");
  scale.className = "chart-scale";
  const axisLabels = min === max ? [max] : [max, min];
  let values = axisLabels.map(value => measurement(value, axisNumber));
  if (values.length === 2 && values[0] === values[1]) values = axisLabels.map(String);
  scale.append(...values.map(value => node("span", value)));
  const labels = node("div");
  labels.className = "chart-dates";
  labels.append(node("span", first));
  if (last !== first) labels.append(node("span", last));
  const plot = node("div");
  plot.className = "chart-plot";
  plot.setAttribute("aria-hidden", "true");
  plot.append(scale, graphic, labels);
  return plot;
}
function buildDataTable(points, label) {
  const data = node("details");
  const table = node("table");
  const heading = table.createTHead().insertRow();
  for (const text of ["Date", label]) {
    const cell = node("th", text);
    cell.scope = "col";
    heading.append(cell);
  }
  const body = table.createTBody();
  for (const point of points) {
    const row = body.insertRow();
    row.insertCell().textContent = point.date;
    row.insertCell().textContent = measurement(point[metric], chartNumber);
  }
  data.append(node("summary", "View chart data"), table);
  return data;
}
function renderChart(series) {
  chart.replaceChildren();
  const points = series.points.filter(point => point[metric] !== null);
  if (!points.length) {
    historyStatus.textContent = "No weighted rep sets to plot for " + series.unit + ".";
    return;
  }
  historyStatus.textContent = "";
  const label = metric === "weight" ? `Weight (${series.unit})` : `Volume (${series.unit} × reps)`;
  const figure = node("figure");
  figure.append(node("figcaption", label), buildPlot(points), buildDataTable(points, label));
  chart.append(figure);
}
function renderSeries() {
  const series = history.find(item => item.unit === unit.value);
  renderChart(series);
  if (!series.estimate) {
    estimateStatus.textContent = `No weighted rep sets in ${series.unit} in the past 30 days.`;
    return;
  }
  const { value, load, reps, date } = series.estimate;
  const result = measurement(value, value < 0.05 ? smallEstimate : roundedEstimate);
  const source = `From ${reps} ${reps === 1 ? "rep" : "reps"} at ${load} ${series.unit} on ${date}.`;
  estimateStatus.replaceChildren(node("strong", result + " " + series.unit), " ", node("span", source));
}
function clearHistory(message, estimate) {
  history = [];
  $("history-controls").hidden = $("metric-help").hidden = true;
  chart.replaceChildren();
  historyStatus.textContent = message;
  estimateStatus.textContent = estimate;
}
async function loadHistory() {
  updateAnchor();
  const revision = ++historyRevision;
  clearHistory("Loading exercise history…", "Loading estimate…");
  try {
    const series = await get("history", { exercise: exercise.value, today: anchor });
    if (revision !== historyRevision) return;
    if (!series.length) {
      clearHistory("No positive loads recorded for this exercise.", "No estimate without a weighted rep set.");
      return;
    }
    history = series;
    unit.replaceChildren(...history.map(item => new Option(item.unit)));
    if (history.some(item => item.unit === preferredUnit)) unit.value = preferredUnit;
    unit.disabled = history.length === 1;
    $("history-controls").hidden = $("metric-help").hidden = false;
    renderSeries();
  } catch {
    if (revision === historyRevision) clearHistory("Could not load exercise history. Reload Analytics to retry.", "Estimate unavailable.");
  }
}
async function loadExercises() {
  const revision = ++historyRevision;
  const remembered = exercise.value;
  exercise.disabled = true;
  exercise.replaceChildren();
  clearHistory("Loading exercises…", "Loading estimate…");
  try {
    const names = await get("exercises");
    if (revision !== historyRevision) return;
    if (!names.length) {
      clearHistory("No exercises in the workout log yet.", "No estimate without a logged exercise.");
      return;
    }
    for (const name of names) exercise.add(new Option(name, name));
    const match = names.find(name => foldName(name) === foldName(remembered));
    if (match) exercise.value = match;
    exercise.disabled = false;
    void loadHistory();
  } catch {
    if (revision === historyRevision) clearHistory("Could not load exercises. Reload Analytics to retry.", "Estimate unavailable.");
  }
}

exercise.addEventListener("change", loadHistory);
unit.addEventListener("change", () => {
  preferredUnit = unit.value;
  renderSeries();
});
for (const [button, name] of [[weightButton, "weight"], [volumeButton, "volume"]]) {
  button.addEventListener("click", () => {
    if (metric === name) return;
    metric = name;
    weightButton.setAttribute("aria-pressed", metric === "weight");
    volumeButton.setAttribute("aria-pressed", metric === "volume");
    renderChart(history.find(item => item.unit === unit.value));
  });
}
function refresh() {
  void loadMonth();
  void loadDay();
  void loadExercises();
}
initNavigation();
refresh();
window.addEventListener("pageshow", event => {
  if (!event.persisted) return;
  updateAnchor();
  refresh(); // Logging in another Gym page may have changed the data.
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && updateAnchor() && !exercise.disabled) void loadHistory();
});
