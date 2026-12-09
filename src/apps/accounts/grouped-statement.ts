import { validDay, type Currency } from "./model.ts";

export type GroupedRow = [day: string, paymentType: string, details: string, amountIn: string, amountOut: string];
type Statement = { rows: GroupedRow[]; openingMinor: bigint; closingMinor: bigint };
type Cell = { text: string; start: number; end: number };
type Money = { decimal: string; minor: bigint };
const headings = /^ *(Date) {2,}(Payment +type +and +details) {2,}(Paid +out) {2,}(Paid +in) {2,}(Balance) *$/diu;
const opening = /^(?:Balance +brought +forward|Opening +balance)$/iu;
const closing = /^(?:Balance +carried +forward|Closing +balance)$/iu;
const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".toLowerCase().split(" ");
const datePart = "[0-9]{1,2} +[A-Za-z]{3}";
const yearPart = "(?:[0-9]{4}|[0-9]{2})";
const printedDate = new RegExp(`^(${datePart}) +(${yearPart})$`, "iu");
const printedPeriod = new RegExp(`^(?:Statement period:? +)?(${datePart})(?: +(${yearPart}))? +to +(${datePart}) +(${yearPart})$`, "iu");
const wiggle = 2; // Poppler's text grid may round the right edge of a value differently from the heading.

function dayOf(date: string, year: string) {
  const [day, month] = date.toLowerCase().split(/ +/u);
  const n = months.indexOf(month) + 1;
  const iso = `${year.length === 2 ? "20" + year : year}-${String(n).padStart(2, "0")}-${day.padStart(2, "0")}`;
  return validDay(iso) ? iso : undefined;
}

function money(text: string) {
  const value = /^(-?)(\d{1,12}|\d{1,3}(?:,\d{3}){1,3})\.(\d{2})$/u.exec(text);
  if (!value) return;
  const [, sign, pounds, pennies] = value;
  const digits = pounds.replaceAll(",", "");
  return { decimal: sign + digits + "." + pennies, minor: BigInt(sign + digits + pennies) };
}

