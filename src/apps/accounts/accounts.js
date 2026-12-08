import { setupCharts } from "./charts.js";
import { $, accountCurrencies, api, button, node, options, pairControls, request, setStatus, signedMoney } from "./view.js";

const panels = ["dashboard", "ledger", "import", "rules"];
const provenance = { review: "Needs review", automatic: "Automatic", approved: "Operator-approved" };
let setup, charts, panel;
let ledgerOffset = 0, ledgerSequence = 0, ruleOffset = 0, rulesSequence = 0;

const branch = new URLSearchParams(location.search).get("branch");
if (/^[1-9]\d*$/u.test(branch ?? "") && Number.isSafeInteger(Number(branch))) $("chat-link").href = "/#" + branch;

function short(text, length = 145) { return text.length > length ? text.slice(0, length - 1) + "…" : text; }
function amount(row) { return signedMoney(row, setup.currencies); }
function ledgerAccountOptions() {
  const currency = $("ledger-currency").value;
  options($("ledger-account"), setup.accounts.filter(account => !currency || account.currency === currency).map(account => account.name), "All accounts");
}
function accountOptions() {
  $("known-accounts").replaceChildren(...setup.accounts.map(account => new Option(account.name, account.name)));
  options($("ledger-currency"), accountCurrencies(setup.accounts), "All currencies");
  ledgerAccountOptions();
  charts.update(setup);
}

function reviewInLedger({ currency = "", account = "", from = "", to = "" }) {
  $("ledger-queue").value = "review";
  $("ledger-currency").value = currency;
  ledgerAccountOptions();
  $("ledger-account").value = account;
  $("ledger-from").value = from;
  $("ledger-to").value = to;
  ledgerOffset = 0;
}

