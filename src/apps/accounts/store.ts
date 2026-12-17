import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { errorLimit, maxBatchCsvBytes, maxBatchFiles, original, parseCsv, type Original, type StatementRow } from "./csv.ts";
import { AccountsError, categoryPair, classification, currency, key, maxLedger, missingCategory, name, needsReviewSQL, unassigned,
  windowOf, type Currency, type Fields, type Provenance } from "./model.ts";
import { labelBulkDecision, labelRowDecision, maxProposalRows, prepareRuleProposal, proposedFields, proposalTargets,
  ruleProposalSampleSize, StaleLabelSnapshot, transactionTarget } from "./proposal.ts";
import { compileRulePattern, regexBudget } from "./rule-pattern.ts";

const exactRulesSchema = `CREATE TABLE IF NOT EXISTS rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id),
    descriptor_key TEXT NOT NULL, incoming INTEGER NOT NULL,
    example_id INTEGER NOT NULL REFERENCES transactions(id),
    kind TEXT NOT NULL, category TEXT, subcategory TEXT, merchant TEXT, paused INTEGER NOT NULL DEFAULT 0,
    UNIQUE (account_id, descriptor_key, incoming)
  ) STRICT;`;

const schema = `
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, currency TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id),
    datetime TEXT NOT NULL, day TEXT NOT NULL, statement_time TEXT, details TEXT NOT NULL, payment_type TEXT NOT NULL,
    descriptor_key TEXT NOT NULL, source_id TEXT, amount_in INTEGER NOT NULL, amount_out INTEGER NOT NULL,
    kind TEXT NOT NULL, category TEXT, subcategory TEXT, merchant TEXT,
    provenance TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    UNIQUE (account_id, source_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ledger_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation TEXT NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO ledger_identity VALUES (1, lower(hex(randomblob(16))));
  -- One queue record per ledger row (maxLedger). Cascade also covers reset by older releases.
  CREATE TABLE IF NOT EXISTS classification_proposals (
    position INTEGER PRIMARY KEY,
    transaction_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id) ON DELETE CASCADE,
    generation TEXT NOT NULL, revision INTEGER NOT NULL,
    token TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
    patch TEXT CHECK ((status = 'pending') = (patch IS NOT NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS classification_pending ON classification_proposals(position) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS transactions_day ON transactions(day DESC, statement_time DESC, id DESC);
  CREATE INDEX IF NOT EXISTS transactions_match ON transactions(account_id, descriptor_key, (amount_in > 0));
  CREATE INDEX IF NOT EXISTS transactions_overlap ON transactions(account_id, day, descriptor_key, amount_in, amount_out);
  CREATE TABLE IF NOT EXISTS batches (
    account_id INTEGER NOT NULL REFERENCES accounts(id), digest TEXT NOT NULL,
    PRIMARY KEY (account_id, digest)
  ) STRICT;
  ${exactRulesSchema}
  -- Older releases still see only exact rules and can reset the ledger.
  CREATE TABLE IF NOT EXISTS regex_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    pattern TEXT NOT NULL, incoming INTEGER NOT NULL,
    example_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, category TEXT, subcategory TEXT, merchant TEXT, paused INTEGER NOT NULL DEFAULT 0,
    UNIQUE (account_id, incoming, pattern)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS regex_rules_active ON regex_rules(account_id, incoming, id) WHERE paused = 0;
  CREATE INDEX IF NOT EXISTS transactions_scope_recent ON transactions(account_id, (amount_in > 0), day DESC, statement_time DESC, id DESC);
`;

const ledgerColumns = `t.id, t.account_id AS accountId, a.name AS account, a.currency,
  t.datetime, t.day, t.details, t.payment_type AS paymentType, t.source_id AS sourceId,
  t.amount_in AS amountIn, t.amount_out AS amountOut, t.kind, t.category, t.subcategory, t.merchant,
  t.provenance, t.revision, ${needsReviewSQL} AS needsReview`;
const accountsJoin = `FROM transactions t JOIN accounts a ON a.id = t.account_id`;
const recentFirst = `ORDER BY t.day DESC, t.statement_time DESC, t.id DESC`;
const matchScope = `t.account_id = ? AND (t.amount_in > 0) = ?`;
const unassignedBackfill = "kind = 'unassigned' AND provenance <> 'approved'";
export const ledgerPageSize = 40;
export const matchLimit = 25;
const rulePageSize = 30;
export const regexRuleLimit = 100;
const importSampleLimit = 12;

type Account = { id: number; name: string; currency: Currency };
export type LedgerRow = Original & Fields & { id: number; accountId: number; account: string; currency: Currency;
  provenance: Provenance; revision: number; needsReview: number };
export type ReportRow = Fields & Pick<LedgerRow, "day" | "amountIn" | "amountOut" | "needsReview">;
export type MatchMode = "exact" | "regex";
type MatchSpec = { matchMode: MatchMode; pattern: string | null };
type Rule = Fields & MatchSpec & { id: number; paused: number; exampleId: number };
type RuleRef = { matchMode: MatchMode; id: number };
const ruleTable = { exact: "rules", regex: "regex_rules" } as const;
const ruleKey = { exact: "descriptor_key", regex: "pattern" } as const;
const ruleColumns = (mode: MatchMode) => `id, kind, category, subcategory, merchant, paused, example_id AS exampleId,
  '${mode}' AS matchMode, ${mode === "exact" ? "NULL" : "pattern"} AS pattern`;
type ImportItem = { row: StatementRow; overlap: boolean; ledgerMatch: number | undefined; rule: Rule | undefined };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fieldsValues = ({ kind, category, subcategory, merchant }: Fields) => [kind, category, subcategory, merchant];
const fieldNames = ["kind", "category", "subcategory", "merchant"] as const;
type LabelRef = { position: number; transactionId: number; revision: number; token: string };
type LabelProposal = LabelRef & { generation: string } & ({ status: "pending"; patch: string } | { status: "approved" | "rejected"; patch: null });
const sameLabelRef = (a: LabelRef, b: LabelRef) => a.position === b.position && a.transactionId === b.transactionId && a.revision === b.revision && a.token === b.token;
const labelColumns = `position, transaction_id AS transactionId, generation, revision, token, status, patch`;
const labelJoin = "JOIN classification_proposals p ON p.transaction_id = t.id";
const labelCurrent = "p.generation = ? AND p.revision = t.revision";
const actionableLabel = `p.status = 'pending' AND ${labelCurrent}`;
const labelStale = () => new AccountsError("This label suggestion is outdated. No changes were made. Refresh the label queue.");
const setClassification = "SET kind = ?, category = ?, subcategory = ?, merchant = ?, revision = revision + 1";
const decisions = (items: ImportItem[], batch: boolean) => items.map(({ row, overlap, ledgerMatch, rule }) =>
  batch ? [row.line, overlap, rule, ledgerMatch] : [row.line, overlap, rule]);
