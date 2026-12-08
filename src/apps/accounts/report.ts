import { AccountsError, categoryPair, key, maxName, windowOf } from "./model.ts";
import type { ReportRow } from "./store.ts";

export function totals(rows: ReportRow[]) {
  const total = {
    transactions: rows.length, needsReview: 0, income: 0, expenses: 0, refunds: 0, spending: 0,
    unallocatedSpending: 0, unallocatedCount: 0, savingsIn: 0, savingsOut: 0, savingsNet: 0,
    transfers: 0, unassigned: 0, unassignedIn: 0, unassignedOut: 0,
  };
  for (const row of rows) {
    total.needsReview += row.needsReview;
    switch (row.kind) {
      case "income": total.income += row.amountIn; break;
      case "savings": total.savingsIn += row.amountIn; total.savingsOut += row.amountOut; break;
      case "transfer": total.transfers++; break;
      case "unassigned":
        total.unassigned++;
        total.unassignedIn += row.amountIn;
        total.unassignedOut += row.amountOut;
        break;
      case "expense":
      case "refund":
        total.expenses += row.amountOut;
        total.refunds += row.amountIn;
        if (!row.category) {
          total.unallocatedCount++;
          total.unallocatedSpending += row.amountOut - row.amountIn;
        }
        break;
    }
  }
  total.spending = total.expenses - total.refunds;
  total.savingsNet = total.savingsIn - total.savingsOut;
  return total;
}

const dimensions = ["category", "subcategory", "merchant"] as const;
type Dimension = typeof dimensions[number];
export const periods = ["day", "week", "month", "year"] as const;
type Period = typeof periods[number];
const blockLimit = 40;
const groupLimit = 60;
const seriesLimit = 4;
const periodLimit = 400;

type Group = { id: string; label: string; category: string | null; subcategory: string | null; net: number; volume: number };

function groupFor(row: ReportRow, dimension: Dimension): Group {
  const { category, subcategory, merchant } = row;
  const [parts, label] = dimension === "category" ? [[category], category!] : dimension === "subcategory"
    ? [[category, subcategory], `${category} / ${subcategory ?? "Needs review"}`]
    : [[merchant ? key(merchant) : null], merchant ?? "No merchant"];
  return { id: JSON.stringify(parts), label, category, subcategory, net: 0, volume: 0 };
}

function grouped(rows: ReportRow[], dimension: Dimension) {
  const groups = new Map<string, Group>();
  const points = rows.flatMap(row => {
    if (!row.category || (row.kind !== "expense" && row.kind !== "refund")) return [];
    const label = groupFor(row, dimension);
    const group = groups.get(label.id) ?? label;
    const net = row.amountOut - row.amountIn;
    group.net += net;
    group.volume += row.amountIn + row.amountOut;
    groups.set(label.id, group);
    return [{ id: group.id, day: row.day, net }];
  });
  return { groups: [...groups.values()], points };
}

export function blocks(rows: ReportRow[], input: Record<string, unknown>) {
  const { category, subcategory } = categoryPair(input);
  const dimension = subcategory ? "merchant" : category ? "subcategory" : "category";
  const inPath = rows.filter(row => (!category || row.category === category) && (!subcategory || row.subcategory === subcategory));
  const { groups } = grouped(inPath, dimension);
  groups.sort((a, b) => b.net - a.net || a.label.localeCompare(b.label));
  const entries = groups.slice(0, blockLimit).map(group => ({ ...group,
    label: dimension === "subcategory" ? group.subcategory ?? "Needs review" : group.label }));
  const hidden = groups.slice(blockLimit);
  return { entries, dimension, hiddenCount: hidden.length,
    hiddenNet: hidden.reduce((sum, group) => sum + group.net, 0),
    hiddenPositive: hidden.reduce((sum, group) => sum + Math.max(group.net, 0), 0) };
}

function startOf(day: string, period: Period) {
  const date = new Date(day + "T00:00:00Z");
  if (period === "year") date.setUTCMonth(0, 1);
  if (period === "month") date.setUTCDate(1);
  if (period === "week") date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date;
}

function calendar(from: string, to: string, period: Period) {
  const first = startOf(from, period);
  const last = startOf(to, period);
  const buckets: string[] = [];
  for (let date = first; date <= last; ) {
    if (buckets.length === periodLimit) return null;
    buckets.push(date.toISOString().slice(0, 10));
    if (period === "year") date.setUTCFullYear(date.getUTCFullYear() + 1);
    else if (period === "month") date.setUTCMonth(date.getUTCMonth() + 1);
    else date.setUTCDate(date.getUTCDate() + (period === "week" ? 7 : 1));
  }
  return buckets;
}

export function trend(rows: ReportRow[], input: Record<string, unknown>) {
  const dimension = input.dimension ?? "category";
  const period = input.period ?? "month";
  if (!dimensions.includes(dimension as Dimension)) throw new AccountsError("Select a grouping for the trend.");
  if (!periods.includes(period as Period)) throw new AccountsError("Select a calendar period.");
  const { category, subcategory } = categoryPair(input);
  const merchant = input.merchant ?? "";
  if (typeof merchant !== "string" || merchant.length > maxName) throw new AccountsError("Merchant filter is too long.");
  const query = key(merchant);
  const selected = input.series;
  if (selected != null && (!Array.isArray(selected) || selected.length > seriesLimit ||
    selected.some(id => typeof id !== "string" || id.length > 512))) throw new AccountsError("Select up to four lines.");
  const { groups, points } = grouped(rows.filter(row => (!category || row.category === category) &&
    (!subcategory || row.subcategory === subcategory) && (!query || row.merchant && key(row.merchant).includes(query))), dimension as Dimension);
  groups.sort((a, b) => b.volume - a.volume || a.label.localeCompare(b.label));
  const choices = groups.slice(0, groupLimit);
  const visible = selected == null ? choices.slice(0, 3) : selected.flatMap(id => {
    const found = choices.find(group => group.id === id);
    return found ? [found] : [];
  });
  const chart = { choices, hiddenCount: groups.length - choices.length, periodLimit, seriesLimit };
  const range = windowOf(input);
  if (!points.length) return { ...chart, series: [], buckets: [], limited: false };
  const [first, last] = points.reduce(([first, last], { day }) => [day < first ? day : first, day > last ? day : last],
    [points[0].day, points[0].day]);
  const buckets = calendar(range.from ?? first, range.to ?? last, period as Period);
  if (!buckets) return { ...chart, series: [], buckets: [], limited: true };
  const offsets = new Map(buckets.map((day, offset) => [day, offset]));
  const series = [...new Set<Group>(visible)].map(({ id, label }) => ({ id, label, values: buckets.map(() => 0) }));
  const lines = new Map(series.map(line => [line.id, line.values]));
  for (const point of points) {
    const values = lines.get(point.id);
    if (!values) continue;
    const date = startOf(point.day, period as Period).toISOString().slice(0, 10);
    const offset = offsets.get(date);
    if (offset !== undefined) values[offset] += point.net;
  }
  return { ...chart, series, buckets, limited: false };
}
