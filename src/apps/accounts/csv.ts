import { AccountsError, currencies, key, maxMinor, validDay, type Currency } from "./model.ts";

export const maxCsvBytes = 512 * 1024;
export const maxImportRows = 2_000;
export const maxBatchFiles = 12;
export const maxBatchCsvBytes = 2 * 1024 * 1024;
export const errorLimit = 12;

// Import only these fields. Unknown columns (balances, addresses, etc.) are discarded.
const headers = {
  datetime: ["datetime", "date", "transaction date"],
  details: ["details", "payment details", "description"],
  paymentType: ["payment type", "type"],
  amount: ["amount"],
  amountIn: ["amount in", "credit"],
  amountOut: ["amount out", "debit"],
  sourceId: ["transaction id", "bank transaction id"],
  currency: ["currency", "currency code"],
} as const;

export type Original = {
  datetime: string; day: string; paymentType: string; details: string;
  amountIn: number; amountOut: number; sourceId: string | null;
};
export type StatementRow = Original & { line: number; statementTime: string | null };

/** RFC-style comma, quote and newline handling, preserving newlines inside quoted fields. */
function* records(source: string) {
  const csv = source.replace(/^\uFEFF/u, "");
  let fields: string[] = [];
  let field = "";
  let state: "start" | "plain" | "quoted" | "afterQuote" = "start";
  let line = 1;
  let firstLine = 1;
  const error = (message: string) => new AccountsError(`CSV line ${line}: ${message}`);
  function endField() {
    fields.push(field);
    if (fields.length > 80) throw error("Use at most 80 columns.");
    field = "";
    state = "start";
  }
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (char === "\n" || char === "\r") {
      const newline = char === "\r" && csv[i + 1] === "\n" ? char + csv[++i] : char;
      if (state === "quoted") field += newline;
      else {
        if (fields.length || state !== "start") {
          endField();
          if (fields.length !== 1 || fields[0].trim()) yield { line: firstLine, fields };
          fields = [];
        }
        firstLine = line + 1;
      }
      line++;
    } else if (state === "quoted") {
      if (char === '"') {
        if (csv[i + 1] === '"') { field += char; i++; }
        else state = "afterQuote";
      } else field += char;
    } else if (char === ",") {
      endField();
    } else if (char === '"' && state === "start") {
      state = "quoted";
    } else {
      if (state === "afterQuote") throw error("Only a comma or newline can follow a closing quote.");
      if (char === '"') throw error("Quote the whole field and escape interior quotes with two quotes.");
      field += char;
      state = "plain";
    }
  }
  if (state === "quoted") throw new AccountsError(`CSV line ${firstLine}: Quoted field was not closed.`);
  if (fields.length || state !== "start") {
    endField();
    if (fields.length !== 1 || fields[0].trim()) yield { line: firstLine, fields };
  }
}

function datetimeOf(input: string) {
  const text = input.trim();
  const iso = /^(?<day>[1-9]\d{3}-\d{2}-\d{2})(?:T(?<hour>[01]\d|2[0-3]):(?<minute>[0-5]\d)(?::(?<second>[0-5]\d)(?:\.(?<fraction>\d{1,9}))?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)?)?$/u.exec(text)?.groups;
  if (!iso || !validDay(iso.day) || /[+-]14:(?!00$)/u.test(text)) {
    throw new AccountsError("Date must be YYYY-MM-DD or an ISO datetime such as 2026-02-07T10:15:00+00:00.");
  }
  // Fixed-width local time for sorting only. Keep the original datetime and leave date-only times unknown.
  const { day, hour, minute, second = "00", fraction = "" } = iso;
  const statementTime = hour === undefined ? null : hour + minute + second + fraction.padEnd(9, "0");
  return { datetime: text, day, statementTime };
}

function minorUnits(input: string, digits: number, label: string, signed: boolean) {
  const parts = /^([+-]?)(\d{1,12})(?:\.(\d+))?$/u.exec(input.trim());
  if (!parts || !signed && parts[1] || (parts[3]?.length ?? 0) > digits) {
    throw new AccountsError(`${label} must be ${signed ? "a signed" : "a non-negative"} plain decimal with at most ${digits} fractional digits (no currency symbols or grouping).`);
  }
  const minor = Number(parts[2] + (parts[3] ?? "").padEnd(digits, "0"));
  if (minor > maxMinor) throw new AccountsError(`${label} exceeds the ${maxMinor} minor-unit limit.`);
  return parts[1] === "-" ? -minor : minor;
}

