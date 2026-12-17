import { setupCharts } from "./charts.js";
import { $, accountCurrencies, api, button, node, options, pairControls, request, setStatus, signedMoney } from "./view.js";

const panels = ["dashboard", "ledger", "import", "rules", "proposals"];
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
  if (panel === "proposals") { void loadLabels(); void loadProposal(); }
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

// Keep the selected files and preview in this tab. Neither preview nor extraction saves uploads.
let upload, previewWork, pdfModel, modelSequence = 0, committing = false;
const importFile = $("import-file"), importAccount = $("import-account"), importCurrency = $("import-currency");
const confirm = $("commit-import"), acceptOverlap = $("accept-overlap"), acceptPdf = $("accept-pdf");
const pdfConsent = $("pdf-consent"), previewButton = $("preview-import");
const isPdf = file => file.type === "application/pdf" || /\.pdf$/iu.test(file.name);
const fileLabel = (file, index) => `File ${index + 1}: ${file.name}`;
const pdfResponseGraceMs = 5_000; // Let an Accounts deadline response reach the browser.

function resetImportPreview() {
  previewWork?.abort();
  previewWork = upload = undefined;
  pdfConsent.checked = acceptPdf.checked = acceptOverlap.checked = false;
  previewButton.disabled = pdfConsent.disabled = false;
  $("import-preview").hidden = true;
  for (const id of ["preview-rows", "pdf-rows"]) $(id).replaceChildren();
  setStatus("import-status", "");
}
async function loadPdfModel() {
  const sequence = ++modelSequence;
  const count = Array.from(importFile.files).filter(isPdf).length;
  pdfModel = undefined;
  pdfConsent.checked = false;
  $("pdf-consent-label").hidden = true;
  $("pdf-consent-text").textContent = "";
  $("pdf-disclosure").hidden = !count;
  if (!count) return;
  const selected = `${count} selected PDF${count === 1 ? "" : "s"}`;
  setStatus("pdf-model-status", `${selected}. Checking which model will receive the PDF pages…`);
  try {
    const model = await api("import/pdf", { branch });
    if (sequence !== modelSequence) return;
    pdfModel = model;
    $("pdf-consent-text").textContent = `Page images and text will be sent to ${model.provider}/${model.modelId} for ${selected}. I agree for this batch.`;
    $("pdf-consent-label").hidden = false;
    setStatus("pdf-model-status", "");
  } catch (error) {
    if (sequence === modelSequence) setStatus("pdf-model-status", `${selected}. Could not load consent details. ${error.message}`, true);
  }
}
function chooseImportCurrency() {
  const account = setup.accounts.find(account => account.name === importAccount.value.trim());
  if (account) importCurrency.value = account.currency;
}
importAccount.addEventListener("input", () => { resetImportPreview(); chooseImportCurrency(); });
importCurrency.addEventListener("change", resetImportPreview);
importFile.addEventListener("change", () => { resetImportPreview(); void loadPdfModel(); });
function updateConfirm() {
  confirm.disabled = committing || (!$("accept-overlap-label").hidden && !acceptOverlap.checked) || (!$("accept-pdf-label").hidden && !acceptPdf.checked);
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
function renderPreview(data, files, extracted) {
  const total = { rowCount: 0, additions: 0, automatic: 0, skips: 0, overlaps: 0, invalid: 0, conflicts: 0 };
  for (const file of data.files) for (const field of Object.keys(total)) total[field] += file[field];
  const counts = file => {
    const problems = file.invalid || file.conflicts ? `, ${file.invalid} invalid and ${file.conflicts} conflicting` : "";
    return `${file.rowCount} rows: ${file.additions} new (${file.automatic} automatic), ${file.skips} already covered${problems}`;
  };
  $("import-preview").hidden = false;
  $("preview-summary").textContent = `${data.account} · ${data.currency} · ${files.length} ${files.length === 1 ? "file" : "files"} · ` +
    counts(total) + (total.overlaps ? `, ${total.overlaps} possible overlaps` : "") + ".";
  $("preview-errors").hidden = !!data.token;
  $("preview-overlaps").hidden = !total.overlaps;
  $("preview-rows").replaceChildren(...data.files.map((file, index) => {
    const section = node("section", undefined, "import-result");
    section.append(node("h4", fileLabel(files[index], index)), node("p", counts(file) + "."));
    if (file.errors.length) {
      const errors = node("ul", undefined, "error");
      errors.append(...file.errors.map(message => node("li", message)));
      section.append(errors);
    } else if (file.repeated) section.append(node("p", "This same file is already covered by the ledger or an earlier selected file."));
    else if (!file.additions) section.append(node("p", "All stable IDs in this file are already covered."));
    if (!extracted[index] && file.sample.length) section.append(node("p", `First ${file.sample.length} new rows`), previewRows(file.sample, data.currency));
    if (file.overlaps) section.append(node("p", `Possible overlaps · showing ${file.flagged.length} of ${file.overlaps}`, "warning"), previewRows(file.flagged, data.currency));
    return section;
  }));
  $("pdf-review").hidden = !extracted.some(Boolean);
  $("pdf-rows").replaceChildren(...extracted.flatMap((rows, index) => {
    if (!rows) return [];
    const list = node("ol", undefined, "sample-list");
    list.append(...rows.map((row, number) => {
      const item = node("li");
      item.append(node("strong", `${number + 1} · ${row.datetime} · ${amount({ ...row, currency: data.currency })}`),
        node("p", row.details, "bank-details"), node("p", row.paymentType || "No payment type", "bank-details muted"));
      return item;
    }));
    return [node("h5", fileLabel(files[index], index), "import-result"), list];
  }));
  $("accept-overlap-label").hidden = !total.overlaps || !data.token;
  $("accept-pdf-label").hidden = $("pdf-review").hidden || !data.token || !total.additions;
  confirm.hidden = !data.token || !total.additions;
  updateConfirm();
  return !confirm.hidden;
}

$("import-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (previewWork || committing) return;
  const files = Array.from(importFile.files);
  const hasPdf = files.some(isPdf);
  const accepted = pdfConsent.checked && pdfModel;
  resetImportPreview();
  const { signal } = previewWork = new AbortController();
  previewButton.disabled = pdfConsent.disabled = true;
  const selection = { account: importAccount.value, currency: importCurrency.value };
  const csvTexts = [], extracted = [];
  const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, current = "", extracting = false, validatingBatch = false;
  function keepCsv(index, csv) {
    bytes += encoder.encode(csv).byteLength;
    if (bytes > setup.maxBatchCsvBytes) throw new Error(`The batch exceeds ${setup.maxBatchCsvBytes / 1024 / 1024} MiB of combined CSV text. Choose fewer files.`);
    csvTexts[index] = csv;
  }
  try {
    if (!files.length || files.length > setup.maxBatchFiles) throw new Error(`Choose 1 to ${setup.maxBatchFiles} statement files.`);
    if (hasPdf && !accepted) {
      if (!pdfModel) await loadPdfModel();
      if (signal.aborted || !pdfModel) return;
      throw new Error("Accept the disclosed model before extracting PDF transactions, or choose CSV.");
    }
    // Reject locally detectable size and encoding errors before sending any PDF pages off-host.
    for (const [index, file] of files.entries()) {
      current = fileLabel(file, index);
      if (isPdf(file)) {
        if (file.size > accepted.maxPdfBytes) throw new Error(`Choose a PDF up to ${accepted.maxPdfBytes / 1024 / 1024} MiB.`);
        continue;
      }
      if (file.size > setup.maxCsvBytes) throw new Error(`Choose a UTF-8 CSV up to ${setup.maxCsvBytes / 1024} KiB.`);
      setStatus("import-status", `${current} — Reading CSV…`);
      let csv;
      try { csv = decoder.decode(await file.arrayBuffer()); }
      catch { throw new Error("Could not read the file as UTF-8. Export or save it as UTF-8 CSV and try again."); }
      if (signal.aborted) return;
      keepCsv(index, csv);
    }
    current = "";
    // Each PDF is its own request. Run up to the host's limit at once; the first failure cancels the rest.
    const pdfs = [...files.entries()].filter(([, file]) => isPdf(file));
    const siblings = new AbortController();
    let next = 0, done = 0, failed;
    const progress = () => setStatus("import-status", `Extracting PDF transactions for review — ${done} of ${pdfs.length} done…`);
    const extractNext = async () => {
      while (!failed && next < pdfs.length) {
        const [index, file] = pdfs[next++];
        try {
          const result = await request("import/pdf", { branch, currency: selection.currency }, {
            method: "POST", body: file, headers: {
              "Content-Type": "application/pdf", [accepted.consentHeader]: accepted.consent,
              [accepted.accountHeader]: encodeURIComponent(selection.account),
            },
            signal: AbortSignal.any([signal, siblings.signal, AbortSignal.timeout(accepted.timeoutMs + pdfResponseGraceMs)]),
          });
          if (typeof result?.csv !== "string" || !Array.isArray(result.rows)) {
            throw new Error("The browser received an unexpected PDF response from Accounts. Try again or use a CSV.");
          }
          keepCsv(index, result.csv);
          extracted[index] = result.rows;
          done++;
          if (!failed && !signal.aborted) progress();
        } catch (error) {
          if (!failed) {
            failed = { label: fileLabel(file, index), error };
            siblings.abort();
          }
        }
      }
    };
    if (pdfs.length) {
      extracting = true;
      progress();
      await Promise.all(Array.from({ length: Math.min(accepted.maxConcurrent, pdfs.length) }, extractNext));
      if (signal.aborted) return;
      if (failed) {
        current = failed.label;
        throw failed.error;
      }
    }
    validatingBatch = true;
    setStatus("import-status", "Validating the batch…");
    const data = await api("import/batch/preview", null, "POST", { ...selection, files: csvTexts }, signal);
    if (signal.aborted) return;
    if (renderPreview(data, files, extracted)) upload = { account: data.account, currency: data.currency, files: csvTexts, token: data.token };
    setStatus("import-status", "");
  } catch (error) {
    if (signal.aborted) return;
    const stage = current || (validatingBatch ? "Batch preview" : "");
    setStatus("import-status", stage ? `${stage} — ${error.message} No files were imported.` : error.message, true);
    if (validatingBatch) $("import-preview").hidden = true;
    if (current && extracting) void loadPdfModel(); // A retry must disclose the current model again.
  } finally {
    if (!signal.aborted) {
      previewWork = undefined;
      previewButton.disabled = pdfConsent.disabled = false;
    }
  }
});

