import { validDay } from "./model.ts";

type Cell = { text: string; start: number; end: number };
type Money = { decimal: string; minor: bigint };
const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".toLowerCase().split(" ");
const datePart = "[0-9]{1,2} +[A-Za-z]{3}";
const yearPart = "(?:[0-9]{4}|[0-9]{2})";
export const printedDate = new RegExp(`^(${datePart}) +(${yearPart})$`, "iu");
const printedPeriod = new RegExp(`^(?:Statement period:? +)?(${datePart})(?: +(${yearPart}))? +to +(${datePart}) +(${yearPart})$`, "iu");
export function dayOf(date: string, year: string) {
  const [day, month] = date.toLowerCase().split(/ +/u);
  const n = months.indexOf(month) + 1;
  const iso = `${year.length === 2 ? "20" + year : year}-${String(n).padStart(2, "0")}-${day.padStart(2, "0")}`;
  return validDay(iso) ? iso : undefined;
}

export function money(text: string) {
  const value = /^(-?)(\d{1,12}|\d{1,3}(?:,\d{3}){1,3})\.(\d{2})$/u.exec(text);
  if (!value) return;
  const [, sign, pounds, pennies] = value;
  const digits = pounds.replaceAll(",", "");
  return { decimal: sign + digits + "." + pennies, minor: BigInt(sign + digits + pennies) };
}