function openPanel() {
  if (!setup) return;
  const hash = location.hash.slice(1);
  const next = panels.includes(hash) ? hash : "dashboard";
  const moved = panel && panel !== next;
  panel = next;
  for (const section of panels) $(section).hidden = section !== panel;
  if (moved) {
    const heading = $(panel).querySelector("h2");
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
  for (const link of document.querySelectorAll(".accounts-header nav a")) {
    if (link.hash === "#" + panel) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (panel === "dashboard") charts.refresh();
  if (panel === "ledger") void ledger();
  if (panel === "rules") void rules();
}
window.addEventListener("hashchange", openPanel);
for (const link of document.querySelectorAll(".accounts-header nav a")) {
  link.addEventListener("click", () => { if (location.hash === link.hash) openPanel(); });
}

function outcome(row) {
  return [setup.kinds[row.kind], row.category, row.subcategory, row.merchant].filter(Boolean).join(" · ");
}

function pageButtons(container, page, go) {
  const size = Number(container.dataset.size || page.rows.length);
  const children = [];
  const turn = offset => {
    window.scrollTo(0, 0);
    go(offset);
  };
  if (page.offset) children.push(button("Previous", () => turn(Math.max(0, page.offset - size))));
  if (page.next != null) { container.dataset.size = page.rows.length; children.push(button("Next", () => turn(page.next))); }
  container.replaceChildren(...children);
}

function ledgerCard(row) {
  const article = node("article", undefined, "panel ledger-card");
  const first = node("div", undefined, "ledger-identity");
  first.append(node("h3", row.merchant || "Transaction"), node("p", `${row.account} · ${row.datetime}`, "muted"),
    node("p", short(row.details, 220), "bank-details"));
  if (row.paymentType.trim()) first.append(node("p", `Payment type: ${row.paymentType}`, "muted"));
  const status = node("div", undefined, "ledger-classification");
  const used = row.kind !== "savings" && row.kind !== "transfer";
  function field(label, value) {
    return node("p", `${label}: ${value ?? "—"} · ${value ? provenance[row.provenance] : used ? "Needs review" : "Not applicable"}`);
  }
  status.append(node("p", `${setup.kinds[row.kind]} · ${provenance[row.provenance]}`, "kind"),
    field("Category", row.category), field("Subcategory", row.subcategory));
  const action = node("div", undefined, "ledger-action");
  const edit = button(row.needsReview ? "Review" : "Edit", () => void openEdit(row.id));
  edit.setAttribute("aria-label", `${edit.textContent} ${row.merchant || "transaction"} on ${row.day} for ${amount(row)}`);
  action.append(node("strong", amount(row), "row-amount"), edit);
  article.append(first, status, action);
  return article;
}

async function ledger(offset = ledgerOffset) {
  const sequence = ++ledgerSequence;
  setStatus("ledger-status", "Refreshing ledger…");
  try {
    const data = await api("ledger", { offset, queue: $("ledger-queue").value, currency: $("ledger-currency").value,
      account: $("ledger-account").value, from: $("ledger-from").value, to: $("ledger-to").value });
    if (sequence !== ledgerSequence) return;
    // When an edit removes the last item from a review page, return to the first page of that queue.
    if (!data.rows.length && offset > 0) { void ledger(0); return; }
    ledgerOffset = data.offset;
    setStatus("ledger-status", `${data.reviewCount} need review in this range${data.rows.length ? ` · Showing ${data.offset + 1}–${data.offset + data.rows.length}` : ""}`);
    $("ledger-rows").replaceChildren(...(data.rows.length ? data.rows.map(ledgerCard) :
      [node("p", "No transactions in this view. Try All transactions or a different date range.", "panel")]));
    pageButtons($("ledger-pages"), data, next => void ledger(next));
  } catch (error) {
    if (sequence !== ledgerSequence) return;
    $("ledger-rows").replaceChildren(); $("ledger-pages").replaceChildren();
    setStatus("ledger-status", error.message, true);
  }
}
$("ledger-form").addEventListener("submit", event => { event.preventDefault(); void ledger(0); });
$("ledger-currency").addEventListener("change", ledgerAccountOptions);

// Keep the chosen file and statement preview in this tab only. Neither server endpoint saves the upload itself.
let upload, previewSequence = 0, pdfModel, modelSequence = 0, pdfRequest;
const importFile = $("import-file"), importAccount = $("import-account"), importCurrency = $("import-currency");
const confirm = $("commit-import"), acceptOverlap = $("accept-overlap"), acceptPdf = $("accept-pdf");
const pdfConsent = $("pdf-consent"), previewButton = $("preview-import");
const isPdf = file => file && (file.type === "application/pdf" || /\.pdf$/iu.test(file.name));

function resetImportPreview() {
  previewSequence++;
  pdfRequest?.abort();
  pdfRequest = upload = undefined;
  pdfConsent.checked = false;
  previewButton.disabled = false;
  $("import-preview").hidden = true;
  for (const id of ["preview-rows", "preview-overlaps", "pdf-rows"]) $(id).replaceChildren();
  setStatus("import-status", "");
}
async function loadPdfModel() {
  const sequence = ++modelSequence;
  pdfModel = undefined;
  pdfConsent.checked = false;
  $("pdf-consent-label").hidden = true;
  $("pdf-consent-text").textContent = "";
  $("pdf-disclosure").hidden = !isPdf(importFile.files[0]);
  if ($("pdf-disclosure").hidden) return;
  setStatus("pdf-model-status", "Checking which model will receive PDF text…");
  try {
    const model = await api("import/pdf", { branch });
    if (sequence !== modelSequence) return;
    pdfModel = model;
    $("pdf-consent-text").textContent = `PDF text will be sent to ${model.provider}/${model.modelId}. I agree for this upload.`;
    $("pdf-consent-label").hidden = false;
    setStatus("pdf-model-status", "");
  } catch (error) {
    if (sequence === modelSequence) setStatus("pdf-model-status", error.message, true);
  }
}
function selectedImportAccount() {
  return setup.accounts.find(account => account.name === importAccount.value.trim());
}
function chooseImportCurrency() {
  const account = selectedImportAccount();
  if (account) importCurrency.value = account.currency;
}
importAccount.addEventListener("input", () => { resetImportPreview(); chooseImportCurrency(); });
importCurrency.addEventListener("change", resetImportPreview);
importFile.addEventListener("change", () => { resetImportPreview(); void loadPdfModel(); });
function updateConfirm() {
  confirm.disabled = (!$("accept-overlap-label").hidden && !acceptOverlap.checked) || (!$("accept-pdf-label").hidden && !acceptPdf.checked);
}
for (const input of [acceptOverlap, acceptPdf]) input.addEventListener("change", updateConfirm);

function previewRows(rows, currency) {
  const list = node("ul", undefined, "sample-list");
  list.replaceChildren(...rows.map(row => {
    const item = node("li");
    item.append(node("strong", `Line ${row.line} · ${row.datetime} · ${amount({ ...row, currency })}`),
      node("p", short(row.details), "bank-details"),
      node("p", row.classification ? `Automatic: ${outcome(row.classification)}` : "Needs review", "muted"));
    return item;
  }));
  return list;
}
function renderPreview(data, pdfRows) {
  $("import-preview").hidden = false;
  $("preview-summary").textContent = `${data.account} · ${data.currency} · ${data.rowCount} rows: ${data.additions} new (${data.automatic} automatic), ${data.skips} already covered` +
    (data.overlaps ? `, ${data.overlaps} possible overlaps among the new rows` : "") +
    (data.invalid || data.conflicts ? `, ${data.invalid} invalid and ${data.conflicts} conflicting` : "") + ".";
  const errors = $("preview-errors");
  errors.hidden = !data.errors.length;
  errors.replaceChildren(...data.errors.map(error => node("li", error)));
  if (data.errors.length) errors.append(node("li", pdfRows ? "Nothing will be imported. Check the file or try the bank’s CSV export." : "Nothing will be imported. Correct the CSV, then preview it again."));
  const sample = $("preview-rows");
  sample.replaceChildren();
  if (!pdfRows && data.sample.length) sample.append(node("h4", `First ${data.sample.length} new rows`), previewRows(data.sample, data.currency));
  if (data.repeated) sample.append(node("p", "This same batch was already imported. Nothing to do."));
  else if (!data.additions && !data.errors.length) sample.append(node("p", "All bank transaction IDs in this file are already in the ledger."));
  const overlaps = $("preview-overlaps");
  overlaps.hidden = !data.overlaps;
  overlaps.replaceChildren();
  if (data.overlaps) overlaps.append(node("h4", `Possible overlaps · showing ${data.flagged.length} of ${data.overlaps}`),
    node("p", "These match the day, bank details and amount of existing rows, but a stable bank ID is missing from one side. " +
      (pdfRows ? "If they are not new transactions, use a CSV without the already imported rows." : "If they are not new transactions, remove them from the CSV and preview again.") +
      " Identical purchases can be legitimate."),
    previewRows(data.flagged, data.currency));
  $("pdf-review").hidden = !pdfRows;
  if (pdfRows) {
    const list = node("ol", undefined, "sample-list");
    list.append(...pdfRows.map((row, index) => {
      const item = node("li");
      item.append(node("strong", `${index + 1} · ${row.datetime} · ${amount({ ...row, currency: data.currency })}`),
        node("p", row.details, "bank-details"), node("p", row.paymentType || "No payment type", "bank-details muted"));
      return item;
    }));
    $("pdf-rows").append(list);
  }
  acceptOverlap.checked = acceptPdf.checked = false;
  $("accept-overlap-label").hidden = !data.overlaps || !data.token;
  $("accept-pdf-label").hidden = !pdfRows || !data.token || !data.additions;
  confirm.hidden = !data.token || !data.additions;
  updateConfirm();
}

$("import-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (pdfRequest) return;
  const file = importFile.files[0];
  const pdf = isPdf(file);
  const accepted = pdfConsent.checked && pdfModel;
  resetImportPreview();
  const sequence = previewSequence;
  const selection = { account: importAccount.value, currency: importCurrency.value };
  try {
    let csv, rows;
    if (pdf) {
      if (!accepted) {
        if (!pdfModel) {
          await loadPdfModel();
          if (sequence !== previewSequence || !pdfModel) return;
        }
        throw new Error("Accept the disclosed model before extracting PDF text, or choose CSV.");
      }
      const account = selectedImportAccount();
      if (account && account.currency !== selection.currency) {
        throw new Error(`That account already uses ${account.currency}. Select that currency or use a distinct account name.`);
      }
      if (file.size > accepted.maxPdfBytes) throw new Error(`Choose a PDF up to ${accepted.maxPdfBytes / 1024 / 1024} MiB.`);
      pdfRequest = new AbortController();
      previewButton.disabled = true;
      setStatus("import-status", "Extracting PDF transactions for review…");
      ({ csv, rows } = await request("import/pdf", { branch, currency: selection.currency }, {
        method: "POST", body: file, headers: { "Content-Type": "application/pdf", [accepted.consentHeader]: accepted.consent },
        signal: AbortSignal.any([pdfRequest.signal, AbortSignal.timeout(accepted.timeoutMs + 5_000)]),
      }));
    } else {
      setStatus("import-status", "Reading and validating your CSV…");
      if (!file || file.size > setup.maxCsvBytes) throw new Error(`Choose a UTF-8 CSV up to ${setup.maxCsvBytes / 1024} KiB.`);
      try { csv = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()); }
      catch { throw new Error("Could not read the file as UTF-8. Export or save it as UTF-8 CSV and try again."); }
    }
    if (sequence !== previewSequence) return;
    const data = await api("import/preview", null, "POST", { ...selection, csv });
    if (sequence !== previewSequence) return;
    if (data.token && data.additions) upload = { account: data.account, currency: data.currency, csv, token: data.token };
    renderPreview(data, rows);
    setStatus("import-status", "");
  } catch (error) {
    if (sequence !== previewSequence) return;
    setStatus("import-status", error instanceof TypeError && pdf ? "Could not complete the PDF request. Try again or use a CSV." : error.message, true);
    if (pdfRequest) void loadPdfModel(); // A retry must disclose the current model again.
  } finally {
    if (sequence === previewSequence) {
      pdfRequest = undefined;
      previewButton.disabled = false;
    }
  }
});