confirm.addEventListener("click", async () => {
  if (!upload || confirm.disabled || committing) return;
  const fields = $("import-fields");
  committing = fields.disabled = confirm.disabled = acceptOverlap.disabled = acceptPdf.disabled = true;
  setStatus("import-status", "Saving the batch…");
  try {
    const { account, currency } = upload;
    const result = await api("import/batch/commit", null, "POST", { ...upload, acceptOverlap: acceptOverlap.checked });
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
      setStatus("notice", `Batch saved, but the account list could not refresh. Reload Accounts. ${error.message}`, true);
      return;
    }
    setStatus("import-status", saved);
    const link = node("a", "Open review queue"); link.href = "#ledger";
    link.addEventListener("click", () => reviewInLedger({ account, currency }));
    $("import-status").append(link);
  } catch (error) {
    setStatus("import-status", error.message, true);
  } finally {
    committing = fields.disabled = acceptOverlap.disabled = acceptPdf.disabled = false;
    updateConfirm();
  }
});

const dialog = $("edit-dialog"), editFields = $("edit-fields"), editKind = $("edit-kind"), editCategory = $("edit-category"),
  editSubcategory = $("edit-subcategory"), editMerchant = $("edit-merchant"), saveRule = $("save-rule"),
  applyExisting = $("apply-existing"), backfillAll = $("backfill-all");