function textField(text: string, label: string, max: number, multiline = false) {
  if (text.length > max || !text.isWellFormed() || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u).test(text)) {
    throw new AccountsError(`${label} must be ${multiline ? "text" : "single-line text"} up to ${max} characters.`);
  }
  return text;
}

export function parseCsv(source: unknown, currency: Currency) {
  if (typeof source !== "string" || !source.isWellFormed() || Buffer.byteLength(source) > maxCsvBytes) {
    throw new AccountsError(`Choose a UTF-8 CSV at most ${maxCsvBytes / 1024} KiB.`);
  }
  const iterator = records(source);
  const header = iterator.next().value;
  if (!header) throw new AccountsError("The CSV is empty. Include a header and at least one transaction.");
  const names = header.fields.map(field => key(field.replaceAll("_", " ")));
  const column = (field: keyof typeof headers) => {
    const aliases: readonly string[] = headers[field];
    const matches = names.flatMap((name, i) => aliases.includes(name) ? [i] : []);
    if (matches.length > 1) throw new AccountsError(`Use only one column for ${aliases[0]}.`);
    return matches[0] ?? -1;
  };
  const date = column("datetime");
  const details = column("details");
  const payment = column("paymentType");
  const id = column("sourceId");
  const currencyColumn = column("currency");
  const signed = column("amount");
  const incoming = column("amountIn");
  const outgoing = column("amountOut");
  if (date < 0 || details < 0 || (signed < 0 ? incoming < 0 || outgoing < 0 : incoming >= 0 || outgoing >= 0)) {
    throw new AccountsError("Include datetime (or date), details (or description), and either amount or both amount_in and amount_out.");
  }
  const rows: StatementRow[] = [];
  const errors: string[] = [];
  let rowCount = 0;
  let invalid = 0;
  for (const { line, fields } of iterator) {
    if (++rowCount > maxImportRows) throw new AccountsError(`Use at most ${maxImportRows} data rows per CSV.`);
    try {
      if (fields.length !== names.length) throw new AccountsError(`Expected ${names.length} columns, got ${fields.length}. Quote values containing commas.`);
      if (currencyColumn >= 0 && fields[currencyColumn].trim().toUpperCase() !== currency) {
        throw new AccountsError(`Currency must be ${currency} for every row in this file.`);
      }
      const when = datetimeOf(fields[date]);
      const descriptor = textField(fields[details], "Details", 1_000, true);
      if (!descriptor.trim()) throw new AccountsError("Details cannot be blank.");
      const paymentType = textField(fields[payment] ?? "", "Payment type", 80);
      const rawId = textField(fields[id] ?? "", "Transaction ID", 120);
      const sourceId = rawId.trim() ? rawId : null;
      const digits = currencies[currency];
      const amount = signed >= 0 ? minorUnits(fields[signed], digits, "Amount", true) : 0;
      const amountIn = signed >= 0 ? Math.max(amount, 0) : minorUnits(fields[incoming].trim() || "0", digits, "Amount in", false);
      const amountOut = signed >= 0 ? Math.max(-amount, 0) : minorUnits(fields[outgoing].trim() || "0", digits, "Amount out", false);
      if ((amountIn === 0) === (amountOut === 0)) throw new AccountsError("Provide nonzero money in or money out, not both.");
      rows.push({ line, ...when, details: descriptor, paymentType, amountIn, amountOut, sourceId });
    } catch (error) {
      if (!(error instanceof AccountsError)) throw error;
      invalid++;
      if (errors.length < errorLimit) errors.push(`Line ${line}: ${error.message}`);
    }
  }
  if (!rowCount) throw new AccountsError("Include at least one transaction below the header.");
  return { rows, errors, invalid, rowCount };
}

export function original(row: Original) {
  return [row.datetime, row.details, row.paymentType, row.amountIn, row.amountOut, row.sourceId];
}