function summarizeImport({ row: { statementTime: _time, ...row }, overlap, rule }: ImportItem) {
  return { ...row, overlap, classification: rule ? { kind: rule.kind, category: rule.category, subcategory: rule.subcategory, merchant: rule.merchant } : null };
}

function batchFiles(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length || raw.length > maxBatchFiles || !raw.every(file => typeof file === "string")) {
    throw new AccountsError(`Supply 1 to ${maxBatchFiles} files as CSV text.`);
  }
  if (raw.reduce((bytes, file) => bytes + Buffer.byteLength(file), 0) > maxBatchCsvBytes) {
    throw new AccountsError(`Use at most ${maxBatchCsvBytes / 1024 / 1024} MiB of CSV text per batch, including CSV text extracted from PDFs.`);
  }
  return raw as string[];
}

function offsetOf(raw: unknown) {
  if (raw == null || raw === "") return 0;
  const offset = typeof raw === "string" && /^\d{1,5}$/u.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(offset) || offset > maxLedger) throw new AccountsError("Invalid page offset.");
  return offset;
}

/** Parameterize all values. Only a fixed list of columns can be used as filters. */
function scoped(value: Record<string, unknown>, requireCurrency = true) {
  const terms: string[] = [];
  const args: SQLInputValue[] = [];
  const term = (sql: string, value: SQLInputValue) => { terms.push(sql); args.push(value); };
  if (requireCurrency || value.currency != null && value.currency !== "") term("a.currency = ?", currency(value.currency));
  const { from, to } = windowOf(value);
  if (from) term("t.day >= ?", from);
  if (to) term("t.day <= ?", to);
  if (value.account != null && value.account !== "") term("a.name_key = ?", key(name(value.account, "Account")));
  const { category, subcategory } = categoryPair(value);
  if (category) term("t.category = ?", category);
  if (subcategory) term("t.subcategory = ?", subcategory);
  return { args, where: terms.length ? "WHERE " + terms.join(" AND ") : "WHERE 1" };
}