const matchMode = $("match-mode"), rulePattern = $("rule-pattern"), previewMatches = $("preview-matches"), saveEdit = $("save-edit");
let editPath, editContext, editSequence = 0;
const rulePath = rule => `${rule.matchMode === "regex" ? "regex-rules" : "rules"}/${rule.id}`;
const matchDraft = () => ({ matchMode: matchMode.value, pattern: matchMode.value === "regex" ? rulePattern.value : null });

function renderEditOriginal(row) {
  const original = $("edit-original");
  original.replaceChildren(node("strong", `${row.account} · ${row.datetime} · ${amount(row)}`),
    node("p", row.details, "bank-details"),
    node("p", `Original payment type: ${row.paymentType || "—"} · Bank transaction ID: ${row.sourceId || "—"}`, "muted"),
    node("p", `Current: ${outcome(row)} · ${provenance[row.provenance]}`, "muted"));
}
function matchChecks() { return [...$("match-rows").querySelectorAll("input")]; }
function pastSelection() {
  if (applyExisting.checked) return "unassigned";
  if (backfillAll.checked) return "all";
  return matchChecks().filter(input => input.checked).map(input => Number(input.value));
}
function editEffect() {
  if (!editContext) return;
  const { target, rule, token } = editContext;
  const canTeach = editKind.value !== "unassigned";
  const conflict = target && rule && (target.id !== rule.id || target.matchMode !== rule.matchMode);
  if (!canTeach) saveRule.checked = applyExisting.checked = backfillAll.checked = false;
  for (const input of matchChecks()) {
    input.disabled = !canTeach || applyExisting.checked || backfillAll.checked;
    if (!canTeach || applyExisting.checked) input.checked = false;
  }
  const past = pastSelection();
  const incomplete = past === "unassigned" && !editCategory.disabled && (!editCategory.value || !editSubcategory.value);
  saveEdit.disabled = !token || incomplete || !!target && (!canTeach || !!conflict);
  applyExisting.disabled = saveRule.disabled = backfillAll.disabled = !canTeach || !token;
  if (!token) { $("edit-effect").textContent = "Preview these match settings before saving."; return; }
  if (incomplete) { $("edit-effect").textContent = "Choose both a category and a subcategory before applying to all matches."; return; }
  const count = past === "unassigned" ? editContext.unassignedMatches : past === "all" ? editContext.eligible : past.length;
  const backfill = past === "unassigned"
    ? `${count} other matching Unassigned transactions will get this classification, marked Automatic. Only this draft is applied. `
    : count ? `${count} other selected rows will get the same values, marked Automatic, even if another rule would win on import. ` : "No other rows will change. ";
  const now = outcome({ kind: editKind.value, category: editCategory.value, subcategory: editSubcategory.value, merchant: editMerchant.value.trim() });
  $("edit-effect").textContent = (target ? "The example transaction will not change. " : `Approve this row as ${now}. `) + backfill +
    (conflict ? "Another rule already uses this match. Choose another pattern or edit that rule from the list." : target
      ? `Save the rule as ${now}. It will stay ${target.paused ? "paused" : "active"}.`
      : saveRule.checked ? "Save and enable this rule for future imports." : rule ? "The existing rule will not change." : "No rule will be saved.");
}
function categoryOptions(category = editCategory.value, subcategory = editSubcategory.value) {
  const labels = editKind.value === "income" ? ["Income"] : editKind.value === "expense" || editKind.value === "refund"
    ? Object.keys(setup.taxonomy).filter(value => value !== "Income") : [];
  options(editCategory, labels, "—", category);
  editCategory.disabled = !labels.length;
  pairControls(setup.taxonomy, editCategory, editSubcategory, subcategory);
}
function renderMatches() {
  const { row, rule, target, token, matches = [], eligible = 0, automatic, unassignedMatches } = editContext;
  const regex = matchMode.value === "regex";
  $("pattern-fields").hidden = !regex;
  $("backfill-all-label").hidden = !target || regex;
  applyExisting.checked = backfillAll.checked = false;
  $("edit-rule").textContent = `Only ${row.amountIn ? "money in" : "money out"} in this account can match. ` +
    (regex ? "Regex uses original details without normalizing whitespace." : "Exact ignores case and normalizes whitespace.") +
    (target ? ` Editing the ${target.paused ? "paused" : "active"} rule: ${outcome(target)}.` : rule
      ? ` Current ${rule.paused ? "paused" : "active"} rule: ${outcome(rule)}. Saving and enabling replaces it.` : "");
  $("match-summary").textContent = token
    ? (target ? "" : `${unassignedMatches} other matching Unassigned transactions are eligible for Apply this to all existing transactions. `)
      + `${eligible} eligible past matches (${automatic} already Automatic); ${matches.length} can be selected individually. `
      + `${editContext.protected} operator-approved matches are protected.`
    : "Run Preview matches to see eligible past transactions.";
  $("match-details").hidden = !eligible;
  $("match-details").open = regex && !!eligible;
  $("match-heading").textContent = `Choose individual past matches · showing ${matches.length} of ${eligible}`;
  $("match-rows").replaceChildren(...matches.map(match => {
    const label = node("label", undefined, "check match-row");
    const input = node("input"); input.type = "checkbox"; input.value = match.id;
    const body = node("span");
    body.append(node("strong", `${match.datetime} · ${amount(match)}`), node("span", match.details, "bank-details"),
      node("small", `${outcome(match)} · ${provenance[match.provenance]}`));
    label.append(input, body);
    return label;
  }));
  editEffect();
}

