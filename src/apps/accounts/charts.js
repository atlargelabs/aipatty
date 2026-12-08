import { $, accountCurrencies, api, button, money, node, options, pairControls, setStatus } from "./view.js";

const palette = ["#21745c", "#6846a5", "#a14f1c", "#21718a", "#964b70", "#4d641c", "#555f88", "#806126"];
const dashes = ["none", "8 4", "2 4", "10 4 2 4"];

function graphic(tag, attributes = {}, text) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (text !== undefined) element.textContent = text;
  return element;
}

function breakdownChart(data, price, drill) {
  const container = $("blocks");
  if (!data.entries.length) {
    container.replaceChildren(node("p", "No categorized expenses or refunds in this view.", "muted"));
    return;
  }
  const legend = node("ul", undefined, "block-legend");
  legend.setAttribute("aria-label", "Spending groups and amounts");
  const parts = data.entries.map((entry, index) => ({ ...entry, color: palette[index % palette.length] }));
  if (data.hiddenCount) parts.push({ label: `${data.hiddenCount} more groups`, net: data.hiddenNet, color: "#5b6661", hidden: true });
  const sizes = parts.map(entry => entry.hidden ? data.hiddenPositive : Math.max(0, entry.net));
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const svg = graphic("svg", { viewBox: "0 0 800 150", class: "block-svg", "aria-hidden": "true" });
  let x = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const size = sizes[i];
    const next = !part.hidden && (data.dimension === "category" || data.dimension === "subcategory" && part.subcategory);
    const label = `${part.label} · ${price(part.net)}`;
    const item = node("li");
    const content = next ? button("", () => drill(part)) : node("span");
    content.className = "block-label";
    content.append(graphic("svg", { viewBox: "0 0 10 10", class: "swatch", "aria-hidden": "true" }));
    content.firstChild.append(graphic("rect", { width: 10, height: 10, rx: 2, fill: size ? part.color : "#a8b0aa" }));
    content.append(node("span", part.label + (next ? " ›" : "")), node("strong", price(part.net)));
    item.append(content);
    legend.append(item);
    if (!size) continue;
    const width = size / total * 800;
    const rect = graphic("rect", { x, y: 0, width, height: 150, fill: part.color, stroke: "#fcfdfa", "stroke-width": 2 });
    rect.append(graphic("title", {}, label));
    if (next) { rect.classList.add("drill"); rect.addEventListener("click", () => drill(part)); }
    svg.append(rect);
    if (width >= 110) {
      const maxChars = Math.floor((width - 20) / 10);
      const caption = part.label.length <= maxChars ? part.label : part.label.slice(0, maxChars - 1) + "…";
      svg.append(graphic("text", { x: x + 10, y: 68, class: "block-caption" }, caption));
      svg.append(graphic("text", { x: x + 10, y: 94, class: "block-caption" }, `${(size / total * 100).toFixed(0)}%`));
    }
    x += width;
  }
  container.replaceChildren(total ? svg : node("p", "No positive net amounts to draw as blocks.", "muted"), legend);
}