confirm.addEventListener("click", async () => {
  if (!upload || confirm.disabled) return;
  const fields = $("import-fields");
  fields.disabled = confirm.disabled = acceptOverlap.disabled = acceptPdf.disabled = true;
  setStatus("import-status", "Saving the statement…");
  try {
    const { account, currency } = upload;
    const result = await api("import/commit", null, "POST", { ...upload, acceptOverlap: acceptOverlap.checked });
    resetImportPreview();
    importFile.value = "";
    void loadPdfModel();
    const saved = `Imported ${result.added} transactions; ${result.skipped} already covered. `;
    try {
      setup = await api("setup");
      accountOptions();
      if (panel === "dashboard" || panel === "ledger") openPanel();
    } catch (error) {
      setStatus("import-status", saved);
      setStatus("notice", `Statement saved, but the account list could not refresh. Reload Accounts. ${error.message}`, true);
      return;
    }
    setStatus("import-status", saved);
    const link = node("a", "Open review queue"); link.href = "#ledger";
    link.addEventListener("click", () => reviewInLedger({ account, currency }));
    $("import-status").append(link);
  } catch (error) {
    setStatus("import-status", error.message, true);
    updateConfirm();
  } finally { fields.disabled = acceptOverlap.disabled = acceptPdf.disabled = false; }
});

