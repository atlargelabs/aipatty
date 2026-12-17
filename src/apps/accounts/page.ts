import { brandStylePath } from "../../web/brand.ts";
import { maxBatchCsvBytes, maxBatchFiles, maxCsvBytes, maxImportRows } from "./csv.ts";
import { maxName } from "./model.ts";
import { maxRulePattern } from "./rule-pattern.ts";

export const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Accounts · aipatty</title>
  <link rel="stylesheet" href="${brandStylePath}">
  <link rel="stylesheet" href="/apps/accounts/accounts.css">
  <script type="module" src="/apps/accounts/accounts.js"></script>
</head>
<body>
  <header class="masthead">
    <div class="header-inner accounts-header">
      <h1 class="product-name">Accounts</h1>
      <nav aria-label="Accounts">
        <a href="#dashboard">Overview</a><a href="#ledger">Ledger</a><a href="#import">Import</a><a href="#rules">Rules</a><a href="#proposals">Proposals</a>
      </nav>
      <a id="chat-link" href="/">Back to chat</a>
    </div>
  </header>
  <main>
    <p id="notice" class="notice" role="status"></p>
    <p id="startup" class="notice" role="status">Opening the private ledger…</p>
    <section id="dashboard" aria-labelledby="dashboard-heading" hidden>
      <div class="intro"><h2 id="dashboard-heading">Overview</h2><p>One currency at a time. Dates are inclusive and use the date printed on the statement.</p></div>
      <p id="no-accounts" class="panel" hidden>There are no transactions yet. <a href="#import">Import a statement</a> to get started.</p>
      <div id="reports" hidden>
        <form id="scope-form" class="controls panel">
          <label>Currency <select id="scope-currency"></select></label>
          <label>Account <select id="scope-account"></select></label>
          <label>From <input id="scope-from" type="date"></label>
          <label>To <input id="scope-to" type="date"></label>
          <button type="submit">Apply scope</button>
        </form>
        <p id="dashboard-status" class="notice" role="status"></p>
        <div id="totals" class="totals" aria-label="Ledger totals"></div>
        <p id="review-summary" class="panel" hidden></p>
        <section class="panel chart-panel" aria-labelledby="blocks-heading">
          <h3 id="blocks-heading">Spending breakdown</h3>
          <p>Block area shows positive net spending after refunds. Credits and zero balances appear in the list.</p>
          <div id="block-path" class="actions" aria-label="Spending drill-down"></div>
          <div id="blocks"></div>
        </section>
        <section class="panel chart-panel" aria-labelledby="trend-heading">
          <h3 id="trend-heading">Spending over time</h3>
          <p>One line per selected group. Both charts use the date range above and exclude expenses and refunds without a category.</p>
          <form id="trend-form" class="controls">
            <label>Period <select id="trend-period"><option value="day">Day</option><option value="week">Week (Monday)</option><option value="month" selected>Month</option><option value="year">Year</option></select></label>
            <label>Group lines by <select id="trend-dimension"><option value="category">Category</option><option value="subcategory">Category / subcategory</option><option value="merchant">Merchant</option></select></label>
            <label>Category <select id="trend-category"></select></label>
            <label>Subcategory <select id="trend-subcategory"></select></label>
            <label>Merchant contains <input id="trend-merchant" type="search" maxlength="${maxName}"></label>
            <button type="submit">Apply trend filters</button>
          </form>
          <p id="trend-status" class="notice" role="status"></p>
          <div id="series-controls"></div>
          <div id="trend-chart"></div>
        </section>
        <section class="panel" aria-labelledby="reset-heading">
          <h3 id="reset-heading">Reset</h3>
          <p class="muted">Delete every transaction, account and rule in this ledger. There is no undo.</p>
          <div class="actions"><button id="reset-ledger" type="button" class="danger">Reset</button></div>
        </section>
      </div>
    </section>
    <section id="ledger" aria-labelledby="ledger-heading" hidden>
      <div class="intro"><h2 id="ledger-heading">Ledger</h2><p>Review unassigned transactions, or correct any row. Original bank details stay unchanged.</p></div>
      <form id="ledger-form" class="controls panel">
        <label>Show <select id="ledger-queue"><option value="review">Needs review</option><option value="all">All transactions</option></select></label>
        <label>Currency <select id="ledger-currency"></select></label>
        <label>Account <select id="ledger-account"></select></label>
        <label>From <input id="ledger-from" type="date"></label>
        <label>To <input id="ledger-to" type="date"></label>
        <button type="submit">Apply filters</button>
      </form>
      <p id="ledger-status" class="notice" role="status"></p>
      <div id="ledger-rows" class="ledger-rows"></div>
      <div id="ledger-pages" class="actions pages"></div>
    </section>
    <section id="import" aria-labelledby="import-heading" hidden>
      <div class="intro"><h2 id="import-heading">Import statements</h2><p>Select up to ${maxBatchFiles} CSVs or searchable PDFs together for one account and currency. Nothing is written to the ledger until you confirm the entire batch.</p></div>
      <form id="import-form" class="panel">
        <fieldset id="import-fields" class="controls">
          <label>Account name <input id="import-account" required maxlength="${maxName}" list="known-accounts" autocomplete="off" placeholder="e.g. Everyday checking"></label>
          <datalist id="known-accounts"></datalist>
          <label>Currency <select id="import-currency" required></select></label>
          <label>Statement files <input type="file" id="import-file" accept=".csv,text/csv,.pdf,application/pdf" multiple required></label>
          <div id="pdf-disclosure" class="pdf-disclosure" hidden>
            <p id="pdf-model-status" role="status"></p>
            <label id="pdf-consent-label" class="check" hidden><input id="pdf-consent" type="checkbox" aria-describedby="pdf-privacy"> <span id="pdf-consent-text"></span></label>
            <p id="pdf-privacy" class="muted">Accounts converts each PDF on its host and sends an image of every page and the extracted text to the provider, one PDF per request and up to five at once. Both include the private information printed on the statement. The provider handles them under its own policies. Choose CSV if you do not want to send statement pages.</p>
          </div>
          <button id="preview-import" type="submit" class="primary">Preview import</button>
        </fieldset>
      </form>
      <p id="import-status" class="notice" role="status"></p>
      <section id="import-preview" class="panel" aria-labelledby="preview-heading" hidden>
        <h3 id="preview-heading">Import preview</h3>
        <p id="preview-summary"></p>
        <p id="preview-errors" class="notice error" hidden>Batch preview validation failed. No files were imported. Fix the files or pick a corrected subset and preview again.</p>
        <p id="preview-overlaps" class="notice warning" hidden>Possible overlaps match the day, bank details and amount of a ledger row or a row in an earlier selected file, without a stable bank ID on both sides. Identical purchases can be legitimate. If any are not new, use a CSV without the already covered rows or pick a corrected subset.</p>
        <div id="preview-rows"></div>
        <section id="pdf-review" aria-labelledby="pdf-review-heading" hidden>
          <h4 id="pdf-review-heading">All extracted transactions</h4>
          <p>Compare these rows with each original PDF. Check for missing or extra transactions, incorrect dates and amounts, and the direction of each payment. If anything is wrong, do not confirm; use a CSV instead.</p>
          <div id="pdf-rows" tabindex="0" role="region" aria-labelledby="pdf-review-heading"></div>
          <label id="accept-pdf-label" class="check" hidden><input id="accept-pdf" type="checkbox"> I compared all extracted rows with their original PDFs.</label>
        </section>
        <div class="actions">
          <label id="accept-overlap-label" class="check" hidden><input id="accept-overlap" type="checkbox"> I checked the possible overlaps, including between files. Import all new rows, including the flagged rows.</label>
          <button id="commit-import" type="button" class="primary" hidden>Confirm all</button>
        </div>
      </section>
      <details class="panel" open>
        <summary>CSV format and examples</summary>
        <p>Use UTF-8, comma separators, and a header. Rename columns if needed; order does not matter. Use plain decimals with a dot, and <code>YYYY-MM-DD</code> or an ISO datetime. Use one currency for the whole file.</p>
        <pre>date,details,payment_type,amount,transaction_id