function renderEditor(data) {
  const { row, target } = data;
  const fields = target ?? row;
  renderEditOriginal(row);
  const excluded = row.amountIn ? ["expense"] : ["income", "refund"];
  options(editKind, Object.entries(setup.kinds).filter(([kind]) => !excluded.includes(kind)), null, fields.kind);
  categoryOptions(fields.category, fields.subcategory);
  editMerchant.value = fields.merchant ?? (target ? "" : row.details.normalize("NFC").replace(/\s+/gu, " ").trim()
    .slice(0, editMerchant.maxLength).replace(/[\uD800-\uDBFF]$/u, "").trimEnd());
  matchMode.value = data.matchMode;
  rulePattern.value = data.pattern ?? "";
  saveRule.checked = false;
  for (const id of ["apply-existing-help", "apply-existing-label", "save-rule-label", "future-rule-help"]) $(id).hidden = !!target;
  $("edit-heading").textContent = target ? "Edit rule · example transaction" : "Review transaction";
  saveEdit.textContent = target ? "Save rule" : "Approve and save";
  previewMatches.disabled = false;
  renderMatches();
}

async function openEditor(path) {
  const sequence = ++editSequence;
  editPath = path;
  editContext = undefined;
  editFields.hidden = true;
  $("cancel-edit").disabled = false;
  setStatus("edit-status", "Loading original details…");
  if (!dialog.open) dialog.showModal();
  try {
    const data = await api(path);
    if (sequence !== editSequence || !dialog.open) return;
    editContext = data;
    renderEditor(data);
    setStatus("edit-status", ""); editFields.hidden = false;
    editKind.focus();
  } catch (error) {
    if (sequence === editSequence && dialog.open) setStatus("edit-status", error.message, true);
  }
}
function openEdit(id) { return openEditor("transactions/" + id); }
function clearMatchPreview() {
  const { row, target } = editContext;
  editContext = { row, target };
  saveRule.checked = false;
  renderMatches();
}
function changeDraft() {
  if (!editContext) return;
  editSequence++;
  previewMatches.disabled = false;
  clearMatchPreview();
  setStatus("edit-status", "");
}
matchMode.addEventListener("change", changeDraft);
rulePattern.addEventListener("input", changeDraft);
previewMatches.addEventListener("click", async () => {
  if (!editContext || previewMatches.disabled) return;
  const sequence = ++editSequence;
  previewMatches.disabled = true;
  clearMatchPreview();
  setStatus("edit-status", "Previewing matches…");
  try {
    const data = await api(editPath + "/preview", null, "POST", matchDraft());
    if (sequence !== editSequence || !dialog.open) return;
    if (JSON.stringify([data.row, data.target]) !== JSON.stringify([editContext.row, editContext.target])) {
      setStatus("edit-status", "The transaction or rule has changed since you opened it. Close and reopen the editor to review the new values.", true);
      return;
    }
    editContext = data;
    renderEditOriginal(data.row);
    renderMatches();
    setStatus("edit-status", "Matches previewed. Nothing has been saved.");
  } catch (error) {
    if (sequence === editSequence && dialog.open) setStatus("edit-status", error.message, true);
  } finally {
    if (sequence === editSequence) previewMatches.disabled = false;
  }
});
$("cancel-edit").addEventListener("click", () => dialog.close());
dialog.addEventListener("cancel", event => { if (editFields.disabled) event.preventDefault(); });
editKind.addEventListener("change", () => categoryOptions());
editCategory.addEventListener("change", () => pairControls(setup.taxonomy, editCategory, editSubcategory, ""));
editFields.addEventListener("change", editEffect);
editMerchant.addEventListener("input", editEffect);
$("edit-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!editContext?.token || editFields.disabled || saveEdit.disabled) return;
  const input = { ...matchDraft(), token: editContext.token, kind: editKind.value, category: editCategory.value, subcategory: editSubcategory.value,
    merchant: editMerchant.value.trim(), past: pastSelection(), saveRule: saveRule.checked };
  editFields.disabled = $("cancel-edit").disabled = true;
  setStatus("edit-status", "Saving classification…");
  try {
    const result = await api(editPath, null, "PUT", input);
    dialog.close();
    setStatus("notice", editContext.target ? `Rule saved. ${result.updated} other rows updated.` :
      `Transaction approved. ${result.updated} other rows updated.${result.savedRule ? " Rule saved and enabled." : ""}`);
    openPanel();
  } catch (error) { setStatus("edit-status", error.message, true); }
  finally { editFields.disabled = $("cancel-edit").disabled = false; }
});