export function cells(line: string): Cell[] {
  return [...line.matchAll(/\S+(?: \S+)*/gu)].map(m => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
}

export const pageLabel = /^Page(?: +(?:Number|No\.?))? *[:#]? +(\d+)(?: *(?:of|\/) *(\d+))?$/iu;
const sheetNumber = "Sheet\\b(?: +(?:Number|No\\.?))? *[:#]? *\\d+";
const printedPageCue = new RegExp(`^(?:(?:Statement +)?(?:Page\\b|${sheetNumber})|Pg\\b)|\\b(?:Page +\\d+|${sheetNumber}) *(?:of|/) *\\d+`, "iu");
const pageCue = /^(?:\d+ *(?:of|\/) *\d+$)|\b(?:page|sheet) +\d/iu;
const nextPage = /^\(?(?:continued|continues) +on +(?:the +)?next +page\)?\.?$/iu;
const continuationCue = /\b(?:continued|continues|continuation|overleaf|next +page)\b/iu;
const infoHeading = /^(?:Important information(?: about your account)?|About your statement|Interest(?: rates| information)?|Help(?: and contact)?|Contact(?: us)?|Getting in touch|Financial Services Compensation Scheme)$/iu;
const summaryTitle = /^Account Summary$/iu;
const summarySlot = "Opening Balance|Closing Balance|Payments In|Payments Out|Overdraft Limit";
const summaryLabel = new RegExp(`^(?:${summarySlot}):?$`, "iu");
const summaryLine = new RegExp(`^(${summarySlot}):? +£?([-\\d,.]+)$`, "iu");
const summaryKeys = { "opening balance": "opening", "closing balance": "closing", "payments in": "in", "payments out": "out" } as const;
const identityLabels = "Sort *code|(?:Account|Acct\\.?|A/C) +(?:number|no)|IBAN|BIC";
const identifier = new RegExp(`^(?:(?:Your|UK) +)?(${identityLabels}|Contact +(?:tel|us)|Text +phone)\\b\\.? *:? *(.*)$`, "iu");
const identityCue = new RegExp(`\\b(?:${identityLabels}|Account Name|Sheet Number|Branch Identifier Code)\\b|\\b(?:Account|Acct\\.?|A/C) *(?:[:#]|\\d)`, "iu");
const identityStrip = /^(Account Name) {2,}(Sort Code) {2,}(Account Number) {2,}(Sheet Number)$/iu;
const idCaption = /^(International Bank Account Number|Branch Identifier Code):?$/iu;
// Only these isolated shapes stand in for a withheld identifier. They are not identity evidence.
const redacted = /^(?:\[REDACTED\]|REDACTED|[X*•●#]{4,22}|GB[X*•●#]{20}|[X*•●#]{4}GB[X*•●#]{2,5})$/iu;
const identifierValues: Readonly<Record<string, RegExp>> = {
  sortcode: /^\d{2}(?:[- ]?\d{2}){2}$/u,
  accountnumber: /^(?:\d{8}|\d{4} +\d{4})$/u,
  contacttel: /^\+?[\d() -]{7,24}$/u,
  contactus: /^\+?[\d() -]{7,24}$/u,
  textphone: /^\+?[\d() -]{7,24}$/u,
  iban: /^GB\d{2} *[A-Z]{4} *(?:\d{4} *){3}\d{2}$/iu,
  bic: /^[A-Z]{4}GB[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/iu,
};
const isoCurrencies = Intl.supportedValuesOf("currency").filter(code => code !== "GBP");
// Intl omits some ISO unit codes and printing conventions.
const currencyCodes = new Set([...isoCurrencies, "XAU", "XAG", "XPD", "XPT", "XTS", "XXX", "RMB", "CNH", "GBX",
  "BTC", "XBT", "ETH", "USDC", "USDT"]);
const nonSterlingNames = new Set(isoCurrencies.flatMap(code => {
  const format = new Intl.NumberFormat("en-GB", {
    style: "currency", currency: code, currencyDisplay: "name", minimumFractionDigits: 0,
  });
  return [1, 2].map(n => format.formatToParts(n).find(part => part.type === "currency")!.value);
}));
const regexWord = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
// Bare unit names such as "peso" occur in denomination slots, but others such as
// "won" and "marks" are ordinary prose elsewhere. Derive them from the same catalog.
const nonSterlingUnits = new Set([...nonSterlingNames].map(name => name.toLowerCase().split(" ").at(-1)!)
  .filter(unit => /^\p{L}+$/u.test(unit) && !/^pounds?$/u.test(unit)));
const unitName = `(?:${[...nonSterlingUnits].map(regexWord).join("|")}|bitcoin|ether|tether)`;
const currencyNames = `(?:${[...nonSterlingNames].map(regexWord).join("|")}|dollars?|euros?|yen|yuan|francs?|rupees?)`;
const namedCurrency = new RegExp(`\\b${currencyNames}\\b`, "iu");
const denominationCue = /\b(?:currenc(?:y|ies)|denominat\w*|ccy|pence|penn(?:y|ies)|cents?|hundredths?|thousand(?:th)?s?|millions?|(?:minor +|sub)units?)\b|\b(?:account|statement) +(?:is +)?(?:in|uses)\b|\b(?:shown|stated|quoted|expressed|printed|presented|reported|given|settled|recorded|set +out) +(?:in|as)\b|\b(?:in|as) +p\b/iu;
const statedUnitCode = /\b(?:in|as) +([A-Z]{3})(?: +only)?(?: *[)\]])?[.,;]?$/giu;
// These actual currency codes can also be words or names. Outside a denomination slot,
// don't turn e.g. "in all cases", "Bob", or "try" into evidence of a foreign currency.
const ordinaryCodeWords = new Set(["all", "bam", "bob", "cad", "cop", "cup", "gel", "mad", "mop", "pen", "ron", "rub", "sos", "top", "try"]);
const sterling = "(?:GBP|Sterling|British +Pounds?|Pounds? +Sterling)";
const codeToken = "[A-Z][A-Z0-9]{2,4}";
const paymentLabels = "transactions?|payments?|debits?|credits?";
const unitConnector = "(?: *[:=–—−-]| +(?:(?:can|may|must|should|will) +)?uses?\\b|" +
  " +(?:(?:is|are|was|were|(?:can|may|must|should|will) +be) +)?(?:(?:made|booked|posted|processed|paid|charged) +)?(?:in|as)\\b)";
const transactionUnitCode = new RegExp(`\\b(?:${paymentLabels})${unitConnector} *(?:[\\[(] *)?(${sterling}|${unitName}|${codeToken})(?![\\p{L}\\p{N}_])`, "giu");
const unfinishedUnit = new RegExp(`(?:(?:^|[.!?:;] +)(?:All +)?|\\bAll +)(?:${paymentLabels})${unitConnector}(?: *[\\[(])? *$`, "iu");
const leadingUnitCode = new RegExp(`^(?:(in|as|uses?) +)?(${unitName}|${codeToken})(?![\\p{L}\\p{N}_])`, "iu");
// Don't turn conjunctions, dates or common modifiers in payment prose into unit codes.
// "Payments In and Payments Out" and "payments in the app" are not unit claims.
const proseUnitWord = (word: string) => months.includes(word.toLowerCase()) ||
  /^(?:and|the|any|our|its|his|her|one|two|this|that|your|their|these|those|each|cash|full|store|march|april|june|july)$/iu.test(word);
const amountLabels = "amounts?|balances?|figures?|values?|totals?|units?";
const amountLabel = new RegExp(`\\b(?:${amountLabels})\\b`, "iu");
function currencyCue(text: string) {
  if (denominationCue.test(text)) return true;
  const field = amountLabel.exec(text);
  return !!field && /^(?: *[:=–—-]| +(?:is|are|p)\b)|\b(?:in|as)\b/iu.test(text.slice(field.index + field[0].length));
}
const sterlingNote = new RegExp(`^(?:Currency:? *|(?:Account|Statement) +(?:is +)?in +|(?:All +)?(?:(?:Statement|Transaction) +)?(?:amounts|balances|figures|values)(?: +(?:are +)?(?:(?:shown|stated|denominated) +)?in)? *:? +)${sterling}$`, "iu");
const sterlingUnit = new RegExp(`^ *${sterling} *$`, "iu");
const unitQualifier = new RegExp(`\\b(?:(?:account|statement)(?: +(?:details|summary))?|${amountLabels}|${paymentLabels}) *([\\[(])([^\\])]*)([\\])]|$)`, "giu");
const markedCurrencyCode = /(?:[\[(] *|[:=] *)([A-Z]{3})\b/giu;
const accountTitle = "(?:(?:current|savings|checking) +)?(?:account|statement)";
// A known denomination can precede product wording without relying on the product's name.
const namedForeignTitle = new RegExp(`\\b(${unitName}|${[...currencyCodes].join("|")}) +` +
  `(?:[\\p{L}][\\p{L}'’&-]* +){0,5}?(?:account|statement)\\b`, "giu");
const ordinaryAccountReference = (text: string, unit: string, end: number) =>
  /^all$/iu.test(unit) && /^ +account +(?:holders?|owners?|users?)\b/iu.test(text.slice(end));
const headingPrefix = (text: string, start: number) => start === 0 || /^(?:[\p{Lu}][\p{L}'’&-]* +){1,4}$/u.test(text.slice(0, start));
function hasForeignTitle(text: string) {
  return [...text.matchAll(namedForeignTitle)].some(match => {
    // Restrict loose word sequences to heading context, not a mention in mid-sentence.
    return headingPrefix(text, match.index) && !ordinaryAccountReference(text, match[1], match.index + match[1].length);
  });
}
const titlePrefixCode = new RegExp(`\\b(${codeToken})(?= +(?:[\\p{L}][\\p{L}'’&-]* +){0,5}?(?:account|statement)\\b)`, "giu");
const titleSuffixUnit = new RegExp(`\\b${accountTitle}(?: +details)? *[:=–—−-] *(${sterling}|${unitName}|${codeToken})(?![\\p{L}\\p{N}_])`, "giu");
function validTitleCode(code: string) {
  const upper = code.toUpperCase();
  // An uppercase code in a title isn't harmless just because ISO doesn't list it.
  const codeLike = currencyCodes.has(upper) || code === upper && !proseUnitWord(code);
  return !codeLike || sterlingUnit.test(code);
}
const bareCurrencyCode = new RegExp(`\\b${codeToken}\\b`, "giu");
const standaloneCurrencyCode = /^([A-Z]{3})(?: +(?:only|unless\b.*))?[.,;]?$/giu;
// Brochure prose can mention payment columns, but not reproduce their captions or numeric rows.
const tableCaption = /^(?:Date|Payment type and details|Paid in|Paid out|Balance|Balance (?:brought|carried) forward|Opening Balance|Closing Balance|Payments In|Payments Out)$/iu;
const tableCue = /\b(?:Date +Payment|Payment +type +and +details|Paid +in|Paid +out|Balance +(?:brought|carried) +forward|Opening +balance|Closing +balance|Payments +in|Payments +out)\b/iu;
const hasNumber = /\p{N}/u;
const numericCue = /^(?:[-+]?\p{N}|Statement +(period|date)\b)|\p{N}[.,]\p{N}|£ *[-+]?\p{N}|\p{N} *%/iu;
const hasForeignCode = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].some(match => currencyCodes.has((match[1] ?? match[0]).toUpperCase()));
const couldBeAlternativeUnit = (unit: string) => !sterlingUnit.test(unit) && !proseUnitWord(unit);
const unverifiedTransactionUnit = (text: string) => [...text.matchAll(transactionUnitCode)].some(([, unit]) => couldBeAlternativeUnit(unit));
const bareForeignCode = (text: string) => [...text.matchAll(bareCurrencyCode)].some(([code]) =>
  currencyCodes.has(code.toUpperCase()) && (code === code.toUpperCase() || !ordinaryCodeWords.has(code.toLowerCase())));
// An unmistakable code can occur in prose without a particular verb or punctuation.
// For word-like codes use ISO capitalization or an explicit denomination context.
const safeDenomination = (text: string) => !currencyCue(text) && !namedCurrency.test(text) && !hasForeignTitle(text) &&
  !bareForeignCode(text) && !hasForeignCode(text, markedCurrencyCode) &&
  !hasForeignCode(text, standaloneCurrencyCode) && !hasForeignCode(text, statedUnitCode) && !unverifiedTransactionUnit(text) &&
  [...text.matchAll(titlePrefixCode)].every(match => {
    const end = match.index + match[0].length;
    return !headingPrefix(text, match.index) || validTitleCode(match[1]) || ordinaryAccountReference(text, match[1], end);
  }) &&
  [...text.matchAll(titleSuffixUnit)].every(([, unit]) => sterlingUnit.test(unit)) &&
  [...text.matchAll(unitQualifier)].every(([, open, unit, close]) => (open === "(" ? close === ")" : close === "]") &&
    sterlingUnit.test(unit.trimStart().replace(/^(?:in|as) +/iu, "")));

const streetAddress = /^[1-9]\d{0,4}[A-Z]? +[\p{L}][\p{L} .’'-]* +(?:Avenue|Approach|Close|Court|Drive|Gardens|Grove|Hill|Lane|Place|Road|Square|Street|Terrace|Way)$/iu;
const plainProse = (text: string, verifiedAddress = false) => /\p{L}/u.test(text) && !tableCaption.test(text) && !tableCue.test(text) &&
  (verifiedAddress || !numericCue.test(text)) &&
  !summaryTitle.test(text) && !/^Overdraft Limit\b/iu.test(text) &&
  !continuationCue.test(text) && !printedPageCue.test(text) && !pageCue.test(text) && !identityCue.test(text) &&
  (!identifier.test(text) || /^Contact us$/iu.test(text)) && !identifierValues.iban.test(text) && !identifierValues.bic.test(text) &&
  safeDenomination(text);

type SummaryKey = (typeof summaryKeys)[keyof typeof summaryKeys];
export type Summary = Partial<Record<SummaryKey, bigint>> & {
  period?: [string, string]; identifiers: Map<string, string>; stripPages: number; lastSheet?: bigint;
};
type PageLabel = (text: string) => boolean;
const near = (a: number, b: number) => Math.abs(a - b) <= 2;
const aligned = (a: Cell, b: Cell) => near(a.start, b.start) || near(a.end, b.end) || near((a.start + a.end) / 2, (b.start + b.end) / 2);

function ambiguousRegions(rows: Cell[][]) {
  let previous: Cell[] = [];
  const columnTails = new Map<number, string>();
  for (const fields of rows) {
    if (!fields.length) continue;
    // No envelope slot needs more cells than a split pair of labels and values plus an
    // independent margin. Bound the scan before comparing adjoining fragments.
    if (fields.length > 5) return true;
    // A complete summary caption/value pair is not a denomination fragment. Otherwise an
    // unresolved unit label must fall back, even if an unrelated column fills the next row.
    const openFields = fields.filter((field, i) => !fields[i + 1] || !summaryLabel.test(field.text) ||
      !summaryLine.test(`${field.text} ${fields[i + 1].text}`));
    if (openFields.some(field => unfinishedUnit.test(field.text))) return true;
    // Within a column, a claim can wrap around an empty region on the next physical
    // row. Keep short tails, without mixing independently aligned cells on one row.
    const tails: [number, string][] = [];
    for (const field of openFields) {
      let tail = "";
      for (const shift of [0, -1, 1, -2, 2]) {
        const earlier = columnTails.get(field.start + shift);
        if (earlier !== undefined) { tail = earlier; break; }
      }
      const joined = tail ? `${tail} ${field.text}` : field.text;
      if (unverifiedTransactionUnit(joined)) return true;
      tails.push([field.start, joined.slice(-160)]);
    }
    for (const [start, tail] of tails) columnTails.set(start, tail);
    // An adjacent fragment can complete a denomination claim, even with a hanging indent.
    if (fields.some((field, i) => {
      const unit = leadingUnitCode.exec(field.text);
      return unit && couldBeAlternativeUnit(unit[2]) && [...previous, ...fields.slice(0, i)].some(other => {
        const slot = unit[1] ? `${other.text} ${unit[1]}` : other.text;
        return unverifiedTransactionUnit(`${other.text} ${field.text}`) ||
          /(?:\b(?:in|as)|[:=])$/iu.test(slot) && currencyCue(slot);
      });
    })) return true;
    previous = openFields;
  }
  return false;
}

function addressOrProse(text: string) {
  // Recognize only conventional numbers in otherwise unlabelled metadata. Exact labelled
  // numeric fields (totals, contacts, identity etc.) are validated in their own slots.
  const address = text.replace(/^(?:(?:Registered|Head|Main) +)?Office(?: +address)? *:? +/iu, "")
    .replace(/\b[A-Z]{1,2}\d[A-Z\d]? +\d[A-Z]{2}$/iu, "").trim();
  const parts = address.split(/ *, */u);
  return parts.every(part => !hasNumber.test(part) || streetAddress.test(part)) && plainProse(text, parts.some(part => streetAddress.test(part)));
}

export function confirmedEnvelope(summary: Summary, tablePages: number) {
  // The table parser verifies all four amounts against the reconciled rows before returning them.
  return tablePages > 0 && summary.stripPages === tablePages &&
    summary.opening !== undefined && summary.closing !== undefined && summary.in !== undefined && summary.out !== undefined;
}
function matchIdentifier(summary: Summary, label: string, value: string) {
  const key = label.toLowerCase().replace(/[ .]/gu, "").replace(/^(?:acct|a\/c)/u, "account").replace(/^accountno$/u, "accountnumber");
  if (!identifierValues[key].test(value)) return false;
  if (key.startsWith("contact") || key === "textphone") return true;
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
export function preamble(lines: string[], summary: Summary, isPageLabel: PageLabel, continuation?: [number, number]) {
  // Consume only exact slots. Keep positional cells so a caption cannot borrow a value from
  // the other column or from a later physical line.
  const regions = lines.map(cells);
  if (ambiguousRegions(regions)) return false;
  let strip = false, inSummary = false, summaryEdge: number | undefined;
  const captions = new Set<string>();
  function note(text: string, end: number) {
    if (summaryTitle.test(text)) {
      if (inSummary) return false;
      inSummary = true;
      return true;
    }
    const total = summaryLine.exec(text);
    if (total) {
      const value = money(total[2]);
      if (!value || inSummary && summaryEdge !== undefined && !near(end, summaryEdge)) return false;
      if (inSummary) summaryEdge ??= end;
      const key = summaryKeys[total[1].toLowerCase() as keyof typeof summaryKeys];
      if (!key) return inSummary && value.minor >= 0n; // Optional Overdraft Limit is not a balance or a payment.
      if (summary[key] !== undefined && summary[key] !== value.minor) return false;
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
    if (id && id[2]) return matchIdentifier(summary, id[1], id[2]);
    return sterlingNote.test(text) || isPageLabel(text);
  }
  for (const [i, fields] of regions.entries()) {
    if (!fields.length) continue;
    if (identityStrip.test(lines[i].trim())) {
      const [name, sort, account, sheet, extra] = regions[i + 1] ?? [];
      if (strip || extra || !sheet || ![name, sort, account, sheet].every((field, j) => aligned(field, fields[j])) ||
          !plainProse(name.text) || !/^\d{8}$/u.test(account.text) || !/^[1-9]\d{0,8}$/u.test(sheet.text) ||
          !matchIdentifier(summary, "Sort Code", sort.text) || !matchIdentifier(summary, "Account Number", account.text)) return false;
      const ordinal = BigInt(sheet.text);
      if (summary.lastSheet !== undefined && ordinal !== summary.lastSheet + 1n) return false;
      summary.lastSheet = ordinal;
      summary.stripPages++;
      strip = true;
      regions[i + 1] = [];
      continue;
    }
    // Some Poppler layouts split long names and numbers at an unusually wide word gap. Apart
    // from the named slots below, don't join independent fields to make them look like prose.
    let notes = 0;
    const prose: Cell[] = [];
    for (let j = 0; j < fields.length; j++) {
      const field = fields[j];
      const caption = idCaption.exec(field.text);
      if (caption) {
        const key = /^International/iu.test(caption[1]) ? "iban" : "bic";
        const next = regions[i + 1];
        const candidates = next?.filter(cell => aligned(field, cell));
        if (captions.has(key) || candidates?.length !== 1) return false;
        const value = candidates[0];
        if (!redacted.test(value.text.replaceAll(" ", "")) && !matchIdentifier(summary, key, value.text)) return false;
        next.splice(next.indexOf(value), 1);
        captions.add(key);
        notes++;
        continue;
      }
      const adjacent = fields[j + 1];
      const label = identifier.exec(field.text);
      if (adjacent && (summaryLabel.test(field.text) || label?.[2] === "" && /^[\d+(-]/u.test(adjacent.text) ||
          /^Currency:?$/iu.test(field.text))) {
        if (!note(`${field.text} ${adjacent.text}`, adjacent.end)) return false;
        j++;
        notes++;
      } else if (note(field.text, field.end)) {
        notes++;
      } else {
        // Unlabelled text at either page's body columns might be an orphaned detail wrap.
        if (continuation && field.start >= continuation[0] && field.start <= continuation[1] || !addressOrProse(field.text)) return false;
        prose.push(field);
      }
    }
    if (prose.length > 1 || prose.length && fields.length > 1 && !notes) return false;
  }
  return true;
}

const important = /^Important information about [\p{L}][\p{L} '’&-]*$/iu;
const paymentsHeading = /^Payments and [\p{L}][\p{L} '’&-]*$/iu;
const proseReference = /\b(?:pages? +\d+(?: +(?:and|to) +\d+)?|\d{1,2} +(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?: +\d{4})?|\d{1,3} +(?:(?:working|business) +)?(?:hours?|days?|weeks?|months?|years?))\b/giu;
const onlyProseReferences = (text: string) => !hasNumber.test(text.replace(proseReference, ""));
const brochureProse = (text: string) => /^\p{L}/u.test(text) && !tableCaption.test(text) && !numericCue.test(text) &&
  onlyProseReferences(text) &&
  !/\b(?:Payment type and details|Balance (?:brought|carried) forward)\b/iu.test(text) &&
  !printedPageCue.test(text) && !continuationCue.test(text) && !identityCue.test(text) && safeDenomination(text);

// The sole numeric exception in brochure prose is one bounded, captioned pair of rate columns.
const rateValue = /^(?:(?:All balances|(?:Un)?arranged overdraft|Overdraft|(?:Credit|Debit|Variable) interest|(?:Variable )?Rate) +)?\d{1,3}(?:\.\d{1,3})? *%$/iu;
function rates(row: Cell[], headings: Cell[]) {
  const right = row.findIndex(cell => near(cell.start, headings[1].start));
  return right > 0 && near(row[0].start, headings[0].start) &&
    [row.slice(0, right), row.slice(right)].every(column => column.length <= 2 && rateValue.test(column.map(c => c.text).join(" ")));
}

function brochure(content: Cell[][], trailingPage: boolean) {
  const [heading, ...body] = content;
  if (trailingPage) {
    const [left, right] = heading;
    if (heading.length !== 2 || !/^Interest$/iu.test(left.text) || !paymentsHeading.test(right.text) ||
        !safeDenomination(right.text) || !body.length) return false;
    return body.every(fields => {
      const [first, second] = fields;
      if (fields.length > 2 || (second ? !near(first.start, left.start) || !near(second.start, right.start) :
        !near(first.start, left.start) && !near(first.start, right.start))) return false;
      return fields.every(cell => brochureProse(cell.text));
    });
  }
  if (heading.length !== 1 || !important.test(heading[0].text) || !safeDenomination(heading[0].text) || !body.length) return false;
  let rateColumns: Cell[] | undefined;
  let rateRows = 0;
  for (const fields of body) {
    if (rateColumns) {
      if (++rateRows > 4 || !rates(fields, rateColumns)) return false;
    } else if (fields.length === 2 && /^Credit Interest Rates$/iu.test(fields[0].text) && /^Debit Interest Rates$/iu.test(fields[1].text) &&
        near(fields[0].start, heading[0].start)) {
      rateColumns = fields;
    } else if (fields.length !== 1 || !near(fields[0].start, heading[0].start) || !brochureProse(fields[0].text)) {
      return false;
    }
  }
  return !rateColumns || rateRows > 0;
}

export function readFooter(lines: string[], summary: Summary, tablePages: number, isPageLabel: PageLabel, trailingPage: boolean) {
  const content = lines.map(cells).filter(fields => fields.length);
  if (ambiguousRegions(content)) return;
  const allowBrochure = confirmedEnvelope(summary, tablePages);
  const rest: Cell[][] = [];
  for (const [i, fields] of content.entries()) {
    const label = fields.find(field => pageLabel.test(field.text));
    if (!label) {
      rest.push(fields);
      continue;
    }
    if (!isPageLabel(label.text)) return;
    if (fields.length === 1) continue;
    if (!allowBrochure || i !== content.length - 1 || fields.length !== 2 || !addressOrProse(fields.find(field => field !== label)!.text)) return;
  }
  if (!rest.length) return trailingPage ? undefined : "empty";
  const [first] = rest[0];
  if (!trailingPage && rest.length === 1 && rest[0].length === 1 && nextPage.test(first.text)) return "next";
  if (infoHeading.test(first.text) && rest.every(fields => fields.length === 1 && Math.abs(fields[0].start - first.start) <= 1 &&
      (sterlingNote.test(fields[0].text) || plainProse(fields[0].text) && onlyProseReferences(fields[0].text)))) return "information";
  if (allowBrochure && brochure(rest, trailingPage)) return "information";
}