export function openAccountsStore(dir: string) {
  const path = resolve(dir, "accounts.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    atomic(() => {
      db.exec(schema);
      const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'rules'").get()!;
      if (!/\bAUTOINCREMENT\b/iu.test(String(sql))) {
        // Preserve rule IDs, but never reuse them after a conversion or reset:
        // older Rules tabs can still address those IDs when pausing a rule.
        const columns = "id, account_id, descriptor_key, incoming, example_id, kind, category, subcategory, merchant, paused";
        db.exec(`ALTER TABLE rules RENAME TO legacy_rules; ${exactRulesSchema}
          INSERT INTO rules (${columns}) SELECT ${columns} FROM legacy_rules;
          DROP TABLE legacy_rules;`);
      }
    });
  } catch (error) { db.close(); throw error; }

  function atomic<T>(run: () => T, begin = "BEGIN IMMEDIATE"): T {
    db.exec(begin);
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  function accounts() {
    return db.prepare("SELECT id, name, currency FROM accounts ORDER BY name_key").all() as Account[];
  }

  function getRow(id: number) {
    const row = db.prepare(`SELECT ${ledgerColumns} ${accountsJoin} WHERE t.id = ?`).get(id) as LedgerRow | undefined;
    if (!row) throw new AccountsError("This transaction was not found. Reload the ledger.");
    return row;
  }

  const findExact = db.prepare(`SELECT ${ruleColumns("exact")} FROM rules WHERE account_id = ? AND incoming = ? AND descriptor_key = ?`);
  const findRegex = db.prepare(`SELECT ${ruleColumns("regex")} FROM regex_rules WHERE account_id = ? AND incoming = ? AND pattern = ?`);
  const activeRegex = db.prepare(`SELECT ${ruleColumns("regex")} FROM regex_rules WHERE account_id = ? AND incoming = ? AND paused = 0 ORDER BY id`);

  function importMatcher(account: Account | undefined) {
    const spend = regexBudget();
    const byDirection = new Map<number, { rule: Rule; test: ReturnType<typeof compileRulePattern> }[]>();
    return (row: StatementRow, descriptor: string) => {
      if (!account) return;
      const incoming = Number(row.amountIn > 0);
      const exact = findExact.get(account.id, incoming, descriptor) as Rule | undefined;
      if (exact?.paused === 0) return exact;
      let patterns = byDirection.get(incoming);
      if (!patterns) {
        const rules = activeRegex.all(account.id, incoming) as Rule[];
        patterns = rules.map(rule => ({ rule, test: compileRulePattern(rule.pattern) }));
        byDirection.set(incoming, patterns);
      }
      return patterns.find(({ test }) => test(row.details, spend))?.rule;
    };
  }

  function checkImportAccount(accountName: unknown, currencyCode: unknown) {
    const selectedCurrency = currency(currencyCode);
    const label = name(accountName, "Account");
    const accountKey = key(label);
    const account = db.prepare("SELECT id, name, currency FROM accounts WHERE name_key = ?").get(accountKey) as Account | undefined;
    if (account && account.currency !== selectedCurrency) {
      throw new AccountsError(`That account already uses ${account.currency}. Select that currency or use a distinct name for the other account.`);
    }
    return { selectedCurrency, label, accountKey, account };
  }

  const digestLookup = db.prepare("SELECT 1 FROM batches WHERE account_id = ? AND digest = ?");
  const sourceLookup = db.prepare(`SELECT datetime, details, payment_type AS paymentType, source_id AS sourceId,
    amount_in AS amountIn, amount_out AS amountOut FROM transactions WHERE account_id = ? AND source_id = ?`);
  const possibleOverlap = db.prepare(`SELECT id FROM transactions WHERE account_id = ? AND day = ? AND descriptor_key = ?
    AND amount_in = ? AND amount_out = ? AND (? IS NULL OR source_id IS NULL) ORDER BY id DESC LIMIT 1`);
  const overlapKey = ({ day, amountIn, amountOut }: StatementRow, descriptor: string) => JSON.stringify([day, descriptor, amountIn, amountOut]);

  function importPlan(input: Record<string, unknown>, batch: boolean) {
    const { selectedCurrency, label, accountKey, account } = checkImportAccount(input.account, input.currency);
    const files: unknown[] = batch ? batchFiles(input.files) : [input.csv];
    const matchRule = importMatcher(account);
    let size = Number(db.prepare("SELECT count(*) AS count FROM transactions").get()!.count);
    // Simulate only earlier valid files; no SQLite writes and no same-file overlap checks.
    const digests = new Set<string>();
    const ids = new Map<string, Original>();
    const candidates = new Map<string, boolean>(); // overlap key -> any earlier row without a stable ID
    const ledgerMatches = new Map<string, number | undefined>();
    function matchInLedger(row: StatementRow, descriptor: string, candidate: string) {
      if (!account) return;
      // Bind the newest ledger match even when the row was also flagged against an earlier file.
      const lookup = (row.sourceId === null ? "any" : "no-id") + candidate;
      if (!ledgerMatches.has(lookup)) ledgerMatches.set(lookup,
        possibleOverlap.get(account.id, row.day, descriptor, row.amountIn, row.amountOut, row.sourceId)?.id as number | undefined);
      return ledgerMatches.get(lookup);
    }
    function parse(csv: unknown) {
      try { return parseCsv(csv, selectedCurrency); }
      catch (error) {
        if (!batch || !(error instanceof AccountsError)) throw error;
        return { rows: [], rowCount: 0, invalid: 0, errors: [error.message] };
      }
    }
    const plans = files.map(csv => {
      const { rows, errors, invalid, rowCount } = parse(csv);
      const digest = hash(rows.map(original));
      const repeated = !errors.length && (digests.has(digest) || !!account && !!digestLookup.get(account.id, digest));
      const seen = new Map<string, Original>();
      const items: ImportItem[] = [];
      const skippedIds: number[] = [];
      let conflicts = 0;
      for (const row of repeated ? [] : rows) {
        const { sourceId } = row;
        const descriptor = key(row.details);
        if (sourceId) {
          const existing = seen.get(sourceId) ?? ids.get(sourceId) ?? (account && sourceLookup.get(account.id, sourceId) as Original | undefined);
          if (existing) {
            if (hash(original(row)) === hash(original(existing))) skippedIds.push(row.line);
            else {
              conflicts++;
              if (errors.length < errorLimit) errors.push(`Line ${row.line}: Transaction ID has different original fields in this account or selection. Check the export and correct it before importing.`);
            }
            continue;
          }
          seen.set(sourceId, row);
        }
        const candidate = overlapKey(row, descriptor);
        const prior = candidates.get(candidate);
        const ledgerMatch = matchInLedger(row, descriptor, candidate);
        const overlap = ledgerMatch !== undefined || (sourceId === null ? prior !== undefined : prior === true);
        items.push({ row, overlap, ledgerMatch, rule: matchRule(row, descriptor) });
      }
      if (items.length && size + items.length > maxLedger) {
        const message = `The ledger can hold at most ${maxLedger} transactions.`;
        if (!batch) throw new AccountsError(message);
        errors.push(message);
      }
      // All-ID files are already idempotent without a stored digest.
      const remember = items.some(({ row }) => row.sourceId === null);
      if (batch && !errors.length) {
        size += items.length;
        if (remember) digests.add(digest);
        for (const [id, row] of seen) ids.set(id, row);
        for (const { row } of items) {
          const candidate = overlapKey(row, key(row.details));
          candidates.set(candidate, row.sourceId === null || candidates.get(candidate) === true);
        }
      }
      const skips = repeated ? rows.length : skippedIds.length;
      const flagged = items.filter(item => item.overlap);
      const preview = { rowCount, repeated, errors, invalid, conflicts, skips, additions: items.length, overlaps: flagged.length,
        automatic: items.filter(item => item.rule).length, sample: items.slice(0, importSampleLimit).map(summarizeImport),
        flagged: flagged.slice(0, importSampleLimit).map(summarizeImport) };
      return { preview, items, digest, remember, skippedIds };
    });
    const previews = plans.map(plan => plan.preview);
    const token = previews.some(file => file.errors.length) ? null : batch
      ? hash(["batch", accountKey, selectedCurrency, plans.map(plan => [plan.digest, plan.preview.repeated, plan.skippedIds, decisions(plan.items, true)])])
      : hash([accountKey, selectedCurrency, plans[0].digest, previews[0].skips, decisions(plans[0].items, false)]);
    return { account, accountKey, label: account?.name ?? label, currency: selectedCurrency, plans, previews, token };
  }

  function previewImport(input: Record<string, unknown>) {
    const { label: account, currency, previews: [preview], token } = importPlan(input, false);
    return { account, currency, ...preview, token };
  }

  function previewBatchImport(input: Record<string, unknown>) {
    const { label: account, currency, previews: files, token } = importPlan(input, true);
    return { account, currency, files, token };
  }

  const commitImport = (input: Record<string, unknown>) => saveImport(input, false);
  const commitBatchImport = (input: Record<string, unknown>) => saveImport(input, true);

  function saveImport(input: Record<string, unknown>, batch: boolean) {
    return atomic(() => {
      const { account, plans, previews, accountKey, label, currency, token } = importPlan(input, batch);
      if (!token) throw new AccountsError(batch ? "Fix or remove invalid or conflicting files and preview the batch again." : "Fix the invalid or conflicting rows before importing.");
      const added = previews.reduce((sum, file) => sum + file.additions, 0);
      const skipped = previews.reduce((sum, file) => sum + file.skips, 0);
      // A lost response can be retried after stable IDs or file digests cover every row.
      if (!added) return { added, skipped, repeated: true };
      if (input.token !== token) throw new AccountsError(`The import preview is no longer current. Preview the ${batch ? "batch" : "file"} again.`);
      if (previews.some(file => file.overlaps) && input.acceptOverlap !== true) {
        throw new AccountsError("Review the possible overlaps and explicitly confirm that you want to import all of them.");
      }
      const accountId = account?.id ?? db.prepare("INSERT INTO accounts(name, name_key, currency) VALUES (?, ?, ?)")
        .run(label, accountKey, currency).lastInsertRowid;
      const insert = db.prepare(`INSERT INTO transactions (account_id, datetime, day, statement_time, details, payment_type, source_id,
        amount_in, amount_out, descriptor_key, kind, category, subcategory, merchant, provenance)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const remember = db.prepare("INSERT INTO batches VALUES (?, ?)");
      for (const plan of plans) {
        for (const { row, rule } of plan.items) {
          insert.run(accountId, row.datetime, row.day, row.statementTime, row.details, row.paymentType, row.sourceId, row.amountIn, row.amountOut,
            key(row.details), ...fieldsValues(rule ?? unassigned), rule ? "automatic" : "review");
        }
        if (plan.remember) remember.run(accountId, plan.digest);
      }
      return { added, skipped, repeated: false };
    });
  }

  function ledger(input: Record<string, unknown>) {
    const { where, args } = scoped(input, false);
    const restriction = input.queue === "review" ? ` AND ${needsReviewSQL}` : "";
    const offset = offsetOf(input.offset);
    const rows = db.prepare(`SELECT ${ledgerColumns} ${accountsJoin} ${where}${restriction} ${recentFirst} LIMIT ? OFFSET ?`)
      .all(...args, ledgerPageSize + 1, offset) as LedgerRow[];
    const count = Number(db.prepare(`SELECT count(*) AS count ${accountsJoin} ${where} AND ${needsReviewSQL}`).get(...args)!.count);
    return { rows: rows.slice(0, ledgerPageSize), offset, next: rows.length > ledgerPageSize ? offset + ledgerPageSize : null, reviewCount: count };
  }

  function reportRows(input: Record<string, unknown>) {
    const { where, args } = scoped(input);
    return db.prepare(`SELECT t.day, t.kind, t.category, t.subcategory, t.merchant,
      t.amount_in AS amountIn, t.amount_out AS amountOut, ${needsReviewSQL} AS needsReview
      ${accountsJoin} ${where}`).all(...args) as ReportRow[];
  }

  const generation = () => db.prepare("SELECT generation FROM ledger_identity WHERE singleton = 1").get()!.generation as string;
  type LabelTarget = Fields & Pick<LedgerRow, "amountIn" | "revision" | "provenance">;
  const labelTarget = db.prepare(`SELECT kind, category, subcategory, merchant, amount_in AS amountIn, revision, provenance
    FROM transactions WHERE id = ?`);

  const existingLabel = db.prepare(`SELECT ${labelColumns} FROM classification_proposals WHERE transaction_id = ?`);

  function queueClassification(input: unknown) {
    const { targets, includeClassified, refreshStale, updatePending } = proposalTargets(input);
    return atomic(() => {
      const current = generation();
      function currentRow({ generation: targetGeneration, rowId, revision }: (typeof targets)[number]) {
        const row = targetGeneration === current ? labelTarget.get(rowId) as LabelTarget | undefined : undefined;
        if (!row) throw new AccountsError("A transaction ID is not in the current ledger. Query Accounts again for current IDs.");
        if (revision !== undefined && revision !== row.revision) {
          throw new AccountsError("A transaction changed since it was queried. Query Accounts again for current revisions.");
        }
        return row;
      }
      if (updatePending) {
        const amend = db.prepare("UPDATE classification_proposals SET patch = ?, token = ? WHERE position = ?");
        let updated = 0;
        for (const target of targets) {
          const row = currentRow(target);
          const prior = existingLabel.get(target.rowId) as LabelProposal | undefined;
          // This authorizes revising an existing suggestion only, even on classified rows.
          if (prior?.status !== "pending" || prior.generation !== current || prior.revision !== row.revision) continue;
          const patch = JSON.parse(prior.patch) as Partial<Fields>;
          const before = proposedFields(row, patch, row.amountIn);
          let after;
          try { after = proposedFields(row, { ...patch, ...target.patch }, row.amountIn); }
          catch (error) {
            if (!(error instanceof AccountsError)) throw error;
            throw new AccountsError("Invalid or incompatible corrected labels. Nothing was updated. Review pending labels in Accounts → Proposals and supply valid corrections.");
          }
          const diff = fieldNames.filter(field => before[field] !== after[field]);
          if (!diff.length) continue;
          // Preserve the position and omitted fields. Rotate the review capability in the same
          // write as the patch; a token always identifies one version of the proposed labels.
          const amended = { ...patch, ...Object.fromEntries(diff.map(field => [field, after[field]])) };
          amend.run(JSON.stringify(amended), randomUUID(), prior.position);
          updated++;
        }
        return { updated, skipped: targets.length - updated };
      }
      const retire = db.prepare("DELETE FROM classification_proposals WHERE position = ?");
      const insert = db.prepare(`INSERT INTO classification_proposals (transaction_id, generation, revision, token, status, patch)
        VALUES (?, ?, ?, ?, 'pending', ?)`);
      const pending = Number(db.prepare(`SELECT count(*) AS count FROM transactions t ${labelJoin} WHERE ${actionableLabel}`).get(current)!.count);
      let queued = 0;
      for (const target of targets) {
        const { rowId, patch } = target;
        const row = currentRow(target);
        const after = proposedFields(row, patch, row.amountIn);
        const diff = fieldNames.filter(field => after[field] !== row[field]);
        if (!diff.length) continue;
        const prior = existingLabel.get(rowId) as LabelProposal | undefined;
        if (prior && (prior.status !== "pending" || !refreshStale ||
          (prior.generation === current && prior.revision === row.revision))) continue;
        if (!includeClassified && (row.kind !== "unassigned" || row.provenance === "approved")) {
          throw new AccountsError("To propose corrections to classified or Operator-approved rows, get Steve's explicit request first.");
        }
        if (pending + queued >= maxProposalRows) {
          throw new AccountsError(`The label queue has room for at most ${maxProposalRows} actionable suggestions. Nothing was queued by this call. Review pending labels in Accounts → Proposals, or send a smaller call if there is room.`);
        }
        // A fresh stale replacement is a new queue item, never a retargeted decision token.
        if (prior) retire.run(prior.position);
        insert.run(rowId, current, row.revision, randomUUID(), JSON.stringify(Object.fromEntries(diff.map(field => [field, after[field]]))));
        queued++;
      }
      return { queued, skipped: targets.length - queued };
    });
  }

  function labelCounts(current: string) {
    const { pending, approved, rejected, outdated } = db.prepare(`SELECT count(*) FILTER (WHERE ${actionableLabel}) AS pending,
      count(*) FILTER (WHERE p.status = 'approved') AS approved, count(*) FILTER (WHERE p.status = 'rejected') AS rejected,
      count(*) FILTER (WHERE p.status = 'pending' AND NOT (${labelCurrent})) AS outdated
      FROM transactions t ${labelJoin}`).get(current, current) as Record<"pending" | "approved" | "rejected" | "outdated", number>;
    return { pending, approved, rejected, outdated };
  }

  function labelRows(current: string, limit: number) {
    type ReviewRow = Pick<LedgerRow, "id" | "datetime" | "details" | "account" | "currency" | "amountIn" | "amountOut" | "provenance"> &
      Fields & { token: string; patch: string };
    const rows = db.prepare(`SELECT p.token, p.patch, t.id, t.datetime, t.details, a.name AS account, a.currency,
      t.amount_in AS amountIn, t.amount_out AS amountOut, t.provenance, t.kind, t.category, t.subcategory, t.merchant
      ${accountsJoin} ${labelJoin} WHERE ${actionableLabel} ORDER BY p.position LIMIT ?`).all(current, limit) as ReviewRow[];
    return rows.map(({ token, patch, kind, category, subcategory, merchant, provenance, ...original }) => {
      const before = { kind, category, subcategory, merchant, provenance };
      const after = { ...proposedFields(before, JSON.parse(patch), original.amountIn), provenance: "approved" as const };
      return { token, ...original, before, after };
    });
  }

  function labelPlan(current: string) {
    // Tokens bind immutable stored patches; revisions bind the transactions. Include the whole ordered
    // actionable set, even for a legacy queue, but only buffer/allow writes to the displayed prefix.
    const fingerprint = createHash("sha256").update(JSON.stringify(["accounts-label-list-v1", current, maxProposalRows]) + "\n");
    const refs: LabelRef[] = [];
    let pending = 0;
    for (const ref of db.prepare(`SELECT p.position, p.transaction_id AS transactionId, p.revision, p.token
      FROM transactions t ${labelJoin} WHERE ${actionableLabel} ORDER BY p.position`).iterate(current) as Iterable<LabelRef>) {
      fingerprint.update(JSON.stringify([ref.position, ref.transactionId, ref.revision, ref.token]) + "\n");
      if (pending++ < maxProposalRows) refs.push(ref);
    }
    return { refs, pending, snapshot: pending ? fingerprint.digest("hex") : null };
  }

  // Keep single-item GET for older tabs. The current private UI requests the full bounded review list.
  function reviewClassification() {
    return atomic(() => {
      const current = generation();
      return { counts: labelCounts(current), item: labelRows(current, 1)[0] ?? null };
    }, "BEGIN");
  }

  function reviewClassificationList() {
    return atomic(() => {
      const current = generation();
      return { counts: labelCounts(current), items: labelRows(current, maxProposalRows), snapshot: labelPlan(current).snapshot };
    }, "BEGIN");
  }

  const findLabel = db.prepare(`SELECT ${labelColumns} FROM classification_proposals WHERE token = ?`);
  const approveLabel = db.prepare(`UPDATE transactions ${setClassification}, provenance = 'approved' WHERE id = ? AND revision = ?`);
  const finishLabel = db.prepare(`UPDATE classification_proposals SET status = ?, patch = NULL
    WHERE token = ? AND status = 'pending' AND generation = ? AND revision = ?`);

  function applyLabelDecision(item: Extract<LabelProposal, { status: "pending" }>, status: "approved" | "rejected") {
    const row = labelTarget.get(item.transactionId) as LabelTarget | undefined;
    if (!row || row.revision !== item.revision) throw labelStale();
    if (status === "approved") {
      const after = proposedFields(row, JSON.parse(item.patch), row.amountIn);
      if (approveLabel.run(...fieldsValues(after), item.transactionId, item.revision).changes !== 1) throw labelStale();
    }
    if (finishLabel.run(status, item.token, item.generation, item.revision).changes !== 1) throw labelStale();
  }

  function saveLabelDecision<T>(run: () => T): T {
    try { return atomic(run); }
    catch (error) {
      if (error instanceof AccountsError) throw error;
      // Let the API log a server error without passing through SQLite diagnostics or ledger data.
      throw new Error("Could not save this decision. Refresh the label queue before trying again.");
    }
  }

  function decideClassification(input: Record<string, unknown>) {
    const { token, action, snapshot } = labelRowDecision(input);
    const status = action === "approve" ? "approved" : "rejected";
    return saveLabelDecision(() => {
      const current = generation();
      const item = findLabel.get(token) as LabelProposal | undefined;
      if (!item || item.generation !== current) throw new AccountsError("That label suggestion is no longer available as reviewed. No changes were made. Refresh the label queue.");
      if (item.status === status) return { status }; // A lost response can be retried, without another write.
      if (item.status !== "pending") throw new AccountsError("That label suggestion has already been decided. Refresh the label queue.");
      const before = snapshot && labelPlan(current);
      applyLabelDecision(item, status);
      // The client can remove just this row when it already has the exact remaining list. A changed review
      // or a legacy window that can refill needs a full refresh, but doesn't invalidate a current single-row decision.
      if (before && before.snapshot === snapshot && before.pending === before.refs.length) {
        const remaining = before.refs.filter(ref => ref.token !== token);
        const after = labelPlan(current);
        if (after.pending === remaining.length && after.refs.every((ref, index) => sameLabelRef(ref, remaining[index]))) {
          return { status, review: { counts: labelCounts(current), snapshot: after.snapshot } };
        }
      }
      return { status };
    });
  }

  function approveClassificationList(input: Record<string, unknown>) {
    const reviewed = labelBulkDecision(input);
    return saveLabelDecision(() => {
      const current = generation();
      const { refs, snapshot } = labelPlan(current);
      if (reviewed !== snapshot) throw new StaleLabelSnapshot();
      for (const ref of refs) {
        const item = findLabel.get(ref.token) as LabelProposal | undefined;
        if (!item || item.status !== "pending" || item.generation !== current || !sameLabelRef(item, ref)) throw new StaleLabelSnapshot();
        applyLabelDecision(item, "approved");
      }
      return { status: "approved" as const, approved: refs.length };
    });
  }

  function insertRule(matchMode: MatchMode, scope: readonly [number, number], matcher: string, exampleId: number, fields: Fields, paused: number) {
    db.prepare(`INSERT INTO ${ruleTable[matchMode]} (account_id, incoming, ${ruleKey[matchMode]}, example_id, kind, category, subcategory, merchant, paused)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...scope, matcher, exampleId, ...fieldsValues(fields), paused);
  }

  function rulePlan(input: ReturnType<typeof prepareRuleProposal>) {
    const currentGeneration = generation();
    const spend = regexBudget();
    const fingerprint = createHash("sha256");
    const record = (value: unknown) => fingerprint.update(JSON.stringify(value) + "\n");
    record(currentGeneration);
    type Example = Pick<LedgerRow, "id" | "datetime" | "details" | "amountIn" | "amountOut" | "provenance"> & Fields;
    const exampleOf = ({ id, datetime, details, amountIn, amountOut, kind, category, subcategory, merchant, provenance }: Example): Example =>
      ({ id, datetime, details, amountIn, amountOut, kind, category, subcategory, merchant, provenance });
    const futureMatchers = new Set<string>();
    const plans = input.rules.map((rule, index) => {
      const number = index + 1;
      try {
        const target = transactionTarget(rule.exampleId);
        if (target.generation !== currentGeneration) throw new AccountsError("The example ID is not in the current ledger. Query Accounts again for current IDs.");
        const row = getRow(target.rowId);
        const fields = classification(rule.classification, row.amountIn);
        if (missingCategory(fields)) throw new AccountsError("Choose both a category and a subcategory for income, expenses or refunds.");
        const { matchMode, pattern, applyExisting, saveForFuture } = rule;
        const test = matchMode === "regex" ? compileRulePattern(pattern) : undefined;
        if (test && !test(row.details, spend)) throw new AccountsError("The regex must match the example's original details.");
        const matcher = pattern ?? key(row.details);
        const scope = [row.accountId, Number(row.amountIn > 0)] as const;
        let future: "none" | "create" | "keep" = "none";
        if (saveForFuture) {
          const key = JSON.stringify([scope, matchMode, matcher]);
          if (futureMatchers.has(key)) throw new AccountsError("Another proposed save uses the same matcher. Keep only one future save per matcher in this account and direction.");
          futureMatchers.add(key);
          const existing = (test ? findRegex : findExact).get(...scope, matcher) as Rule | undefined;
          const values = fieldsValues(fields);
          if (existing && (existing.paused || fieldsValues(existing).some((value, i) => value !== values[i]))) {
            throw new AccountsError("An existing rule with this matcher is paused or has different classification. Edit or resume it in Rules, or propose Apply only.");
          }
          future = existing ? "keep" : "create";
          record(existing ?? null);
        }
        record(row); // Anchor, classification revision, and original details, even if excluded or save-only.
        return { number, scope, row, fields, test, matcher, matchMode, applyExisting, future,
          rows: [] as { id: number; revision: number }[], samples: [] as Example[], approved: 0, classified: 0 };
      } catch (error) {
        if (!(error instanceof AccountsError)) throw error;
        throw new AccountsError(`Rule ${number}: ${error.message}`);
      }
    });

    const groups = Map.groupBy(plans, plan => plan.scope.join(":"));
    const owners = new Map<number, number>();
    for (const group of groups.values()) {
      const scope = group[0].scope;
      const futureRegex = group.filter(plan => plan.matchMode === "regex" && plan.future !== "none");
      if (futureRegex.length) {
        const active = activeRegex.all(...scope) as Rule[];
        if (active.length + futureRegex.filter(plan => plan.future === "create").length > regexRuleLimit) {
          throw new AccountsError(`Rules ${futureRegex.map(plan => plan.number).join(", ")} would exceed ${regexRuleLimit} active regex rules in one account and direction. Pause a rule in Rules or save fewer regex rules.`);
        }
        // Bind future import precedence within this scope. Even an exact matcher
        // with different text may take priority over a future regex match.
        record(active);
        for (const exact of db.prepare(`SELECT ${ruleColumns("exact")}, descriptor_key FROM rules
          WHERE account_id = ? AND incoming = ? AND paused = 0 ORDER BY descriptor_key`).iterate(...scope)) record(exact);
      }

      const historical = group.filter(plan => plan.applyExisting);
      if (!historical.length) continue;
      const regex = historical.filter(plan => plan.test);
      const exact = Map.groupBy(historical.filter(plan => !plan.test), plan => plan.matcher);
      type Candidate = Example & { revision: number; descriptor: string; bulkEligible: number };
      function scan(descriptor?: string) {
        // Without the index hint SQLite can pick the recent-order index and
        // rescan the entire account/direction for each exact descriptor.
        const exactOnly = descriptor !== undefined;
        const candidates = db.prepare(`SELECT t.id, t.datetime, t.details, descriptor_key AS descriptor,
          t.amount_in AS amountIn, t.amount_out AS amountOut, t.kind, t.category, t.subcategory, t.merchant,
          t.provenance, t.revision, (${unassignedBackfill}) AS bulkEligible
          FROM transactions t${exactOnly ? " INDEXED BY transactions_match" : ""}
          WHERE ${matchScope}${exactOnly ? " AND descriptor_key = ?" : ""} ${recentFirst}`)
          .iterate(...scope, ...(exactOnly ? [descriptor] : [])) as Iterable<Candidate>;
        for (const candidate of candidates) {
          const matches = [...(exact.get(candidate.descriptor) ?? []), ...regex.filter(plan => plan.test!(candidate.details, spend))];
          if (!matches.length) continue;
          record([matches.map(plan => plan.number), candidate]); // Includes excluded and off-sample matches.
          for (const plan of matches) {
            if (candidate.provenance === "approved") { plan.approved++; continue; }
            if (!candidate.bulkEligible) { plan.classified++; continue; }
            const other = owners.get(candidate.id);
            if (other !== undefined) {
              throw new AccountsError(`Rules ${other} and ${plan.number} would update the same transaction. Narrow a matcher or turn off Apply for one of these rules.`);
            }
            owners.set(candidate.id, plan.number);
            plan.rows.push({ id: candidate.id, revision: candidate.revision });
            if (plan.samples.length < ruleProposalSampleSize) plan.samples.push(exampleOf(candidate));
          }
        }
      }
      // One scope scan for all its regexes (and exact drafts), or disjoint indexed
      // descriptor lookups if no regex needs past rows. Future-only skips this.
      if (regex.length) scan();
      else for (const descriptor of exact.keys()) scan(descriptor);
    }
    const review = { affected: owners.size, futureWrites: plans.filter(plan => plan.future === "create").length,
      rules: plans.map(({ number, row, fields, matcher, matchMode, applyExisting, future, rows, samples, approved, classified }) => ({
        number, account: row.account, currency: row.currency, incoming: row.amountIn > 0,
        example: exampleOf(row), exampleAppliedBy: owners.get(row.id) ?? null, fields, matcher, matchMode, applyExisting, future,
        affected: rows.length, samples, approved, classified,
      })) };
    record(review);
    return { review, plans, fingerprint: fingerprint.digest("hex") };
  }

  function draftRules(raw: unknown) {
    const input = structuredClone(prepareRuleProposal(raw));
    const { review, fingerprint } = rulePlan(input);
    return { input, review, fingerprint };
  }

  function applyRules(draft: ReturnType<typeof draftRules>) {
    atomic(() => {
      const stale = (reason: string) => new AccountsError(`This rule proposal is stale. No changes were made. ${reason} Stage a new proposal.`);
      let plan;
      try { plan = rulePlan(draft.input); }
      catch (error) { throw error instanceof AccountsError ? stale(error.message) : error; }
      if (plan.fingerprint !== draft.fingerprint) throw stale("The example, existing matches or future rules changed.");
      const update = db.prepare(`UPDATE transactions ${setClassification}, provenance = 'automatic' WHERE id = ? AND revision = ? AND ${unassignedBackfill}`);
      for (const { fields, matchMode, scope, matcher, row, future, rows } of plan.plans) {
        if (future === "create") insertRule(matchMode, scope, matcher, row.id, fields, 0);
        const values = fieldsValues(fields);
        for (const { id, revision } of rows) {
          if (update.run(...values, id, revision).changes !== 1) throw stale("An existing match changed.");
        }
      }
    });
  }

  function checkRegexCapacity(accountId: SQLInputValue, incoming: SQLInputValue) {
    const { count } = db.prepare("SELECT count(*) AS count FROM regex_rules WHERE account_id = ? AND incoming = ? AND paused = 0")
      .get(accountId, incoming)!;
    if (Number(count) >= regexRuleLimit) {
      throw new AccountsError(`This account and direction already have ${regexRuleLimit} active regex rules. Pause an active regex rule in Rules, then try again.`);
    }
  }

  function getRule({ matchMode, id }: RuleRef) {
    const rule = db.prepare(`SELECT ${ruleColumns(matchMode)} FROM ${ruleTable[matchMode]} WHERE id = ?`).get(id) as Rule | undefined;
    if (!rule) throw new AccountsError("This rule was not found. Reload the rules list.");
    return rule;
  }

  function editor(row: LedgerRow, input: Record<string, unknown>, target?: Rule) {
    const matchMode = input.matchMode === undefined ? target?.matchMode ?? "exact" : input.matchMode;
    if (matchMode !== "exact" && matchMode !== "regex") throw new AccountsError("Select Exact details or Regex on original details.");
    const rawPattern = input.pattern === undefined ? target?.pattern : input.pattern;
    const test = matchMode === "regex" ? compileRulePattern(rawPattern) : undefined;
    const pattern = test ? rawPattern as string : null;
    const spec = { matchMode, pattern } as const;
    const spend = regexBudget();
    if (test && !test(row.details, spend)) {
      throw new AccountsError("This regex does not match the original details shown above. Adjust the pattern or choose Exact details.");
    }

    const scope = [row.accountId, Number(row.amountIn > 0)] as const;
    const descriptor = key(row.details);
    const rule = (test ? findRegex.get(...scope, pattern) : findExact.get(...scope, descriptor)) as Rule | undefined;
    const clause = `${matchScope} AND t.id <> ?${test ? "" : " AND descriptor_key = ?"}`;
    const args = test ? [...scope, row.id] : [...scope, row.id, descriptor];
    const candidates = db.prepare(`SELECT ${ledgerColumns}, (${unassignedBackfill}) AS bulkEligible
      ${accountsJoin} WHERE ${clause} ${recentFirst}`).iterate(...args) as Iterable<LedgerRow & { bulkEligible: number }>;
    const matches: LedgerRow[] = [];
    const unassignedIds: number[] = [];
    const snapshot = createHash("sha256");
    let eligible = 0, protectedCount = 0, automatic = 0;
    for (const { bulkEligible, ...candidate } of candidates) {
      if (test && !test(candidate.details, spend)) continue;
      // Include original values even beyond the sample: reset/re-import can reuse an ID and revision.
      snapshot.update(JSON.stringify(candidate));
      if (candidate.provenance === "approved") { protectedCount++; continue; }
      if (bulkEligible) unassignedIds.push(candidate.id);
      eligible++;
      if (candidate.provenance === "automatic") automatic++;
      if (matches.length < matchLimit) matches.push(candidate);
    }
    const preview = { row, rule, target, ...spec, matches, eligible, protected: protectedCount, automatic,
      unassignedMatches: unassignedIds.length, token: hash([row, target, rule, spec, snapshot.digest("hex")]) };
    return { preview, scope, descriptor, clause, args, unassignedIds };
  }

  function editPreview(id: number, input: Record<string, unknown> = {}) {
    return editor(getRow(id), input).preview;
  }

  function rulePreview(ref: RuleRef, input?: Record<string, unknown>) {
    const target = getRule(ref);
    const row = getRow(target.exampleId);
    // Open the editor even if the stored regex would now exceed the past-match scan budget.
    if (!input && target.matchMode === "regex") {
      return { row, target, rule: target, matchMode: target.matchMode, pattern: target.pattern, token: null };
    }
    return editor(row, input ?? {}, target).preview;
  }

  function edit(id: number, input: Record<string, unknown>) {
    return atomic(() => applyEdit(editor(getRow(id), input), input));
  }

  function editRule(ref: RuleRef, input: Record<string, unknown>) {
    return atomic(() => {
      const target = getRule(ref);
      return applyEdit(editor(getRow(target.exampleId), input, target), input);
    });
  }

  function applyEdit({ preview, scope, descriptor, clause, args, unassignedIds }: ReturnType<typeof editor>, input: Record<string, unknown>) {
    const { row, rule, target, matchMode, pattern, matches, token } = preview;
    if (input.token !== token) throw new AccountsError("This edit preview has changed. Preview matches again, or close and reopen the editor to get a fresh preview.");
    const fields = classification(input, row.amountIn);
    const selection = input.past ?? [];
    // The broader legacy exact option is only available in the separate Rules editor.
    if (selection === "all") {
      if (!target) throw new AccountsError("Reopen transaction review and choose Apply this to all existing transactions or select individual rows.");
      if (matchMode === "regex") throw new AccountsError(`Select specific regex matches from the preview (up to ${matchLimit}).`);
    } else if (selection === "unassigned") {
      if (target) throw new AccountsError("Apply to all existing transactions from transaction review, not Rules.");
    } else {
      const allowed = new Set(matches.map(row => row.id));
      if (!Array.isArray(selection) || selection.length > matchLimit || selection.some(id => !allowed.has(id))) {
        throw new AccountsError("Select only eligible transactions from the preview.");
      }
    }
    const saveRule = !!target || input.saveRule === true;
    if (fields.kind === "unassigned" && (saveRule || selection.length)) {
      throw new AccountsError("Choose a transaction kind before teaching a rule or updating past matches.");
    }
    if (selection === "unassigned" && missingCategory(fields)) {
      throw new AccountsError("Choose both a category and a subcategory before applying to all matches.");
    }
    if (target && rule && (target.matchMode !== rule.matchMode || target.id !== rule.id)) {
      throw new AccountsError("Another rule already uses this match. Edit that rule in the Rules list or choose a different pattern.");
    }
    const values = fieldsValues(fields);
    if (saveRule) {
      const table = ruleTable[matchMode];
      const matcher = pattern ?? descriptor;
      const paused = target?.paused ?? 0;
      const previous = rule ?? (target?.matchMode === matchMode ? target : undefined);
      if (matchMode === "regex" && paused === 0 && previous?.paused !== 0) checkRegexCapacity(...scope);
      if (rule) {
        db.prepare(`UPDATE ${table} SET example_id = ?, kind = ?, category = ?, subcategory = ?, merchant = ?, paused = ? WHERE id = ?`)
          .run(row.id, ...values, paused, rule.id);
      } else if (target?.matchMode === matchMode) {
        db.prepare(`UPDATE ${table} SET ${ruleKey[matchMode]} = ?, kind = ?, category = ?, subcategory = ?, merchant = ? WHERE id = ?`)
          .run(matcher, ...values, target.id);
      } else {
        insertRule(matchMode, scope, matcher, row.id, fields, paused);
        if (target) db.prepare(`DELETE FROM ${ruleTable[target.matchMode]} WHERE id = ?`).run(target.id);
      }
    }
    if (!target) db.prepare(`UPDATE transactions ${setClassification}, provenance = 'approved' WHERE id = ?`).run(...values, row.id);
    let updated = 0;
    if (selection === "all") {
      updated = Number(db.prepare(`UPDATE transactions AS t ${setClassification}, provenance = 'automatic'
        WHERE ${clause} AND provenance <> 'approved'`).run(...values, ...args).changes);
    } else {
      const ids = selection === "unassigned" ? unassignedIds : new Set<number>(selection);
      const guard = selection === "unassigned" ? unassignedBackfill : "provenance <> 'approved'";
      const update = db.prepare(`UPDATE transactions ${setClassification}, provenance = 'automatic' WHERE id = ? AND ${guard}`);
      for (const id of ids) updated += Number(update.run(...values, id).changes);
    }
    return { updated, savedRule: saveRule };
  }

  function rules(rawOffset: unknown, includeRegex = true) {
    const offset = offsetOf(rawOffset);
    const list = (mode: MatchMode) => `SELECT ${ruleColumns(mode)}, account_id, incoming,
      ${mode === "exact" ? "descriptor_key" : "NULL"} AS descriptor FROM ${ruleTable[mode]}`;
    const source = list("exact") + (includeRegex ? ` UNION ALL ${list("regex")}` : "");
    const order = includeRegex ? "r.exampleId DESC, r.id DESC, r.matchMode" : "r.id DESC";
    const rows = db.prepare(`SELECT r.*, a.name AS account, a.currency
      FROM (${source}) r JOIN accounts a ON a.id = r.account_id ORDER BY ${order} LIMIT ? OFFSET ?`).all(rulePageSize + 1, offset);
    return { rows: rows.slice(0, rulePageSize), offset, next: rows.length > rulePageSize ? offset + rulePageSize : null };
  }

  function pauseRule(id: number, input: Record<string, unknown>, matchMode: MatchMode = "exact") {
    const { paused } = input;
    if (typeof paused !== "boolean") throw new AccountsError("Choose whether to pause this rule.");
    return atomic(() => {
      if (!paused && matchMode === "regex") {
        const rule = db.prepare("SELECT account_id, incoming FROM regex_rules WHERE id = ? AND paused = 1").get(id);
        if (rule) checkRegexCapacity(rule.account_id, rule.incoming);
      }
      const result = db.prepare(`UPDATE ${ruleTable[matchMode]} SET paused = ? WHERE id = ?`).run(Number(paused), id);
      if (!result.changes) throw new AccountsError("This rule was not found. Reload the rules list.");
      return { paused };
    });
  }

  /** Empties the ledger. Rules point at an example transaction and import digests would make a re-import look like a retry, so they go too. */
  function reset() {
    return atomic(() => {
      db.exec("DELETE FROM rules; DELETE FROM regex_rules; DELETE FROM batches;");
      const { changes } = db.prepare("DELETE FROM transactions").run();
      db.exec("DELETE FROM accounts; UPDATE ledger_identity SET generation = lower(hex(randomblob(16)));");
      return { deleted: Number(changes) };
    });
  }

  return { path, accounts, checkImportAccount, previewImport, previewBatchImport, commitImport, commitBatchImport,
    ledger, reportRows, queueClassification, reviewClassification, reviewClassificationList, decideClassification, approveClassificationList,
    draftRules, applyRules,
    editPreview, edit, rules, rulePreview, editRule, pauseRule, reset,
    close: () => db.close() };
}

export type AccountsStore = ReturnType<typeof openAccountsStore>;
