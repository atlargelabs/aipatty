import { gridPage, syntheticPdf, textPage } from "./accounts-pdf.ts";

// Ground truth is an invented list in ledger units, independent of any PDF extraction or layout rules.
export const groupedExpected = Array.from({ length: 160 }, (_, i) => {
  const n = i === 24 ? 23 : i; // One legitimate duplicate within the same date group.
  const date = new Date(Date.UTC(2027, 0, 25 + Math.floor(i / 9))).toISOString().slice(0, 10);
  const paymentType = ["TFR", ")))", "SO", "VIS", "BP", "CR"][n % 6];
  const details = n === 7 ? 'Plover Market, "east"\nKite workshop\nHall D' :
    n === 42 ? 'Copperlane Books Annex\nDesk "two"' : n === 61 ? 'Violet Orchard\nCloth bags\nCounter 8' :
      n === 14 ? 'BAM' : n === 91 ? 'Moss Fair 5.25 voucher' : n === 102 ? 'BALANCE CARRIED FORWARD' :
        `Synthetic ${["Plover", "Linen", "Aster", "Quartz"][n % 4]} ${n}`;
  const credit = n % 5 === 0 || n % 9 === 2;
  const amount = n % 31 === 0 ? 137_124 + n : 73 + n * 27;
  return { date, paymentType, details, amountIn: credit ? amount : 0, amountOut: credit ? 0 : amount };
});
export const groupedOpening = 242_901;
const totalIn = groupedExpected.reduce((sum, row) => sum + row.amountIn, 0);
const totalOut = groupedExpected.reduce((sum, row) => sum + row.amountOut, 0);
export const groupedClosing = groupedOpening + totalIn - totalOut;

