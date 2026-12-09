# Accounts

Accounts is a private ledger for one operator. Open `/apps/accounts/` on the usual aipatty host, or create an idle
finance branch, send `/connect accounts`, and tap **Accounts** above the chat. The connection adds the link and two
read-only tools to that branch; it doesn't make the page private from other clients that already have aipatty access.
`/disconnect accounts` removes the tools and link without changing the ledger. CSV import needs no additional setup or credentials.

## Import statements

1. In **Import**, select one or more CSVs and/or searchable PDFs together. For Taildrop, send the files to the device where
   you'll open the page and save them somewhere accessible in the file picker. If they arrived on the Mac mini instead,
   pick them from a browser on that Mac or copy them privately to your browser's device. The app does not watch Taildrop
   or accept server file paths.
2. Choose or name the account and select its currency. Use a different name for each account and for each currency
   in a multi-currency account. Account names ignore case and repeated whitespace; currency is fixed after the first
   successful import. Check the account, currency and preview before confirming: there is no in-app delete, move,
   rename or undo of imports. Take a private backup before a large import.
3. Preview the batch. Each file shows how many rows would be added, classified by a rule, skipped, or flagged as
   possible overlaps. A file that cannot be extracted or validated, or has conflicting IDs, blocks the **entire** import.
   Fix the files or reselect a corrected subset, then preview again. Check the CSV samples, compare every PDF's candidates
   with its original, and acknowledge any possible overlaps, including across selected files. **Confirm all** saves the
   batch in one transaction. If another tab changes the planned skips, overlaps or rule results, preview again.
   Retrying the same confirmation after a lost response is safe. Open **Ledger → Needs review** to classify new rows.

Select at most 12 files, with a combined limit of 2 MiB of UTF-8 CSV text, counting both CSVs and the canonical CSV
produced by PDF extraction. Accounts checks CSV encoding and size before beginning PDF extraction. Per-file limits
still apply. The preview uses the order shown, which is the order returned
by your browser's file picker.

### Searchable PDF (optional)