const dialog = $("edit-dialog"), editFields = $("edit-fields"), editKind = $("edit-kind"), editCategory = $("edit-category"),
  editSubcategory = $("edit-subcategory"), editMerchant = $("edit-merchant"), saveRule = $("save-rule"), backfillAll = $("backfill-all");
let editContext, editSequence = 0;

function renderEditOriginal(row) {
  const original = $("edit-original");
  original.replaceChildren(node("strong", `${row.account} · ${row.datetime} · ${amount(row)}`),
    node("p", row.details, "bank-details"),
    node("p", `Original payment type: ${row.paymentType || "—"} · Bank transaction ID: ${row.sourceId || "—"}`, "muted"),
    node("p", `Current: ${outcome(row)} · ${provenance[row.provenance]}`, "muted"));
}
function matchChecks() { return [...$("match-rows").querySelectorAll("input")]; }
function pastSelection() { return backfillAll.checked ? "all" : matchChecks().filter(input => input.checked).map(input => Number(input.value)); }
function editEffect() {
  if (!editContext) return;
  const canTeach = editKind.value !== "unassigned";
  if (!canTeach) {
    saveRule.checked = backfillAll.checked = false;
    for (const input of matchChecks()) input.checked = false;
  }
  saveRule.disabled = backfillAll.disabled = !canTeach;
  for (const input of matchChecks()) input.disabled = !canTeach || backfillAll.checked;
  const past = pastSelection();
  const count = past === "all" ? editContext.eligible : past.length;
  const now = outcome({ kind: editKind.value, category: editCategory.value, subcategory: editSubcategory.value, merchant: editMerchant.value.trim() });
  $("edit-effect").textContent = `Approve this row as ${now}. ` +
    (count ? `${count} other selected rows will get the same values, marked Automatic. ` : "No other rows will change. ") +
    (saveRule.checked ? "New exact matches will get these values automatically." : editContext.rule ? "The existing rule will not change." : "No rule will be saved.");
}
function categoryOptions(category = editCategory.value, subcategory = editSubcategory.value) {
  const labels = editKind.value === "income" ? ["Income"] : editKind.value === "expense" || editKind.value === "refund"
    ? Object.keys(setup.taxonomy).filter(value => value !== "Income") : [];
  options(editCategory, labels, "—", category);
  editCategory.disabled = !labels.length;
  pairControls(setup.taxonomy, editCategory, editSubcategory, subcategory);
}
function renderEditor(data) {
  const { row, rule, matches, eligible, automatic } = data;
  renderEditOriginal(row);
  const excluded = row.amountIn ? ["expense"] : ["income", "refund"];
  options(editKind, Object.entries(setup.kinds).filter(([kind]) => !excluded.includes(kind)), null, row.kind);
  categoryOptions(row.category, row.subcategory);
  editMerchant.value = row.merchant ?? "";
  saveRule.checked = backfillAll.checked = false;
  $("edit-rule").textContent = `Only ${row.amountIn ? "money in" : "money out"} in this account with the same bank details can match. ` +
    (rule ? `Current ${rule.paused ? "paused" : "active"} rule: ${outcome(rule)}. Saving a rule here replaces it.` : "No rule has been saved for these bank details.");
  $("match-summary").textContent = `${eligible} eligible past matches (${automatic} already automatic). ${data.protected} operator-approved matches are protected.`;
  $("match-details").hidden = !eligible;
  $("match-details").open = false;
  $("match-heading").textContent = `Choose past matches · showing ${matches.length} of ${eligible}`;
  $("match-rows").replaceChildren(...matches.map(match => {
    const label = node("label", undefined, "check match-row");
    const input = node("input"); input.type = "checkbox"; input.value = match.id;
    const body = node("span");
    body.append(node("strong", `${match.datetime} · ${amount(match)}`), node("span", short(match.details), "bank-details"),
      node("small", `${outcome(match)} · ${provenance[match.provenance]}`));
    label.append(input, body);
    return label;
  }));
  editEffect();
}

