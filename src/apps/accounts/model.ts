export const taxonomy = {
  Income: ["Salary & wages", "Bonus", "Freelance", "Benefits", "Interest & dividends", "Other"],
  Household: ["Rent or mortgage", "Utilities", "Groceries", "Home goods", "Home maintenance", "Home insurance", "Hosting & entertaining", "Other"],
  Personal: ["Clothing", "Dining & takeaway", "Coffee & snacks", "Gym & fitness", "Grooming", "Non-entertainment subscriptions", "Other"],
  Kids: ["Toys", "Clubs & activities", "Clothing", "Babysitting & childcare", "School & education", "Other"],
  Transport: ["Public transit", "Fuel & charging", "Parking & tolls", "Taxis & rideshare", "Car maintenance", "Car insurance", "Car payments", "Other"],
  Travel: ["Flights", "Hotels", "Car hire", "Other trip transport", "Other"],
  Entertainment: ["Streaming & media subscriptions", "Shows & events", "Games & hobbies", "Other"],
  Health: ["Medical", "Dental", "Vision", "Pharmacy", "Health insurance", "Other"],
  Giving: ["Gifts", "Charity", "Other"],
  Financial: ["Bank & card fees", "Borrowing interest", "Taxes", "Other"],
} as const;

export const currencies = { GBP: 2, EUR: 2, USD: 2, CAD: 2, AUD: 2, NZD: 2, CHF: 2, DKK: 2, NOK: 2, SEK: 2,
  JPY: 0, KRW: 0, KWD: 3 } as const;
export type Currency = keyof typeof currencies;

export const kinds = {
  unassigned: "Unassigned", income: "Income", expense: "Expense", refund: "Refund",
  transfer: "Transfer / card repayment", savings: "Savings (savings-account side)",
} as const;
export type Kind = keyof typeof kinds;
export type Provenance = "review" | "automatic" | "approved";
export type Fields = { kind: Kind; category: string | null; subcategory: string | null; merchant: string | null };

export const maxLedger = 50_000;
// Even the gross sum of every ledger row stays below Number.MAX_SAFE_INTEGER and SQLite's integer limit.
export const maxMinor = 90_000_000_000;
export const maxName = 80;
const categorizedKinds: readonly Kind[] = ["income", "expense", "refund"];
export const needsReviewSQL = `(kind = 'unassigned' OR (kind IN (${categorizedKinds.map(kind => `'${kind}'`).join(",")}) AND (category IS NULL OR subcategory IS NULL)))`;

export function missingCategory({ kind, category, subcategory }: Fields) {
  return categorizedKinds.includes(kind) && (!category || !subcategory);
}

export class AccountsError extends Error {}

export function key(text: string) {
  return text.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export function name(value: unknown, label: string) {
  if (typeof value !== "string" || !value.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new AccountsError(`${label} must be single-line text.`);
  }
  const text = value.normalize("NFC").trim().replace(/\s+/gu, " ");
  if (!text || text.length > maxName) throw new AccountsError(`${label} must be 1–${maxName} characters.`);
  return text;
}

export function currency(value: unknown): Currency {
  if (typeof value !== "string" || !Object.hasOwn(currencies, value)) throw new AccountsError("Select a supported currency.");
  return value as Currency;
}

// Date arithmetic uses UTC purely as a calendar; the original statement offset is never converted.
export function validDay(day: string) {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/u.test(day)) return false;
  const date = new Date(day + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

export function windowOf(value: Record<string, unknown>) {
  function boundary(raw: unknown, label: string) {
    if (raw == null || raw === "") return undefined;
    if (typeof raw !== "string" || !validDay(raw)) throw new AccountsError(`${label} must be a date in YYYY-MM-DD format.`);
    return raw;
  }
  const from = boundary(value.from, "From");
  const to = boundary(value.to, "To");
  if (from && to && from > to) throw new AccountsError("From must not be after To.");
  return { from, to };
}

export function categoryPair(value: Record<string, unknown>) {
  const category = value.category == null || value.category === "" ? null : value.category;
  if (category !== null && (typeof category !== "string" || !Object.hasOwn(taxonomy, category))) {
    throw new AccountsError("Select a category from the list.");
  }
  const subcategory = value.subcategory == null || value.subcategory === "" ? null : value.subcategory;
  if (subcategory !== null && (typeof subcategory !== "string" || !category ||
    !(taxonomy[category as keyof typeof taxonomy] as readonly string[]).includes(subcategory))) {
    throw new AccountsError("Select a subcategory belonging to the category.");
  }
  return { category, subcategory } as Pick<Fields, "category" | "subcategory">;
}

export function classification(value: Record<string, unknown>, amountIn: number): Fields {
  const { kind } = value;
  if (typeof kind !== "string" || !Object.hasOwn(kinds, kind)) throw new AccountsError("Select a transaction kind.");
  const pair = categoryPair(value);
  if ((kind === "expense" && amountIn > 0) || ((kind === "income" || kind === "refund") && amountIn === 0)) {
    throw new AccountsError("Expenses must be money out; income and refunds must be money in.");
  }
  if (pair.category && (kind === "income" ? pair.category !== "Income" :
    kind === "expense" || kind === "refund" ? pair.category === "Income" : true)) {
    throw new AccountsError("Use Income for income and a spending category for expenses or refunds. Other kinds have no category.");
  }
  const merchant = value.merchant == null || value.merchant === "" ? null : name(value.merchant, "Merchant");
  return { kind: kind as Kind, ...pair, merchant };
}

export const unassigned: Fields = { kind: "unassigned", category: null, subcategory: null, merchant: null };
