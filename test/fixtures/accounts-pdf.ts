import { spawnSync } from "node:child_process";

export const hasPoppler = spawnSync("pdftotext", ["-v"], { stdio: "ignore", timeout: 2_000 }).status === 0;

// Minimal searchable PDFs generated solely from synthetic strings. No attached or real statement is used.
export function syntheticPdf(pages: readonly string[]) {
  const pageIds = pages.map((_, i) => 4 + i * 2);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ];
  pages.forEach((content, i) => objects.push(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`,
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ));
  let pdf = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f \n"];
  objects.forEach((object, i) => {
    offsets.push(`${String(Buffer.byteLength(pdf)).padStart(10, "0")} 00000 n \n`);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${offsets.length}\n${offsets.join("")}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

const escape = (text: string) => text.replace(/[()\\]/gu, "\\$&");
export function textPage(...lines: string[]) {
  return `BT /F1 8 Tf 30 750 Td 12 TL\n${lines.map(line => `(${escape(line)}) Tj T*`).join("\n")}\nET`;
}

// Draw each table cell at its own position so Poppler must reconstruct the whitespace between cells.
export function gridPage(lines: string[], leading = 12) {
  const operators = lines.flatMap((line, y) => [...line.matchAll(/\S+(?: \S+)*/gu)].map(cell =>
    `1 0 0 1 ${(30 + cell.index * 4.8).toFixed(1)} ${750 - y * leading} Tm (${escape(cell[0])}) Tj`));
  return `BT /F1 8 Tf\n${operators.join("\n")}\nET`;
}

const columns = (date: string, type: string, details: string, incoming = "", outgoing = "", balance = "") =>
  date.padEnd(16) + type.padEnd(13) + details.padEnd(30) + incoming.padEnd(13) + outgoing.padEnd(13) + balance;
const header = columns("Date", "Type", "Transaction details", "Amount in", "Amount out", "Balance");
const deposit = ["2026-02-07", "Credit", "Example deposit", "2400.00", "0"];
const purchase = ["2026-02-07", "Card", 'Example Store, "main"\nBranch <b>fixture</b>', "0", "23.45"];
const cash = ["2026-02-08", "Cash", "Example cash", "0", "10.00"];
const finalRow = ["2026-02-09", "Card", "Example last page row", "0", "5.00"];
export const splitRows = [deposit, purchase, ...Array<string[]>(10).fill(cash), finalRow];
export const splitPdf = () => syntheticPdf([
  textPage("Example statement (GBP) - page 1", header, columns("", "", "Opening balance", "", "", "5.00"),
    columns("7 Feb 2026", "Credit", deposit[2], "2,400.00", "", "2,405.00"),
    columns("7 Feb 2026", "Card", 'Example Store, "main"', "", "23.45"), columns("", "", "Branch <b>fixture</b>")),
  textPage("Example statement (GBP) - page 2", header, ...Array<string>(10).fill(columns("8 Feb 2026", "Cash", cash[2], "", "10.00")),
    columns("9 Feb 2026", "Card", finalRow[2], "", "5.00", "2,276.55"), columns("", "", "Closing balance", "", "", "2,276.55")),
]);

export const signedPdf = () => syntheticPdf([textPage("Example statement (EUR, DD.MM.YYYY)",
  "Booking date  Description                       Signed amount", "31.01.2026    Example incoming                    +1.234,50",
  "01.02.2026    Example outgoing                       -75,05")]);
export const signedRows = [["2026-01-31", "", "Example incoming", "1234.50", "0"], ["2026-02-01", "", "Example outgoing", "0", "75.05"]];
export const complete = (currency: string, rows: string[][]) => JSON.stringify({ status: "complete", currency, rows });