async function openEdit(id) {
  const sequence = ++editSequence;
  editContext = undefined;
  editFields.hidden = true;
  $("cancel-edit").disabled = false;
  setStatus("edit-status", "Loading original details and exact matches…");
  if (!dialog.open) dialog.showModal();
  try {
    const data = await api("transactions/" + id);
    if (sequence !== editSequence || !dialog.open) return;
    editContext = data;
    renderEditor(data);
    setStatus("edit-status", ""); editFields.hidden = false;
    editKind.focus();
  } catch (error) {
    if (sequence === editSequence && dialog.open) setStatus("edit-status", error.message, true);
  }
}
$("cancel-edit").addEventListener("click", () => dialog.close());
dialog.addEventListener("cancel", event => { if (editFields.disabled) event.preventDefault(); });
editKind.addEventListener("change", () => categoryOptions());
editCategory.addEventListener("change", () => pairControls(setup.taxonomy, editCategory, editSubcategory, ""));
editFields.addEventListener("change", editEffect);
editMerchant.addEventListener("input", editEffect);
$("edit-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!editContext || editFields.disabled) return;
  const input = { token: editContext.token, kind: editKind.value, category: editCategory.value, subcategory: editSubcategory.value,
    merchant: editMerchant.value.trim(), past: pastSelection(), saveRule: saveRule.checked };
  editFields.disabled = $("cancel-edit").disabled = true;
  setStatus("edit-status", "Saving classification…");
  try {
    const result = await api("transactions/" + editContext.row.id, null, "PUT", input);
    dialog.close();
    setStatus("notice", `Transaction approved. ${result.updated} other rows updated.${result.savedRule ? " Rule saved and enabled." : ""}`);
    openPanel();
  } catch (error) { setStatus("edit-status", error.message, true); }
  finally { editFields.disabled = $("cancel-edit").disabled = false; }
});

