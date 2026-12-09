import { cells, dayOf, money, pageLabel, preamble, printedDate, readFooter, type Summary } from "./grouped-envelope.ts";
import type { Currency } from "./model.ts";

export type GroupedRow = [day: string, paymentType: string, details: string, amountIn: string, amountOut: string];
type Statement = { rows: GroupedRow[]; openingMinor: bigint; closingMinor: bigint };
type Money = NonNullable<ReturnType<typeof money>>;
const headings = /^ *(Date) {2,}(Payment +type +and +details) {2,}(Paid +out) {2,}(Paid +in) {2,}(Balance) *$/diu;
const opening = /^(?:Balance +brought +forward|Opening +balance)$/iu;
const closing = /^(?:Balance +carried +forward|Closing +balance)$/iu;
const wiggle = 2; // Poppler's text grid may round the right edge of a value differently from the heading.

function layout(header: RegExpExecArray) {
  const [, date, details, out, incoming, balance] = header.indices!;
  const ends = [out[1], incoming[1], balance[1]];
  if (ends.some((end, i) => i > 0 && end - ends[i - 1] <= 2 * wiggle)) return;
  return { date: date[0], detailsEnd: details[1], moneyStart: out[0], ends };
}

type Layout = NonNullable<ReturnType<typeof layout>>;
function readLine(line: string, grid: Layout) {
  const parts = cells(line);
  const values: (Money | undefined)[] = [];
  let column = grid.ends.length;
  while (parts.length) {
    const last = parts.at(-1)!;
    if (last.end <= grid.moneyStart) break;
    const index = grid.ends.findIndex(end => Math.abs(end - last.end) <= wiggle);
    const value = money(last.text);
    if (index < 0 || index >= column || !value || index < 2 && value.minor <= 0n) return;
    values[index] = value;
    column = index;
    parts.pop();
  }
  let day: string | undefined;
  const first = parts[0];
  if (first && first.start <= grid.date + wiggle) {
    const match = printedDate.exec(first.text);
    if (first.start < grid.date - wiggle || !match || !(day = dayOf(match[1], match[2]))) return;
    parts.shift();
  }
  const [out, incoming, balance] = values;
  return { parts, day, out, incoming, balance, body: parts.length ? line.slice(parts[0].start, parts.at(-1)!.end) : "" };
}

type TextColumns = { date: number; type: number; details: number };
const near = (start: number, column: number) => Math.abs(start - column) <= 1;
function textColumns(lines: string[], grid: Layout): TextColumns | undefined {
  for (const line of lines) {
    const row = readLine(line, grid);
    if (!row || closing.test(row.body)) break;
    if (!row.day || opening.test(row.body)) continue;
    const [type, details] = row.parts;
    if (!type || !details || details.start >= grid.detailsEnd || type.text.length > 8) return;
    return { date: grid.date, type: type.start, details: details.start };
  }
}
/** Reads Poppler `pdftotext -layout -enc UTF-8` text. Returns all reconciled GBP rows, or undefined
 * for an unrecognized or ambiguous document. No I/O. Callers apply the PDF and CSV import limits. */