function cells(line: string): Cell[] {
  return [...line.matchAll(/\S+(?: \S+)*/gu)].map(m => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
}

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

const pageLabel = /^Page(?: +(?:Number|No\.?))? *[:#]? +(\d+)(?: *(?:of|\/) *(\d+))?$/iu;
const pageCue = /^(?:(?:Statement +)?Page\b|Pg\b|\d+ *(?:of|\/) *\d+$)|\bpage +\d/iu;
const nextPage = /^\(?(?:continued|continues) +on +(?:the +)?next +page\)?\.?$/iu;
const continuationCue = /\b(?:continued|continues|continuation|overleaf|next +page)\b/iu;
const infoHeading = /^(?:Important information(?: about your account)?|About your statement|Interest(?: rates| information)?|Help(?: and contact)?|Contact(?: us)?|Getting in touch|Financial Services Compensation Scheme)$/iu;
const summaryLine = /^(Opening Balance|Closing Balance|Payments In|Payments Out):? +£?([-\d,.]+)$/iu;
const summaryKeys = { "opening balance": "opening", "closing balance": "closing", "payments in": "in", "payments out": "out" } as const;
const identityLabels = "Sort *code|(?:Account|Acct\\.?|A/C) +(?:number|no)|IBAN|BIC";
const identifier = new RegExp(`^(?:(?:Your|UK) +)?(${identityLabels}|Contact +tel|Text +phone)\\b\\.? *:? *(.*)$`, "iu");
const identityCue = new RegExp(`\\b(?:${identityLabels})\\b|\\b(?:Account|Acct\\.?|A/C) *(?:[:#]|\\d)`, "iu");
const identifierValues: Readonly<Record<string, RegExp>> = {
  sortcode: /^\d{2}(?:[- ]?\d{2}){2}$/u,
  accountnumber: /^(?:\d{8}|\d{4} +\d{4})$/u,
  contacttel: /^\+?[\d() -]{7,24}$/u,
  textphone: /^\+?[\d() -]{7,24}$/u,
  iban: /^GB\d{2} *[A-Z]{4} *(?:\d{4} *){3}\d{2}$/iu,
  bic: /^[A-Z]{4}GB[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/iu,
};
const isoCurrencies = Intl.supportedValuesOf("currency").filter(code => code !== "GBP");
const currencyCodes = new Set([...isoCurrencies, "RMB", "CNH", "GBX"]); // Include non-ISO denominations used in print.
const nonSterlingNames = new Set(isoCurrencies.flatMap(code => {
  const format = new Intl.NumberFormat("en-GB", { style: "currency", currency: code, currencyDisplay: "name" });
  return [1, 2].map(n => format.formatToParts(n).find(part => part.type === "currency")!.value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
}));
const currencyNames = `(?:${[...nonSterlingNames].join("|")}|dollars?|euros?|yen|yuan|francs?|rupees?)`;
const namedCurrency = new RegExp(`\\b${currencyNames}\\b`, "iu");
const denominationCue = /\b(?:currenc(?:y|ies)|denominat\w*|ccy|pence|penn(?:y|ies)|cents?|hundredths?|thousand(?:th)?s?|millions?|(?:minor +|sub)units?)\b|\b(?:account|statement) +(?:is +)?(?:in|uses)\b|\b(?:shown|stated|quoted|expressed|printed|presented|reported|given|set +out) +(?:in|as)\b|\b(?:in|as) +p\b/iu;
const statedUnitCode = /\b(?:in|as) +([A-Z]{3})(?: +only)?[.,;]?$/giu;
const amountLabels = "amounts?|balances?|figures?|values?|totals?|units?";
const amountLabel = new RegExp(`\\b(?:${amountLabels})\\b`, "iu");
function currencyCue(text: string) {
  if (denominationCue.test(text)) return true;
  const field = amountLabel.exec(text);
  return !!field && /^(?: *[:=–—-]| +(?:is|are|p)\b)|\b(?:in|as)\b/iu.test(text.slice(field.index + field[0].length));
}
const sterling = "(?:GBP|Sterling|British +Pounds?|Pounds? +Sterling)";
const sterlingNote = new RegExp(`^(?:Currency:? *|(?:Account|Statement) +(?:is +)?in +|(?:All +)?(?:(?:Statement|Transaction) +)?(?:amounts|balances|figures|values)(?: +(?:are +)?(?:(?:shown|stated|denominated) +)?in)? *:? +)${sterling}$`, "iu");
const sterlingUnit = new RegExp(`^ *${sterling} *$`, "iu");
const unitQualifier = new RegExp(`\\b(?:(?:account|statement)(?: +(?:details|summary))?|${amountLabels}) *([\\[(])([^\\])]*)([\\])]|$)`, "giu");
const markedCurrencyCode = /(?:[\[(] *|[:=] *)([A-Z]{3})\b/giu;
const titleCurrencyCode = /\b(?:([A-Z]{3}) +(?:(?:current|savings) +)?(?:account|statement)(?: +details)?|(?:account|statement)(?: +details)? *[:–—-] *([A-Z]{3}))$/giu;
function validTitleCode(code: string) {
  const upper = code.toUpperCase();
  // A capitalized code in a denomination slot isn't harmless just because ISO doesn't list it.
  const codeLike = code === upper || currencyCodes.has(upper);
  return !codeLike || sterlingUnit.test(code);
}
const standaloneCurrencyCode = /^([A-Z]{3})$/giu;
// Outside the table, don't treat lines with date, amount or heading cues as metadata or prose.
const tableCue = /(?:\b(?:Date +Payment|Payment +type +and +details|Paid +in|Paid +out|Balance +(?:brought|carried) +forward|Opening +balance|Closing +balance|Payments +in|Payments +out)\b|^(?:\d{1,2} +[A-Za-z]{3,}\b|\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}\b|Statement +(period|date)\b|Currency\b)|(?:^|\s)[-+£]?\d[\d,]*[.,]\d{1,3}(?![\d%]))/iu;
const hasForeignCode = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].some(match => currencyCodes.has((match[1] ?? match[0]).toUpperCase()));
// An unmarked code uses ISO capitalisation; ordinary lowercase words like "all" aren't codes.
// Look for either case in explicit currency contexts, and decline unknown denomination labels.
const plainProse = (text: string) => /\p{L}/u.test(text) && !tableCue.test(text) && !continuationCue.test(text) &&
  !pageCue.test(text) && !identityCue.test(text) && !identifier.test(text) && !currencyCue(text) && !namedCurrency.test(text) &&
  !hasForeignCode(text, /\b[A-Z]{3}\b/gu) && !hasForeignCode(text, markedCurrencyCode) &&
  !hasForeignCode(text, standaloneCurrencyCode) && !hasForeignCode(text, statedUnitCode) &&
  [...text.matchAll(titleCurrencyCode)].every(([, prefix, suffix]) => suffix ? sterlingUnit.test(suffix) : validTitleCode(prefix)) &&
  [...text.matchAll(unitQualifier)].every(([, open, unit, close]) => (open === "(" ? close === ")" : close === "]") && sterlingUnit.test(unit));

type Summary = { opening?: bigint; closing?: bigint; in?: bigint; out?: bigint; period?: [string, string]; identifiers: Map<string, string> };
function matchIdentifier(summary: Summary, label: string, value: string) {
  const key = label.toLowerCase().replace(/[ .]/gu, "").replace(/^(?:acct|a\/c)/u, "account").replace(/^accountno$/u, "accountnumber");
  if (!identifierValues[key].test(value)) return false;
  if (key === "contacttel" || key === "textphone") return true;
  const normalized = value.replace(/[ -]/gu, "").toUpperCase();
  // A GB IBAN includes the sort code and account number, even when only one page lists them separately.
  const fields = key === "iban" ? [[key, normalized], ["sortcode", normalized.slice(8, 14)], ["accountnumber", normalized.slice(14)]] :
    [[key, normalized]];
  for (const [field, value] of fields) {
    const previous = summary.identifiers.get(field);
    if (previous !== undefined && previous !== value) return false;
    summary.identifiers.set(field, value);
  }
  return true;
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
function preamble(lines: string[], summary: Summary, isPageLabel: (text: string) => boolean, continuation?: [number, number]) {
  function note(text: string) {
    const total = summaryLine.exec(text);
    if (total) {
      const key = summaryKeys[total[1].toLowerCase() as keyof typeof summaryKeys];
      const value = money(total[2]);
      if (!value || summary[key] !== undefined && summary[key] !== value.minor) return false;
      summary[key] = value.minor;
      return true;
    }
    const period = printedPeriod.exec(text);
    if (period) {
      const [, from, fromYear, to, toYear] = period;
      const end = dayOf(to, toYear);
      const start = dayOf(from, fromYear ?? toYear);
      if (!end || !start) return false;
      const first = fromYear || start <= end ? start : dayOf(from, String(Number(end.slice(0, 4)) - 1));
      if (!first || first > end || summary.period && (summary.period[0] !== first || summary.period[1] !== end)) return false;
      summary.period = [first, end];
      return true;
    }
    const asOf = printedDate.exec(text.replace(/^Statement date:? +/iu, ""));
    if (/^Statement date:? +/iu.test(text)) return !!asOf && !!dayOf(asOf[1], asOf[2]);
    const id = identifier.exec(text);
    if (id) return matchIdentifier(summary, id[1], id[2]);
    return sterlingNote.test(text) || isPageLabel(text);
  }
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    if (note(text)) continue;
    const first = cells(line)[0];
    const rest = line.slice(first.end).trim();
    if (rest && note(first.text)) {
      if (!note(rest)) return false;
      continue;
    }
    // Unlabelled text in either page's body columns might be an orphaned wrap, not metadata.
    if (continuation && first.start >= continuation[0] && first.start <= continuation[1]) return false;
    // The statement summary can run beside a mailing address, with a visible gap between them.
    if (!plainProse(first.text) || rest && !note(rest)) return false;
  }
  return true;
}

function informational(lines: string[], isPageLabel: (text: string) => boolean) {
  const content = lines.map(line => line.trimEnd()).filter(line => line && !isPageLabel(line.trimStart()));
  if (!content.length || !infoHeading.test(content[0].trimStart())) return false;
  const margin = content[0].search(/\S/u);
  return content.every(line => {
    const trimmed = line.trimStart();
    return Math.abs(line.search(/\S/u) - margin) <= 1 && cells(line).length === 1 &&
      (sterlingNote.test(trimmed) || plainProse(trimmed));
  });
}

/** Reads Poppler `pdftotext -layout -enc UTF-8` text. Returns all reconciled GBP rows, or undefined
 * for an unrecognized or ambiguous document. No I/O. Callers apply the PDF and CSV import limits. */
export function parseGroupedStatement(text: string, currency: Currency): Statement | undefined {
  // GBp is a scale marker for pence, not a case variant of the pound code GBP.
  if (currency !== "GBP" || /\bGBp\b/u.test(text) ||
      /(?!£)\p{Sc}|[^\S \n\f]|[\u0000-\u0008\u000e-\u001f\u007f\uFFFD]|[\u{10000}-\u{10FFFF}]/u.test(text)) return;
  const pages = text.split("\f");
  if (pages.pop() !== "" || !pages.length) return;
  const rows: GroupedRow[] = [];
  const summary: Summary = { identifiers: new Map() };
  let info = false, carried = false, expectsTable = false;
  let startsWithCarry = false, firstPageNumbered = false;
  let initial: bigint | undefined, running: bigint | undefined;
  let paidIn = 0n, paidOut = 0n;
  let day: string | undefined;
  let columns: TextColumns | undefined;
  for (const [p, page] of pages.entries()) {
    const isPageLabel = (text: string) => {
      const match = pageLabel.exec(text);
      const valid = !!match && Number(match[1]) === p + 1 && (!match[2] || Number(match[2]) === pages.length);
      if (valid && p === 0) firstPageNumbered = true;
      return valid;
    };
    const lines = page.split("\n");
    const head = lines.findIndex(line => headings.test(line));
    if (head < 0) {
      if (initial === undefined || expectsTable || !informational(lines, isPageLabel)) return;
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
        if (isPageLabel(trimmed)) continue;
        if (nextPage.test(trimmed)) {
          if (!carried || p === pages.length - 1) return;
          expectsTable = true;
          continue;
        }
        if (!informational(lines.slice(i), isPageLabel)) return;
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
      startsWithCarry && !firstPageNumbered && !(summary.opening !== undefined && hasTotals) ||
      carried && !(summary.closing !== undefined && hasTotals) ||
      summary.opening !== undefined && summary.opening !== initial ||
      summary.closing !== undefined && summary.closing !== running || summary.in !== undefined && summary.in !== paidIn ||
      summary.out !== undefined && summary.out !== paidOut ||
      summary.period && rows.some(([date]) => date < summary.period![0] || date > summary.period![1])) return;
  return { rows, openingMinor: initial, closingMinor: running };
}