2026-02-01,"Example Market, Store 2",Card,-23.45,example-1
2026-02-02T09:20:00+00:00,Example Payroll,Credit,2400.00,example-2</pre>
        <p>Or replace <code>amount</code> with <code>amount_in,amount_out</code>, using non-negative amounts and leaving the unused side blank or zero.</p>
        <p>Also recognized: <code>datetime</code> or <code>transaction date</code>; <code>description</code> or <code>payment details</code>; <code>type</code>; <code>credit</code> and <code>debit</code>; <code>bank transaction id</code>. Spaces and underscores are interchangeable in headers. <code>payment_type</code> and <code>transaction_id</code> are optional; use the ID only if the bank guarantees it's stable.</p>
        <p>If present, a <code>currency</code> or <code>currency code</code> column must match the selected currency on every row. Limits: ${maxImportRows.toLocaleString("en")} transactions and ${maxCsvBytes / 1024} KiB per CSV, and ${maxBatchCsvBytes / 1024 / 1024} MiB of combined CSV text per batch (including PDF results). CSV import never calls a model. No bank sign-in or automatic imports.</p>
      </details>
    </section>
    <section id="rules" aria-labelledby="rules-heading" hidden>
      <div class="intro"><h2 id="rules-heading">Matching rules</h2><p>Rules are taught in the ledger and scoped to one account and direction. For imports, an active exact rule wins; otherwise the oldest matching active regex wins. Paused rules are skipped. No model is trained or called.</p></div>
      <p id="rules-status" class="notice" role="status"></p>
      <div id="rules-rows" class="ledger-rows"></div>
      <div id="rules-pages" class="actions pages"></div>
    </section>
    <section id="proposals" aria-labelledby="proposals-heading" hidden>
      <div class="intro"><h2 id="proposals-heading">Accounts proposals</h2></div>
      <section id="label-lane" class="proposal-lane" aria-labelledby="labels-heading">
        <h3 id="labels-heading">Transaction labels</h3>
        <p>Review the proposed labels below. Approve updates just that transaction; Reject leaves it unchanged. Approve all applies the displayed list in one step. None of these actions saves or approves rules.</p>
        <div class="actions pages">
          <button id="refresh-labels" type="button">Refresh label queue</button>
          <button id="approve-all-labels" type="button" class="primary" aria-describedby="label-scope" disabled>Approve all (0)</button>
          <button id="skip-to-rule-proposals" type="button">Skip to rule proposals</button>
        </div>
        <p id="label-counts" class="notice" aria-live="polite"></p>
        <p id="label-scope" class="muted"></p>
        <p id="label-status" class="notice" role="status"></p>
        <div id="label-scroll" class="label-scroll" role="region" aria-label="Pending transaction label suggestions" tabindex="0" hidden>
          <ul id="label-rows" role="list"></ul>
        </div>
      </section>
      <section class="proposal-lane" aria-labelledby="rule-proposal-heading">
        <h3 id="rule-proposal-heading" tabindex="-1">Rule proposals</h3>
        <p>Rule batches are separate from transaction labels. Review the whole batch before acting. Rule proposals expire after ten minutes.</p>
        <button id="refresh-proposal" type="button">Refresh rule proposal</button>
        <p id="proposal-status" class="notice" role="status"></p>
        <div id="proposal-rows" class="ledger-rows"></div>
        <div id="proposal-actions" class="actions pages" hidden>
          <button id="reject-proposal" type="button">Reject rule batch</button>
          <button id="approve-proposal" type="button" class="primary">Approve entire rule batch</button>
        </div>
      </section>
    </section>
    <dialog id="reset-dialog" aria-labelledby="reset-dialog-heading">
      <form id="reset-form" method="dialog">
        <div class="dialog-heading"><h2 id="reset-dialog-heading">Delete all Accounts data?</h2></div>
        <p>This deletes every transaction in every account, along with the accounts, rules and proposals. It cannot be undone.</p>
        <p id="reset-status" class="notice" role="status"></p>
        <div class="actions">
          <button id="cancel-reset" type="button">Cancel</button>
          <button id="confirm-reset" type="submit" class="danger">Delete everything</button>
        </div>
      </form>
    </dialog>
    <dialog id="edit-dialog" aria-labelledby="edit-heading">
      <form id="edit-form">
        <div class="dialog-heading"><h2 id="edit-heading">Review transaction</h2><button id="cancel-edit" type="button">Close</button></div>
        <p id="edit-status" class="notice" role="status"></p>
        <fieldset id="edit-fields" hidden>
          <div id="edit-original" class="original panel"></div>
          <div class="controls">
            <label>Transaction kind <select id="edit-kind"></select></label>
            <label>Category <select id="edit-category"></select></label>
            <label>Subcategory <select id="edit-subcategory"></select></label>
            <label>Merchant <input id="edit-merchant" type="text" maxlength="${maxName}" autocomplete="off" placeholder="e.g. Example Market"></label>
          </div>
          <p class="muted">For a savings transfer, mark only the savings-account side as Savings and its counterpart as Transfer. For card repayments, mark both sides Transfer. Mark store credits as Refund and use the original spending category.</p>
          <div class="rule-preview">
            <h3>Teach or apply this match</h3>
            <label>Match mode <select id="match-mode"><option value="exact">Exact details</option><option value="regex">Regex on original details</option></select></label>
            <div id="pattern-fields" hidden>
              <label>Regex pattern <input id="rule-pattern" type="text" maxlength="${maxRulePattern}" autocomplete="off" spellcheck="false" aria-describedby="pattern-help" placeholder="^AMAZON MKTPLACE EXAMPLE[0-9]+$"></label>
              <p id="pattern-help" class="muted">Matches anywhere in the original details (including spacing), unless anchored with <code>^</code> or <code>$</code>. ASCII letter case is ignored; other characters are unchanged.</p>
              <details>
                <summary>Supported regex syntax</summary>
                <p>Use plain text, <code>.</code> (one non-newline character), classes like <code>[A-Z0-9]</code> or <code>[^0-9]</code>, or <code>\\d</code>, <code>\\w</code>, <code>\\s</code> (ASCII). Use <code>?</code>, <code>*</code> or <code>+</code> after one character, dot or class. Escape punctuation such as <code>\\.</code> for a literal period; use <code>\\t</code>, <code>\\r</code> and <code>\\n</code> for line whitespace. No groups, alternatives, counted repeats or flags. Enter the pattern without slash delimiters.</p>
                <p>For example, <code>^AMAZON MKTPLACE EXAMPLE[0-9]+$</code> matches <code>AMAZON MKTPLACE EXAMPLE123</code> and <code>AMAZON MKTPLACE EXAMPLE456</code>.</p>
              </details>
            </div>
            <button id="preview-matches" type="button">Preview matches</button>
            <p id="edit-rule"></p>
            <p id="apply-existing-help" class="muted">Applies only this draft to matching Unassigned transactions in this account and money direction, across all dates, filters and pages, not just the sample below. It skips already classified transactions and operator-approved transactions (even if Unassigned). Checking it clears any individual selections.</p>
            <label id="apply-existing-label" class="check"><input id="apply-existing" type="checkbox" aria-describedby="apply-existing-help"> Apply this to all existing transactions</label>
            <label id="save-rule-label" class="check"><input id="save-rule" type="checkbox" aria-describedby="future-rule-help"> Save and enable this rule for future imports</label>
            <p id="future-rule-help" class="muted">These options are independent. For future imports, an active exact rule wins; otherwise the oldest matching active regex wins. Paused rules are ignored.</p>
            <p id="match-summary" role="status"></p>
            <details id="match-details" hidden>
              <summary id="match-heading">Choose individual past matches</summary>
              <label id="backfill-all-label" class="check"><input id="backfill-all" type="checkbox"> Apply to all eligible past matches</label>
              <div id="match-rows"></div>
            </details>
            <p id="edit-effect" class="notice" aria-live="polite"></p>
          </div>
          <button id="save-edit" type="submit" class="primary">Approve and save</button>
        </fieldset>
      </form>
    </dialog>
    <footer>Private ledger · PDF extraction sends page images and text only after you opt in. If you query Accounts in chat, results may be sent to the branch’s model provider.</footer>
  </main>
</body>
</html>`;