export function parseGroupedStatement(text: string, currency: Currency): Statement | undefined {
  // GBp is a scale marker for pence, not a case variant of the pound code GBP.
  if (currency !== "GBP" || /\bGBp\b/u.test(text) ||
      /(?!£)\p{Sc}|[^\S \n\f]|\p{Cf}|[\u0000-\u0008\u000E-\u001F\u007F-\u009F\uFFFD]|[\u{10000}-\u{10FFFF}]/u.test(text)) return;
  const pages = text.split("\f");
  if (pages.pop() !== "" || !pages.length) return;
  const rows: GroupedRow[] = [];
  const summary: Summary = { identifiers: new Map(), stripPages: 0 };
  let info = false, carried = false, expectsTable = false;
  let startsWithCarry = false, tablePages = 0;
  const numberedPages = new Set<number>();
  let initial: bigint | undefined, running: bigint | undefined;
  let paidIn = 0n, paidOut = 0n;
  let day: string | undefined;
  let columns: TextColumns | undefined;
  for (const [p, page] of pages.entries()) {
    const isPageLabel = (text: string) => {
      const match = pageLabel.exec(text);
      if (!match || numberedPages.has(p) || Number(match[1]) !== p + 1 || match[2] && Number(match[2]) !== pages.length) return false;
      numberedPages.add(p);
      return true;
    };
    const lines = page.split("\n");
    const head = lines.findIndex(line => headings.test(line));
    if (head < 0) {
      if (initial === undefined || expectsTable || readFooter(lines, summary, tablePages, isPageLabel, true) !== "information") return;
      info = true;
      continue;
    }
    const grid = layout(headings.exec(lines[head])!);
    if (info || initial !== undefined && !carried || !grid) return;
    // Use a dated transaction to establish type/details on this page. An entirely undated
    // continuation must still fit the last known text columns, relative to the Date heading.
    const previous = columns;
    columns = textColumns(lines.slice(head + 1), grid);
    if (!columns && previous) {
      const shift = grid.date - previous.date;
      columns = { date: grid.date, type: previous.type + shift, details: previous.details + shift };
    }
    if (!columns || !preamble(lines.slice(0, head), summary, isPageLabel, previous && [
      Math.min(previous.type, columns.type) - 1, Math.max(previous.details, columns.details) + 1,
    ])) return;
    tablePages++;
    expectsTable = false;
    let opened = false, closed = false;
    let tx: { type: string; details: string[]; out?: Money; incoming?: Money; balance?: Money } | undefined;
    const firstRow = rows.length;
    function finish() {
      if (!tx) return true;
      if (!day || running === undefined || (tx.out === undefined) === (tx.incoming === undefined)) return false;
      const credit = tx.incoming?.minor ?? 0n, debit = tx.out?.minor ?? 0n;
      running += credit - debit;
      if (tx.balance && tx.balance.minor !== running) return false;
      paidIn += credit;
      paidOut += debit;
      rows.push([day, tx.type, tx.details.join("\n"), tx.incoming?.decimal ?? "0", tx.out?.decimal ?? "0"]);
      tx = undefined;
      return true;
    }
    for (let i = head + 1; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (closed) {
        const footer = readFooter(lines.slice(i), summary, tablePages, isPageLabel, false);
        if (!footer || footer === "next" && (!carried || p === pages.length - 1)) return;
        expectsTable = footer === "next";
        info = footer === "information";
        break;
      }
      const row = readLine(line, grid);
      if (!row) return;
      if (opening.test(row.body) || closing.test(row.body)) {
        if (row.out || row.incoming || !row.balance || !finish()) return;
        if (opening.test(row.body)) {
          if (opened || running !== undefined && (row.balance.minor !== running || /^Opening\b/iu.test(row.body))) return;
          if (initial === undefined) startsWithCarry = !/^Opening\b/iu.test(row.body);
          initial ??= row.balance.minor;
          running = row.balance.minor;
          opened = true;
        } else {
          if (!opened || row.balance.minor !== running || rows.length === firstRow) return;
          closed = true;
          carried = !/^Closing\b/iu.test(row.body);
        }
        // Dates on controls are validated as dates but do not start a date group.
        continue;
      }
      if (!opened || row.out && row.incoming) return;
      const [first, second] = row.parts;
      const startsTransaction = first && near(first.start, columns.type);
      // A large gap inside the narrative could be an extra unrecognized field. Do not guess
      // what it means or clip it; let the fallback interpret the whole page instead.
      if (row.parts.length > (startsTransaction ? 2 : 1)) return;
      if (startsTransaction) {
        if (!second || !near(second.start, columns.details) || first.text.length > 8 ||
            !finish() || !day && !row.day) return;
        if (row.day && day && row.day < day) return;
        day = row.day ?? day;
        tx = { type: first.text, details: [second.text],
          out: row.out, incoming: row.incoming, balance: row.balance };
      } else {
        if (!tx || row.day || first && !near(first.start, columns.details) ||
            !first && (row.incoming || row.out || !row.balance || !(tx.out || tx.incoming))) return;
        if ((row.out || row.incoming) && (tx.out || tx.incoming) || row.balance && tx.balance) return;
        if (first) tx.details.push(row.body);
        tx.out ??= row.out;
        tx.incoming ??= row.incoming;
        tx.balance ??= row.balance;
      }
    }
    if (!closed) return;
  }
  // Carry controls alone don't show that the start or end of the statement is present. When
  // relying on the summary, require both payment totals: omitted credits/debits could net to zero.
  const hasTotals = summary.in !== undefined && summary.out !== undefined;
  if (initial === undefined || running === undefined ||
      numberedPages.size > 0 && numberedPages.size !== pages.length ||
      summary.stripPages > 0 && summary.stripPages !== tablePages ||
      startsWithCarry && !numberedPages.has(0) && !(summary.opening !== undefined && hasTotals) ||
      carried && !(summary.closing !== undefined && hasTotals) ||
      summary.opening !== undefined && summary.opening !== initial ||
      summary.closing !== undefined && summary.closing !== running || summary.in !== undefined && summary.in !== paidIn ||
      summary.out !== undefined && summary.out !== paidOut ||
      summary.period && rows.some(([date]) => date < summary.period![0] || date > summary.period![1])) return;
  return { rows, openingMinor: initial, closingMinor: running };
}