[Install Poppler on the Accounts host](INSTALL.md#accounts). Before previewing any PDFs, opt in to the disclosure naming
how many selected PDFs there are and the exact `provider/model` that may receive their text. Accounts uses the connected
branch's saved model, or the root model when you open Accounts directly. Production PDF fallback uses the official OpenAI
Responses endpoint with the existing ChatGPT sign-in, not arbitrary model endpoints. Consent is for one preview of one
batch; changing files, account or currency clears it and cancels ongoing extraction. PDFs are extracted sequentially.
Accounts rechecks the model pin after local conversion, even if it won't call the model. If an extraction fails or the
pin changes, the batch stops. Accounts never silently switches models.

Poppler processes the PDF file locally. Accounts can also extract a recognized English HSBC-style **GBP** table without
sending its text: it reads each page's headings, follows grouped transaction dates across matching carried balances,
keeps wrapped details on their own transaction, and checks all printed balances in pennies. This is deliberately narrow:
it expects separate paid-out, paid-in and balance columns, distinct payment types, and opening/closing or carry balance
rows on each table page. If the first table opens with a brought-forward balance, it needs a first-page number or a
reconciled opening summary. If the last table ends in a carried balance instead of an explicit closing balance, it needs
a reconciled closing summary. A reconciled summary must include both payment totals. Dates must print a year when
starting a group (`d MMM yy` assumes 2000–2099, or use `d MMM yyyy`).
Unclear denomination, conflicting printed account identifiers, extra detached table cells, or footer text that could be
part of the table rules out local extraction. A reconciled local result must pass the normal CSV validator and transaction limit; if not, the import
stops. No rows from an uncertain local parse are used.

For unrecognized or unreconciled tables, the disclosed model gets one standalone request for that PDF: only the
extracted text (which can include private information), selected currency and extraction instructions, not the file.
It receives no tools or chat history. Accounts does not save the PDF or raw text or put them in uploads, chat history
or logs. Accounts requests no prompt caching where supported, but the provider handles the text under its own policies;
this is not a guarantee about provider retention. Use CSV if you want to keep the statement away from a provider.

Accounts rejects failed, incomplete or invalid model results. With either extraction path, a valid-looking result can
still miss a row or get it wrong. Compare **all extracted transactions** to the original, including the row count, dates,
types, details, amounts and directions. Don't confirm if anything differs; use a CSV export if the PDF cannot be read
correctly. PDF results have no stable bank transaction IDs. The usual batch retry and overlap rules still apply, but
model results may vary across attempts.

Limits: one PDF at a time, 5 MiB per file, 24 pages, 96 KiB of extracted text, 160 KiB of model output and 400
candidate transactions. Each PDF has its own **five-minute server deadline**, from upload through result validation,
not five minutes for the whole batch. Upload is still limited to 45 seconds total or 10 seconds without receiving data.
Local Poppler conversion has a five-second cap. The model disclosure before consent has a separate five-second lookup
cap; the model recheck after upload shares that PDF's five-minute deadline. There are no automatic retries.

Accounts reports whether it failed during upload, local conversion, disclosure or model lookup, the model request,
result validation, or the final batch preview. Provider diagnostics are not shown. The browser waits five extra seconds
per PDF to let the server's deadline response arrive. A browser timeout, lost connection or proxy error can occur before
the browser receives that response; in that case the browser cannot tell which server stage was active. Selecting different
files, an account or a currency cancels stale preview work without reporting a timeout. A failed preview imports nothing.

With ChatGPT sign-in, Pi omits the advisory output-token setting from the request. Accounts enforces only local limits
(including a 12 MiB response stream cap), not a quota on provider token usage. Accounts doesn't import a truncated result.
PDF needs readable text on every page: no OCR, empty/image-only pages, password prompts or mixed currencies. Import files
only from sources you trust: Poppler has time and output limits, not a hard RAM cap. CSV is still available if Poppler
or the model is unavailable.

### CSV format

Use comma-separated UTF-8, with a header. Quotes escape commas, newlines and literal quotes (write `""` within a quoted field).
A BOM, LF, CRLF or CR line endings are accepted. Column order doesn't matter; header case, spaces and underscores are
interchangeable. Rename unfamiliar headers locally. Do not guess a date or amount mapping. For example:

```csv
date,details,payment_type,amount,transaction_id
2026-02-01,"Example Market, Store 2",Card,-23.45,example-1
2026-02-02T09:20:00+00:00,Example Payroll,Credit,2400.00,example-2
```

| Column | Accepted format or aliases |
| --- | --- |
| `date` | `datetime`, `transaction date`. Use `YYYY-MM-DD` or ISO datetime with a `T` (e.g. `2026-02-07T10:15`, `2026-02-07T10:15:30.010Z`, or explicit offset). Time, precision and any offset are kept as supplied. Date-only stays date-only; no DD/MM or MM/DD guessing or timezone conversion. Reports use the day printed in the statement, and recent rows use printed time within each day (date-only rows follow timed rows). |
| `details` | `description`, `payment details`. Original text is kept, up to 1,000 characters. |
| `payment_type` | Optional, alias `type`. Original payment type is stored separately from your classification. |
| `amount` | Signed: negative is money out, positive is money in. Or instead use **both** `amount_in` and `amount_out` (`credit` and `debit`) with non-negative values, blank or zero on the unused side. Each row must move money in exactly one direction. |
| `transaction_id` | Optional, alias `bank transaction id`. Use only an ID the bank keeps stable across statement exports, not a row number. Nonblank IDs retain their exact case and spacing. |
| `currency` | Optional, alias `currency code`. If supplied, each row must match the selected account currency. Otherwise you must check that all amounts are in that currency yourself. |

Use decimals with a dot and no grouping, exponent or currency symbol. The picker supports GBP, EUR, USD, CAD, AUD, NZD,
CHF, DKK, NOK, SEK (2 decimal places), JPY and KRW (0), and KWD (3). Amounts are converted exactly to integer minor
units; extra decimal places are rejected, never rounded. Unknown columns are ignored, including balances. Limits: 2,000
transactions and 512 KiB per CSV, 50,000 transactions total, and 90,000,000,000 minor units per row. Import ordered
batches if needed; don't split an individual transaction.

**Overlap policy.** An unchanged stable ID in the same account is skipped, even in a different export. If the ID is
reused with different original data, the import stops; fix the export rather than overwriting the stored transaction.
Distinct IDs or duplicate-looking rows without IDs in the same file can represent separate purchases. For files with
missing IDs, repeating the same ordered file of parsed fields is treated as a retry, even within one selection.
Against a ledger row or an earlier selected file, the same account, statement day, normalized details and amount is
flagged as a possible overlap when either row lacks an ID. This check is not reconciliation: changed days, descriptions
or amounts can go undetected. Review the flagged samples and source files. Remove already covered rows from the CSV
or pick a corrected subset and preview again, or explicitly accept importing **all** new rows if the overlaps are
legitimate. No match silently overwrites an original or an operator approval. The app stores the rows and, when needed,
a per-file hash for exact retries, not the uploaded files.

## Review and teach a rule

- Set the **transaction kind**, then the category/subcategory and merchant where applicable. When no merchant is saved,
  the private editor suggests a shortened, single-line version of the original details (up to 80 UTF-16 units). Edit or
  clear it before saving; it does not change the original details, backfill other rows or teach a rule on its own.
  The same taxonomy is used
  for editing, validation and reports. Every category has **Other** (including Income, where it replaces “Other income”).
  Choose it deliberately; ambiguity stays **Needs review**. A blank category or subcategory on income, expenses or
  refunds remains in review, even after saving other fields. A transfer or savings movement doesn't need a category.
- The row you edit becomes **Operator-approved**. To classify other rows, open **Choose past matches**, select specific
  rows from the bounded preview (up to 25), or explicitly apply to all eligible matches. Read the projected effect before
  saving. Those rows are marked **Automatic**, not approved. Previously operator-approved rows are never changed in bulk.
- To teach future imports, check **Save and enable this rule**. This matches the **same account**, **same direction** and
  **same original details**, ignoring case and repeated whitespace. It does not strip reference suffixes or match similar
  merchants. There is no model training or provider call. Future hits are **Automatic** and can be edited individually.
- **Rules** can pause/resume future application without changing earlier rows. **Edit rule** takes you to its example.
  Saving a rule again for the same match replaces its result; optionally select older automatic rows to update as well.
  If you made a mistake, correct the classification or rule and preview a new backfill. There is no undo history.

## Read the overview

- The overview and both charts always use **one currency** and share the applied inclusive date range. Blank date
  boundaries mean unbounded. Optionally select one account. No FX conversion, balances, or bank reconciliation.
- **Income** is explicitly marked money in. **Net spending** is expense outflow minus refund inflow. A refund belongs in
  the original expense category, not Income. Categorized refunds reduce the displayed category and can make it negative.
  An expense or refund with no category counts in the kind total but is shown separately as unallocated and excluded from
  the charts. Unassigned rows are excluded from all kind totals; their count and in/out amounts remain visible.
- Mark both sides of ordinary transfers and credit card repayments **Transfer**, not Expense. Mark only the savings-account
  side of a savings movement **Savings**, and the other side **Transfer**. Savings net is marked inflow to savings minus
  marked withdrawals; including only one side avoids double counting. The app doesn't infer or pair movements. The transfer
  count is a row count, not a count of matched movements. Totals are only as complete as the classifications and imports.
- The block chart shows positive net spending by **category → subcategory → merchant**; negative and zero amounts stay
  in the labels, without area. Tap a block or legend button to drill down. Long merchant lists show up to 40 groups plus
  a combined remainder. The trend can use day, Monday-starting calendar week, calendar month or calendar year; narrow
  by category, its subcategory, or text contained in the merchant name, and select up to four lines from the first 60
  groups by amount moved. Narrow the filters to find more. If a date range would exceed 400 buckets, shorten it or use a
  coarser period. Use **Read exact period values** for the numbers behind the lines.

## Storage, privacy and limits

`$ROOT/data/apps/accounts/accounts.sqlite` is the ledger, classifications and rules (`$ROOT/faux/apps/accounts/`
for Faux, or `apps/accounts/` under the configured data directory). It is not part of `/upgrade`'s conversation backup.
For a private backup, stop the aipatty server cleanly, wait for it to exit, then copy `accounts.sqlite` to a securely
stored location. Don't copy just the main SQLite file while the server is running (recent writes can be in its WAL).
The data lives outside a release and survives restarts and release switches. Before a manual downgrade that keeps the
conversation database but removes Accounts support, `/disconnect accounts` on connected branches first.

Use only the existing private SSH forward or tailnet access. Accounts uses aipatty's same Host, Origin and content
security policy; there is no extra login, port, external analytics or public link. In the Accounts page, CSV,
classification and charts stay local without a model; only the optional PDF import may send statement text after its
own opt-in. Don't put statements or other finance data in Pages, repositories or PRs.

### In Accounts-connected chat

Use `/apps/accounts/` by default. If you ask to query the ledger in a connected branch, the selected model provider may
receive the requested totals or up to 10 transaction summaries, and chat can retain them. These tools don't return
original statement descriptions, payment types, bank IDs or merchant fields (which may contain copied statement details).

Chat processing is separate from importing a statement. Before looking up or reading a statement attachment, the agent
must have your direct, explicit permission for the specific file and task. This can cover an older attachment visible in
that branch, but not a bare upload, a vague request or standing permission. The original upload remains with the chat
message, and statement contents and tool output may go to the selected model provider and be retained in chat or tool
history. The local attachment lookup lists names, sizes and paths for the whole message, so it needs your permission to
list all metadata if there may be other attachments. If you haven't acknowledged the disclosure or given the required
permission, the agent should explain and ask you to confirm before looking anything up. Processing does not authorize
reading other files, a ledger import, a separate copy or sharing the data elsewhere.

These are instructions for Accounts-connected branches, not a technical consent gate. Connecting Accounts selects tools
and instructions; it is not an access-control boundary and does not change instructions in unconnected branches.

## Out of scope

Bank connections, OCR, automatic imports or schedules, spreadsheet export, multi-currency totals, formal accounting,
predictions, financial advice and automatic transfer reconciliation.