function temporalChart(data, price, period) {
  const container = $("trend-chart");
  if (!data.series.length || !data.buckets.length) { container.replaceChildren(); return; }
  const { buckets, series } = data;
  const tick = day => period === "year" ? day.slice(0, 4) : period === "month" ? day.slice(0, 7) : day;
  const values = series.flatMap(line => line.values);
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const height = 240, width = 760;
  const left = Math.max(54, Math.max(price(min, false).length, price(max, false).length) * 9 + 14);
  const right = width - 36, top = 18, bottom = height - 35;
  const x = index => buckets.length === 1 ? (left + right) / 2 : left + (right - left) * index / (buckets.length - 1);
  const y = amount => max === min ? (top + bottom) / 2 : bottom - (bottom - top) * (amount - min) / (max - min);
  const svg = graphic("svg", { viewBox: `0 0 ${width} ${height}`, class: "trend-svg", role: "img",
    "aria-label": `${series.length} net spending lines by ${period}, from ${tick(buckets[0])} to ${tick(buckets.at(-1))}. Exact amounts are available below.` });
  for (const value of [...new Set([min, 0, max])].filter(value => value === 0 || Math.abs(y(value) - y(0)) > 18)) {
    const axis = y(value);
    svg.append(graphic("line", { x1: left, x2: right, y1: axis, y2: axis, class: value ? "grid-line" : "zero-line" }));
    svg.append(graphic("text", { x: left - 8, y: axis + 5, "text-anchor": "end", class: "axis-label" }, price(value, false)));
  }
  const step = Math.max(1, Math.ceil((buckets.length - 1) / 4));
  const ticks = Array.from({ length: buckets.length }, (_, i) => i)
    .filter(i => i === buckets.length - 1 || i % step === 0 && (buckets.length <= 5 || x(buckets.length - 1) - x(i) > 103));
  for (const i of ticks) {
    svg.append(graphic("text", { x: x(i), y: bottom + 22, "text-anchor": i === buckets.length - 1 && buckets.length > 1 ? "end" : i === 0 && buckets.length > 1 ? "start" : "middle",
      class: "axis-label" }, tick(buckets[i])));
  }
  series.forEach((line, index) => {
    const color = palette[index];
    if (buckets.length === 1) svg.append(graphic("circle", { cx: x(0), cy: y(line.values[0]), r: 5, fill: color }));
    else svg.append(graphic("polyline", { points: line.values.map((value, offset) => `${x(offset)},${y(value)}`).join(" "),
      fill: "none", stroke: color, "stroke-width": 3, "stroke-dasharray": dashes[index], "stroke-linejoin": "round" }));
  });
  const legend = node("ul", undefined, "trend-legend");
  series.forEach((line, index) => {
    const item = node("li");
    const sample = graphic("svg", { viewBox: "0 0 26 10", class: "line-swatch", "aria-hidden": "true" });
    sample.append(graphic("line", { x1: 0, x2: 26, y1: 5, y2: 5, stroke: palette[index], "stroke-width": 3, "stroke-dasharray": dashes[index] }));
    item.append(sample, node("span", line.label));
    legend.append(item);
  });
  const detail = node("details", undefined, "period-detail");
  const dateLabel = node("label", period === "week" ? "Week starting" : "Period");
  const date = node("select");
  options(date, buckets.map((day, index) => [String(index), tick(day)]), null, String(buckets.length - 1));
  dateLabel.append(date);
  const readings = node("ul");
  function reading() { readings.replaceChildren(...series.map(line => node("li", `${line.label}: ${price(line.values[Number(date.value)])}`))); }
  date.addEventListener("change", reading);
  reading();
  detail.append(node("summary", "Read exact period values"), dateLabel, readings);
  container.replaceChildren(svg, legend, detail);
}