const month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const pdfDate = (iso: string, long: boolean) => `${Number(iso.slice(-2))} ${month[Number(iso.slice(5, 7)) - 1]} ${iso.slice(long ? 0 : 2, 4)}`;
const pounds = (minor: number) => (minor / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export type Damage = "opening" | "closing" | "checkpoint" | "amount column" | "amountless type" | "orphan" |
  "preamble orphan" | "preamble orphan from previous page" | "info row" | "info continuation" | "no heading" |
  "currency code" | "currency name" | "amount currency" | "amount label" | "plural currency" | "detached currency" |
  "detached currency name" | "detached currency label" | "detached currency amount" | "currency beside identifier" |
  "unrecognized denomination" | "unrecognized currency prefix" | "standalone currency alias" | "pence scale" | "pence prose" | "parenthesized unit" |
  "transaction denomination" | "info currency" |
  "account number" | "sort code" |
  "date" | "summary" | "page number" | "slash page label" | "split page label" | "truncated footer" | "truncated carry" |
  "missing start" | "csv details";

const beside = (left: string, right: string, column = 60) => left.padEnd(column) + right;

function structuredPreamble(page: number, redacted: boolean) {
  const preamble = page === 0 ? [
    beside("Synthetic checking statement", "Account Summary"),
    beside("Fixture Holder", `Opening Balance${pounds(groupedOpening).padStart(36)}`),
    beside("42 Example Approach", `Payments In${pounds(totalIn).padStart(40)}`),
    beside("Exampleton ZY1 9ZZ", `Payments Out${pounds(totalOut).padStart(39)}`),
    beside("Contact us: 0800 000 0000", `Closing Balance${pounds(groupedClosing).padStart(36)}`),
    beside("Text phone    0800 000 0001", `Overdraft Limit${"0.00".padStart(36)}`),
    beside("Statement period: 25 Jan to 11 Feb 2027", "International Bank Account Number"),
    beside("Keep this statement for your records.", redacted ? "[REDACTED]" : "GB00 ZZZZ 0000 0000 0000 17"),
    beside("", "Branch Identifier Code"),
    beside("", redacted ? "********" : "ZZZZGB2L"),
  ] : [beside("25 Jan to 11 Feb 2027", "Checking statement")];
  const indent = " ".repeat([0, 8, 4, 6][page]);
  const identity = (name: string, sort: string, account: string, sheet: string) =>
    indent + name.padEnd(24) + sort.padEnd(16) + account.padEnd(20) + sheet;
  return [...preamble, "", identity("Account Name", "Sort Code", "Account Number", "Sheet Number"),
    identity("Fixture Holder", "00-00-00", "00000017", String(31 + page)), ""];
}

const office = "Registered office: 42 Example Approach";
function structuredFooter(page: number, withRates: boolean) {
  return page < 3 ? ["(continued on next page)", beside(office, `Page ${page + 1} of 5`)] : [
    "", "Important information about your checking account",
    "See page 5 for a guide to interest and payments.",
    ...(withRates ? [beside("Credit Interest Rates", "Debit Interest Rates"),
      beside("All balances    0.15%", "Arranged overdraft    17.25%")] : []),
    "", beside("Page 4 of 5", office),
  ];
}

function structuredInfoPage() {
  return gridPage([
    beside("Interest", "Payments and transfers"),
    beside("See page 4 for more about interest.", "Payments In and Payments Out are column captions."),
    beside("Rates may change on 6 May 2027.", "Use them to find what was paid in and paid out."),
    beside("Get help from the contact team.", "See page 1 for the summary."),
    "", beside(office, "Page 5 of 5"),
  ]);
}

export const structuredGroupedPdf = (redacted = false, withRates = true) => groupedPdf(undefined, { redacted, withRates });

export function groupedPdf(damage?: Damage, structured?: { redacted: boolean; withRates: boolean }) {
  let running = groupedOpening;
  let previousDate: string | undefined;
  let index = 0;
  const truncated = damage === "truncated footer" || damage === "truncated carry" || damage === "missing start";
  const pages = (truncated ? [39] : [39, 43, 37, 41]).map((count, page) => {
    // Deliberately reflow the amount columns, but not by the same number of characters each time.
    const out = [73, 79, 72, 77][page], incoming = [87, 96, 88, 92][page], balance = [103, 111, 102, 109][page];
    const column = (line: string, end: number, value: string) => value ? line.padEnd(end - value.length) + value : line;
    const amounts = (line: string, debit: string, credit: string, check: string, shift = 0) =>
      column(column(column(line, out + shift, debit), incoming + shift, credit), balance - shift, check);
    const left = (date: string, type: string, details: string) => date.padEnd(page === 1 ? 17 : 14) + type.padEnd(9) + details;
    const header = column(column(column("Date".padEnd(28) + "Payment type and details", out, "Paid out"), incoming,
      page === 2 && damage === "no heading" ? "Receipts" : "Paid in"), balance, "Balance");
    const preamble = [
      damage === "currency name" ? "Synthetic Aster US Dollar Account" :
        damage === "unrecognized currency prefix" ? "Synthetic Aster RMB Current Account" :
          `Synthetic Aster Current Account (${damage === "currency code" ? "hkd" : damage === "unrecognized denomination" ? "RMB" : "GBP"})`,
      ...(page === 0 && damage === "standalone currency alias" ? ["rmb"] : []),
      ...(!truncated ? [page < 2 ? `Page ${page === 0 && damage === "split page label" ? 2 : page + 1} of 5    Statement date: 11 Feb 2027` :
        `Page ${damage === "slash page label" ? 2 : page + 1}/${damage === "page number" ? 6 : 5}`] : []),
      ...(page === 0 ? ["IBAN: GB00 ZZZZ 0000 0000 0000 17"] : page === 1 ?
        [`Your Account No. ${damage === "account number" ? "00000024" : "0000 0017"}`,
          `UK sort code: ${damage === "sort code" ? "00-00-24" : "00-00-00"}`] : []),
      ...(page === 0 && !truncated ? [damage === "amount label" ? "Transaction amounts: usd" :
        damage === "amount currency" ? "All amounts are in usd" : damage === "plural currency" ? "All amounts are in Danish kroner" :
          damage === "parenthesized unit" ? "Amounts (pence)" : damage === "pence prose" ? "All transactions are shown in pence" :
            damage === "transaction denomination" ? "All transactions are shown in usd" :
            `ALL AMOUNTS ARE IN ${damage === "pence scale" ? "GBp" : "GBP"}`,
        "25 Jan to 11 Feb 2027",
        damage === "currency beside identifier" ? "BIC: ZZZZGB2L    Currency USD" : "BIC: ZZZZGB2L",
        `Opening Balance    ${pounds(groupedOpening)}`, `Payments In    ${pounds(totalIn)}`,
        `Payments Out    ${pounds(totalOut)}`, `Closing Balance    ${pounds(groupedClosing + (damage === "summary" ? 1 : 0))}`] : []),
      ...(page === 1 && damage === "preamble orphan" ? [left("", "", "Unbound detail before the repeated heading")] : []),
      ...(page === 1 && damage === "preamble orphan from previous page" ? [" ".repeat(8 + 23) + "Unbound detail in the preceding grid"] : []),
      "",
    ];
    const lines = [header,
      amounts(left(page ? "16 Jan 27" : "24 Jan 2027", "", damage === "truncated carry" ? "OPENING BALANCE" : "BALANCE BROUGHT FORWARD"), "", "",
        pounds(running + (page === 1 && damage === "opening" ? 1 : 0))),
    ];
    for (let local = 0; local < count; local++, index++) {
      const row = groupedExpected[index];
      const date = index === 27 && damage === "date" ? "32 Jan 27" : row.date !== previousDate ? pdfDate(row.date, index % 4 === 0) : "";
      previousDate = row.date;
      running += row.amountIn - row.amountOut;
      const [first, ...wrapped] = row.details.split("\n");
      // The split envelope itself changes Poppler's grid. Keep PDF anchors stable there;
      // the original fixture independently exercises intentional per-row shifts.
      const shift = structured ? 0 : [0, 1, -1, -1, 1][index % 5];
      const check = index % 13 === 5 && index !== 23 || index === 7 || index === 61 ? pounds(running) : "";
      const debit = row.amountOut ? pounds(row.amountOut) : "";
      const credit = row.amountIn ? pounds(row.amountIn) : "";
      if (index === 39 && damage === "orphan") lines.push(left("", "", "Unbound detail at the start of this page"));
      if (index === 37 && damage === "amountless type") lines.push(left("", "TFR", "Unbound payment before the next row"));
      if (index === 7 || index === 61) {
        lines.push(left(date, row.paymentType, first));
        if (index === 61) lines.push(left("", "", wrapped.shift()!)); // Wrap before the amount as well.
        lines.push(amounts(left("", "", wrapped.shift()!), debit, credit, check, shift));
        for (const detail of wrapped) lines.push(left("", "", detail)); // Also wrap after the amount.
      } else if (index === 56) {
        lines.push(amounts(left(date, row.paymentType, first), debit, credit, "", shift), amounts("", "", "", pounds(running)));
      } else {
        let body = left(date, row.paymentType, first);
        if (index === 1 && damage === "detached currency") body = body.padEnd(out - 15) + "USD";
        if (index === 1 && damage === "detached currency name") body = body.padEnd(out - 26) + "Danish kroner";
        if (index === 1 && damage === "detached currency label") body = body.padEnd(out - 26) + "Currency USD";
        if (index === 1 && damage === "detached currency amount") body = body.padEnd(out - 23) + "USD5.25";
        lines.push(amounts(body, debit, credit,
          index === 18 && damage === "checkpoint" ? pounds(running - 1) : check, index === 83 && damage === "amount column" ? 4 : shift));
        for (const detail of wrapped) lines.push(left("", "", detail));
      }
      if (index === 57) lines.push("");
      if (index === 92 && damage === "csv details") lines.push(...Array.from({ length: 29 }, () =>
        left("", "", "Synthetic passage of repeated text")));
    }
    lines.push(amounts(left("19 Jan 27", "", damage === "missing start" ? "CLOSING BALANCE" : "BALANCE CARRIED FORWARD"), "", "",
      pounds(running + (page === 3 && damage === "closing" ? 1 : 0))));
    if (truncated && damage !== "missing start") preamble.unshift(`Closing Balance    ${pounds(running)}`);
    if (damage === "truncated footer") {
      preamble.unshift(`Opening Balance    ${pounds(groupedOpening)}`);
      const printed = groupedExpected.slice(0, count);
      preamble.unshift(`Payments In    ${pounds(printed.reduce((sum, row) => sum + row.amountIn, 0))}`,
        `Payments Out    ${pounds(printed.reduce((sum, row) => sum + row.amountOut, 0))}`);
    }
    const footer = damage === "truncated footer" ? ["Important information", "Continued on next page"] :
      !truncated && page < 3 ? ["(continued on next page)"] : [];
    return gridPage([...(structured ? structuredPreamble(page, structured.redacted) : preamble),
      ...lines.map(line => page === 0 ? " ".repeat(8) + line : line),
      ...(structured ? structuredFooter(page, structured.withRates) : footer)], damage === "csv details" && page === 2 ? 9 : 12);
  });
  if (structured) pages.push(structuredInfoPage());
  else if (!truncated) pages.push(textPage("Page 5 of 5", "Important information", "Contact us", "Use the contact form in all cases.",
    "Interest rates", "Interest is calculated on the daily cleared balance.", "You can find the current rates in your welcome pack.",
    ...(damage === "info currency" ? ["The currency used for all figures is usd."] : []),
    ...(damage === "info row" ? ["TFR        Hidden payment                  6.35"] : []),
    ...(damage === "info continuation" ? ["                       Unbound continuation after the last page"] : [])));
  return syntheticPdf(pages);
}