async function rules(offset = ruleOffset) {
  const sequence = ++rulesSequence;
  setStatus("rules-status", "Refreshing rules…");
  try {
    const data = await api("rules", { offset, matchModes: "all" });
    if (sequence !== rulesSequence) return;
    ruleOffset = data.offset;
    setStatus("rules-status", data.rows.length ? `Showing rules ${data.offset + 1}–${data.offset + data.rows.length}` : "");
    $("rules-rows").replaceChildren(...(data.rows.length ? data.rows.map(rule => {
      const article = node("article", undefined, "panel rule-card");
      article.append(node("h3", `${rule.paused ? "Paused" : "Active"} · ${rule.account} · ${rule.currency} · ${rule.incoming ? "money in" : "money out"}`),
        node("p", rule.matchMode === "regex" ? `Regex on original details · Priority #${rule.id} (lower wins)` : "Exact details · First priority", "muted"),
        node("p", rule.pattern ?? rule.descriptor, "bank-details"), node("p", outcome(rule), "muted"));
      const actions = node("div", undefined, "actions");
      const toggle = button(rule.paused ? "Resume" : "Pause", async () => {
        toggle.disabled = true;
        try { await api(rulePath(rule), null, "PUT", { paused: !rule.paused }); await rules(); }
        catch (error) { setStatus("rules-status", error.message, true); toggle.disabled = false; }
      });
      actions.append(toggle, button("Edit rule", () => void openEditor(rulePath(rule))));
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

let proposalToken, proposalSequence = 0, decidingProposal = false;
const proposalRows = $("proposal-rows"), proposalActions = $("proposal-actions"), refreshProposal = $("refresh-proposal");
const approveProposal = $("approve-proposal"), rejectProposal = $("reject-proposal");

function proposalFields(heading, fields) {
  const column = node("div");
  column.append(node("h5", heading), node("p", `Kind: ${setup.kinds[fields.kind]}`),
    node("p", `Category: ${fields.category ?? "—"}`), node("p", `Subcategory: ${fields.subcategory ?? "—"}`),
    node("p", `Merchant: ${fields.merchant ?? "—"}`, "bank-details"));
  if (fields.provenance) column.append(node("p", `Provenance: ${provenance[fields.provenance]}`));
  return column;
}

const labelPath = "classification-proposals";
const labelRows = $("label-rows"), labelScroll = $("label-scroll"), refreshLabels = $("refresh-labels"), approveAllLabels = $("approve-all-labels");
let labelEntries = new Map(), labelSequence = 0, labelSnapshot, decidingLabel = false, labelRefreshRequested = false, labelPointerReady = 0;

function accidentalLabelClick(event) {
  // A rapid second click/tap can hit the row that just slid up, even with detail == 1.
  return event.detail > 1 || ((event.pointerType || event.detail > 0) && performance.now() < labelPointerReady);
}

function labelEntry(row) {
  const item = node("li", undefined, "label-row");
  item.dataset.rowId = row.id;
  const original = node("div");
  const transaction = `transaction #${row.id}`;
  const heading = node("h4", `#${row.id} · ${row.account} · ${row.datetime.slice(0, 10)}`);
  heading.tabIndex = -1;
  const details = node("details");
  const summary = node("summary", "Original and current labels");
  summary.setAttribute("aria-label", `Original and current labels for ${transaction}`);
  details.append(summary);
  details.addEventListener("toggle", () => {
    if (!details.open || details.children.length > 1) return;
    const more = node("div", undefined, "label-more");
    more.append(node("p", row.datetime, "muted"), node("p", row.details, "bank-details"), proposalFields("Current labels", row.before));
    details.append(more);
  });
  original.append(heading, node("p", `${amount(row)} · ${row.amountIn ? "Money in" : "Money out"}`, "row-amount"),
    node("p", short(row.details), "label-preview"), details);

  const proposed = node("div");
  proposed.append(node("h4", `Proposed: ${setup.kinds[row.after.kind]}`),
    node("p", `Category / subcategory: ${row.after.category ?? "—"} / ${row.after.subcategory ?? "—"}`),
    node("p", `Merchant: ${row.after.merchant ?? "—"}`, "bank-details"));
  if (row.before.kind !== "unassigned" || row.before.provenance === "approved") {
    proposed.append(node("p", "Changes existing labels", "label-review-warning"));
  }

  const actions = node("div", undefined, "actions");
  const buttons = ["Approve", "Reject"].map(verb => {
    const control = button(verb, event => {
      if (!accidentalLabelClick(event) && labelEntries.get(row.token)?.item === item) {
        void decideLabel({ token: row.token, action: verb.toLowerCase() }, heading);
      }
    });
    control.setAttribute("aria-label", `${verb} label for ${transaction}`);
    return control;
  });
  buttons[0].className = "primary";
  actions.append(...buttons);
  item.append(original, proposed, actions);
  return { item, heading, buttons };
}

function setLabelSnapshot(snapshot) {
  labelSnapshot = snapshot;
  approveAllLabels.disabled = !snapshot;
  for (const entry of labelEntries.values()) for (const control of entry.buttons) control.disabled = !snapshot;
}

function renderLabels(next) {
  // Keep surviving rows (and any open details) in place, rather than rebuilding the whole list
  // or returning the scroll pane/focused reader to the top after an individual decision.
  const focusedRow = document.activeElement.closest(".label-row");
  const neighbor = focusedRow?.nextElementSibling ?? focusedRow?.previousElementSibling;
  for (const [token, entry] of labelEntries) if (!next.has(token)) entry.item.remove();
  let cursor = labelRows.firstElementChild;
  for (const { item } of next.values()) {
    if (item === cursor) cursor = cursor.nextElementSibling;
    else labelRows.insertBefore(item, cursor);
  }
  labelScroll.hidden = !next.size;
  labelEntries = next;
  if (panel === "proposals" && (focusedRow && !focusedRow.isConnected || (!next.size && document.activeElement === labelScroll))) {
    (neighbor?.isConnected ? neighbor.querySelector("h4") : refreshLabels).focus({ preventScroll: true });
  }
}

function showLabelReview({ counts, snapshot }, next, note) {
  renderLabels(next);
  const shown = next.size.toLocaleString("en");
  approveAllLabels.textContent = `${counts.pending > next.size ? "Approve shown" : "Approve all"} (${shown})`;
  setStatus("label-counts", `${counts.pending} pending · ${counts.approved} approved · ${counts.rejected} rejected · ${counts.outdated} outdated`);
  const scope = [];
  if (counts.pending > next.size) scope.push(`Older queue: showing the first ${shown} pending suggestions. Approve shown applies only these rows; later rows remain queued.`);
  if (counts.outdated) scope.push("Outdated suggestions are skipped because those transactions changed.");
  setStatus("label-scope", scope.join(" "));
  setStatus("label-status", [note, next.size ? "" : "No pending label suggestions."].filter(Boolean).join(" "));
  if (note) labelPointerReady = performance.now() + 500;
  setLabelSnapshot(snapshot);
}

async function loadLabels(note = "") {
  if (decidingLabel) { labelRefreshRequested = true; return; }
  labelRefreshRequested = false;
  const sequence = ++labelSequence;
  setLabelSnapshot(undefined);
  setStatus("label-status", note ? `${note} Refreshing label queue…` : "Loading label queue…");
  try {
    const { counts, items, snapshot } = await api(labelPath, { view: "list" });
    if (sequence !== labelSequence) return;
    const next = new Map(items.map(row => [row.token, labelEntries.get(row.token) ?? labelEntry(row)]));
    showLabelReview({ counts, snapshot }, next, note);
  } catch (error) {
    if (sequence === labelSequence) setStatus("label-status", `${note ? note + " " : ""}Could not load the label queue. ${error.message} Use Refresh label queue to retry.`, true);
  }
}

async function decideLabel(decision, focus) {
  if (!labelSnapshot || decidingLabel) return;
  const snapshot = labelSnapshot;
  decidingLabel = true;
  if (panel === "proposals" && (document.activeElement === document.body || $("label-lane").contains(document.activeElement))) {
    focus.focus({ preventScroll: true });
  }
  setLabelSnapshot(undefined);
  refreshLabels.setAttribute("aria-disabled", "true");
  setStatus("label-status", "Saving decision…");
  let note, review;
  try {
    const response = await api(labelPath, null, "POST", { ...decision, snapshot });
    const { status, approved } = response;
    review = response.review;
    note = approved ? `Approved ${approved.toLocaleString("en")} transaction label${approved === 1 ? "" : "s"}.` :
      status === "approved" ? "Transaction label approved." : "Suggestion rejected. Transaction unchanged.";
  } catch (error) {
    setStatus("label-status", `${error.message} Use Refresh label queue to check what was saved before making another decision.`, true);
    // Make recovery reachable without resetting the inner list's scroll position or stealing focus from another lane.
    if (panel === "proposals" && document.activeElement === focus) refreshLabels.focus();
  } finally {
    decidingLabel = false;
    refreshLabels.removeAttribute("aria-disabled");
  }
  if (review && !labelRefreshRequested) {
    const next = new Map(labelEntries);
    next.delete(decision.token);
    showLabelReview(review, next, note);
  } else if (note) await loadLabels(note);
}
refreshLabels.addEventListener("click", () => void loadLabels());
approveAllLabels.addEventListener("click", event => {
  if (!accidentalLabelClick(event)) void decideLabel({ action: "approve-all" }, refreshLabels);
});
$("skip-to-rule-proposals").addEventListener("click", () => $("rule-proposal-heading").focus());
$("label-lane").addEventListener("keydown", event => {
  if (event.repeat && (event.key === "Enter" || event.key === " ") && event.target.closest("button")) event.preventDefault();
});

function ruleProposalCards(proposal) {
  const summary = node("div", undefined, "panel");
  summary.append(node("h4", "Rule batch: total effect"),
    node("p", `Existing rows to classify as Automatic: ${proposal.affected} · New active rules to save: ${proposal.futureWrites}`),
    node("p", "Existing rows are matched across all dates. Only the proposed Apply matchers run, not any saved rules.", "muted"));
  if (proposal.rules.some(rule => rule.future !== "none")) {
    summary.append(node("p", "Future imports use active exact matches first, then the oldest matching active regex. Paused rules are ignored. New regex rules come after existing ones, in the order shown below; a higher-priority rule can win instead.", "muted"));
  }
  const cards = proposal.rules.map(rule => {
    const card = node("article", undefined, "panel proposal-card");
    const rowLabel = row => `Transaction #${row.id} · ${row.datetime} · ${amount({ ...row, currency: rule.currency })}`;
    const exampleEffect = rule.exampleAppliedBy === null ? "This example will not change." : `Rule ${rule.exampleAppliedBy} will classify this example as Automatic, just like any eligible match.`;
    const future = { none: "Do not save a future rule.", create: "Save and enable for future imports.", keep: "Already active with this classification; leave the saved rule unchanged." };
    card.append(node("h4", `Rule ${rule.number} · ${rule.account} · ${rule.currency} · ${rule.incoming ? "money in" : "money out"}`),
      node("p", rule.matchMode === "exact" ? "Exact match on normalized details" : "Regex on original details", "muted"),
      node("code", rule.matcher, "bank-details"), proposalFields("Classification to apply", rule.fields),
      node("h5", "Example transaction (anchor only)"), node("p", rowLabel(rule.example)),
      node("p", "Original details", "muted"), node("p", rule.example.details, "bank-details"), node("p", exampleEffect, "muted"),
      node("h5", "Effects"), node("p", rule.applyExisting
        ? `Existing rows: ${rule.affected} to classify as Automatic. Skips ${rule.approved} operator-approved and ${rule.classified} other already classified matches.`
        : "Existing rows: not requested; 0 changes from this rule."), node("p", `Future imports: ${future[rule.future]}`));
    if (rule.samples.length) {
      const sample = node("details");
      sample.append(node("summary", `View ${rule.samples.length} of ${rule.affected} matching rows to be changed`));
      const list = node("ul");
      for (const row of rule.samples) {
        const item = node("li");
        item.append(node("p", rowLabel(row)), node("p", `Before: ${outcome(row)}`), node("p", row.details, "bank-details"));
        list.append(item);
      }
      sample.append(list);
      card.append(sample);
    }
    return card;
  });
  return [summary, ...cards];
}

async function loadProposal(note = "", failed = false) {
  if (decidingProposal) return;
  const sequence = ++proposalSequence;
  proposalToken = undefined;
  proposalActions.hidden = true;
  proposalRows.replaceChildren();
  setStatus("proposal-status", note || "Checking for a rule proposal…", failed);
  try {
    const { proposal } = await api("proposals");
    if (sequence !== proposalSequence) return;
    if (proposal) {
      proposalRows.replaceChildren(...ruleProposalCards(proposal));
      proposalToken = proposal.token;
      proposalActions.hidden = false;
      const remaining = Math.max(1, Math.ceil(proposal.expiresInSeconds / 60));
      setStatus("proposal-status", `${note ? note + " " : ""}Review every rule before approving. Approximate time left: ${remaining} min.`, failed);
    } else setStatus("proposal-status", note || "No pending rule proposal. Rule proposals expire and are lost on restart or reset.", failed);
  } catch (error) {
    if (sequence === proposalSequence) setStatus("proposal-status", error.message, true);
  }
}

async function decideProposal(action) {
  if (!proposalToken || decidingProposal) return;
  decidingProposal = approveProposal.disabled = rejectProposal.disabled = refreshProposal.disabled = true;
  setStatus("proposal-status", action === "approve" ? "Applying approved rule batch…" : "Rejecting rule batch…");
  let note, failed = false;
  try {
    const { status } = await api("proposals", null, "POST", { token: proposalToken, action });
    note = status === "approved" ? "Rule batch approved. Changes applied as reviewed." : "Rule batch rejected. Nothing was changed.";
    if (status === "approved" && panel === "proposals") void loadLabels();
  } catch (error) { note = error.message; failed = true; }
  finally { decidingProposal = approveProposal.disabled = rejectProposal.disabled = refreshProposal.disabled = false; }
  await loadProposal(note, failed);
}
refreshProposal.addEventListener("click", () => void loadProposal());
approveProposal.addEventListener("click", () => void decideProposal("approve"));
rejectProposal.addEventListener("click", () => void decideProposal("reject"));

const resetDialog = $("reset-dialog");
$("reset-ledger").addEventListener("click", () => { setStatus("reset-status", ""); resetDialog.showModal(); });
$("cancel-reset").addEventListener("click", () => resetDialog.close());
$("reset-form").addEventListener("submit", async event => {
  event.preventDefault();
  const buttons = [$("confirm-reset"), $("cancel-reset")];
  for (const button of buttons) button.disabled = true;
  setStatus("reset-status", "Deleting…");
  try {
    const { deleted } = await api("reset", null, "POST", { confirm: true });
    resetDialog.close();
    resetImportPreview();
    ledgerOffset = ruleOffset = 0;
    setStatus("notice", `Deleted ${deleted} transaction${deleted === 1 ? "" : "s"} and all accounts and rules. Proposals cleared.`);
    setup = await api("setup");
    accountOptions();
    openPanel();
  } catch (error) {
    setStatus(resetDialog.open ? "reset-status" : "notice", error.message, true);
  } finally {
    for (const button of buttons) button.disabled = false;
  }
});

try {
  setup = await api("setup");
  charts = setupCharts(setup, reviewInLedger);
  options(importCurrency, Object.keys(setup.currencies), "Select currency");
  accountOptions();
  $("startup").hidden = true;
  openPanel();
} catch (error) { setStatus("startup", `Could not open Accounts. Reload the page to retry. ${error.message}`, true); }