async function rules(offset = ruleOffset) {
  const sequence = ++rulesSequence;
  setStatus("rules-status", "Refreshing rules…");
  try {
    const data = await api("rules", { offset });
    if (sequence !== rulesSequence) return;
    ruleOffset = data.offset;
    setStatus("rules-status", data.rows.length ? `Showing rules ${data.offset + 1}–${data.offset + data.rows.length}` : "");
    $("rules-rows").replaceChildren(...(data.rows.length ? data.rows.map(rule => {
      const article = node("article", undefined, "panel rule-card");
      article.append(node("h3", `${rule.paused ? "Paused" : "Active"} · ${rule.account} · ${rule.currency} · ${rule.incoming ? "money in" : "money out"}`),
        node("p", rule.descriptor, "bank-details"), node("p", outcome(rule), "muted"));
      const actions = node("div", undefined, "actions");
      const toggle = button(rule.paused ? "Resume" : "Pause", async () => {
        toggle.disabled = true;
        try { await api("rules/" + rule.id, null, "PUT", { paused: !rule.paused }); await rules(); }
        catch (error) { setStatus("rules-status", error.message, true); toggle.disabled = false; }
      });
      actions.append(toggle, button("Edit rule", () => void openEdit(rule.exampleId)));
      article.append(actions);
      return article;
    }) : [node("p", "No rules yet. Review a transaction and choose to save its match for future imports.", "panel")]));
    pageButtons($("rules-pages"), data, next => void rules(next));
  } catch (error) {
    if (sequence !== rulesSequence) return;
    $("rules-rows").replaceChildren(); $("rules-pages").replaceChildren();
    setStatus("rules-status", error.message, true);
  }
}

try {
  setup = await api("setup");
  charts = setupCharts(setup, reviewInLedger);
  options(importCurrency, Object.keys(setup.currencies), "Select currency");
  accountOptions();
  $("startup").hidden = true;
  openPanel();
} catch (error) { setStatus("startup", `Could not open Accounts. Reload the page to retry. ${error.message}`, true); }