export function setupCharts(initial, reviewInLedger) {
  let setup = initial, scope, category = "", subcategory = "", series;
  let trendScope = { period: "month", dimension: "category" };
  let summarySequence = 0, trendSequence = 0;
  const scopeCurrency = $("scope-currency");
  const scopeAccount = $("scope-account");
  const trendCategory = $("trend-category");
  const trendSubcategory = $("trend-subcategory");
  const seriesControls = $("series-controls");
  const price = currency => (amount, code) => money(amount, currency, setup.currencies, code);
  function accountOptions() {
    options(scopeAccount, setup.accounts.filter(account => account.currency === scopeCurrency.value).map(account => account.name), "All accounts");
  }
  function update(next) {
    setup = next;
    $("no-accounts").hidden = !!setup.accounts.length;
    $("reports").hidden = !setup.accounts.length;
    options(scopeCurrency, accountCurrencies(setup.accounts), null);
    accountOptions();
    if (setup.accounts.length && !scope) scope = { currency: scopeCurrency.value };
  }
  async function dashboard(focusPath = false) {
    if (!scope) return;
    const seq = ++summarySequence;
    const filter = scope;
    setStatus("dashboard-status", "Refreshing overview…");
    try {
      const { totals: total, blocks } = await api("dashboard", { ...filter, category, subcategory });
      if (seq !== summarySequence) return;
      setStatus("dashboard-status", `${total.transactions} transactions · ${filter.currency}`);
      const format = price(filter.currency);
      const cards = [
        ["Income", format(total.income), "Rows explicitly classified as income"],
        ["Net spending", format(total.spending), `${format(total.expenses)} expenses − ${format(total.refunds)} refunds`],
        ["Net to savings", format(total.savingsNet), `${format(total.savingsIn)} in · ${format(total.savingsOut)} out on marked savings rows`],
        ["Unassigned", `${total.unassigned} rows`, `${format(total.unassignedIn)} in · ${format(total.unassignedOut)} out; excluded above`],
      ];
      $("totals").replaceChildren(...cards.map(([label, value, description]) => {
        const card = node("div", undefined, "panel total");
        card.append(node("h3", label), node("strong", value), node("p", description));
        return card;
      }));
      const review = $("review-summary");
      const link = node("a", "Open review queue");
      link.href = "#ledger";
      link.addEventListener("click", () => reviewInLedger(filter));
      review.replaceChildren(document.createTextNode(`${total.transfers} transfer / repayment rows excluded. ` +
        `${total.needsReview} rows need review. ` + (total.unallocatedCount ?
          `${total.unallocatedCount} expenses/refunds (${format(total.unallocatedSpending)} net) have no category and are not charted. ` : "")), link);
      review.hidden = false;
      const path = $("block-path");
      const root = button("All categories", () => { category = subcategory = ""; void dashboard(true); });
      root.disabled = !category;
      path.replaceChildren(root);
      if (category) {
        const parent = button(category, () => { subcategory = ""; void dashboard(true); });
        parent.disabled = !subcategory;
        path.append(parent);
      }
      if (subcategory) path.append(node("strong", subcategory));
      breakdownChart(blocks, format, entry => {
        if (blocks.dimension === "category") { category = entry.category; subcategory = ""; }
        else subcategory = entry.subcategory;
        void dashboard(true);
      });
      if (focusPath) Array.from(path.querySelectorAll("button:enabled")).at(-1)?.focus();
    } catch (error) {
      if (seq !== summarySequence) return;
      $("totals").replaceChildren(); $("review-summary").hidden = true;
      $("blocks").replaceChildren(); $("block-path").replaceChildren();
      setStatus("dashboard-status", error.message, true);
    }
  }
  async function lines() {
    if (!scope) return;
    const seq = ++trendSequence;
    const { period } = trendScope;
    setStatus("trend-status", "Refreshing trend…");
    try {
      const data = await api("trend", { ...scope, ...trendScope, series });
      if (seq !== trendSequence) return;
      const selected = new Set(data.series.map(line => line.id));
      setStatus("trend-status", data.limited ? `Pick a shorter date range or a coarser period (up to ${data.periodLimit} periods).` :
        !data.choices.length ? "No categorized expenses or refunds match these filters." : !selected.size ? "Select a group to draw its line." : "");
      if (data.limited || !data.choices.length) seriesControls.replaceChildren();
      else {
        const focused = document.activeElement?.dataset.series;
        const controls = node("details", undefined, "series-options");
        controls.open = seriesControls.firstElementChild?.open ?? data.choices.length <= 8;
        controls.append(node("summary", `Lines · ${selected.size} selected (up to ${data.seriesLimit})`));
        if (data.hiddenCount) controls.append(node("p", `${data.hiddenCount} more groups. Narrow the filters to find them.`, "muted"));
        const checks = node("div", undefined, "series-checks");
        controls.append(checks);
        for (const group of data.choices) {
          const label = node("label", undefined, "check");
          const input = node("input");
          input.type = "checkbox";
          input.value = group.id;
          input.dataset.series = group.id;
          input.checked = selected.has(group.id);
          input.disabled = selected.size >= data.seriesLimit && !input.checked;
          input.addEventListener("change", () => {
            series = [...checks.querySelectorAll("input:checked")].map(checkbox => checkbox.value);
            for (const checkbox of checks.querySelectorAll("input")) checkbox.disabled = series.length >= data.seriesLimit && !checkbox.checked;
            void lines();
          });
          label.append(input, node("span", group.label)); checks.append(label);
        }
        seriesControls.replaceChildren(controls);
        if (focused) Array.from(checks.querySelectorAll("input")).find(input => input.value === focused)?.focus();
      }
      temporalChart(data, price(scope.currency), period);
    } catch (error) {
      if (seq !== trendSequence) return;
      seriesControls.replaceChildren(); $("trend-chart").replaceChildren();
      setStatus("trend-status", error.message, true);
    }
  }
  function refresh() { void dashboard(); void lines(); }
  scopeCurrency.addEventListener("change", accountOptions);
  $("scope-form").addEventListener("submit", event => {
    event.preventDefault();
    scope = { currency: scopeCurrency.value, account: scopeAccount.value, from: $("scope-from").value, to: $("scope-to").value };
    category = subcategory = ""; series = undefined;
    refresh();
  });
  options(trendCategory, Object.keys(setup.taxonomy), "All categories");
  pairControls(setup.taxonomy, trendCategory, trendSubcategory);
  trendCategory.addEventListener("change", () => pairControls(setup.taxonomy, trendCategory, trendSubcategory, ""));
  $("trend-form").addEventListener("submit", event => {
    event.preventDefault();
    trendScope = { period: $("trend-period").value, dimension: $("trend-dimension").value, category: trendCategory.value,
      subcategory: trendSubcategory.value, merchant: $("trend-merchant").value };
    series = undefined;
    void lines();
  });
  update(initial);
  return { update, refresh };
}