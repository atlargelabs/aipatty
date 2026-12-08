import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { errorLimit, original, parseCsv, type Original, type StatementRow } from "./csv.ts";
import { AccountsError, categoryPair, classification, currency, key, maxLedger, name, needsReviewSQL, unassigned,
  windowOf, type Currency, type Fields, type Provenance } from "./model.ts";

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
  CREATE INDEX IF NOT EXISTS transactions_day ON transactions(day DESC, statement_time DESC, id DESC);
  CREATE INDEX IF NOT EXISTS transactions_match ON transactions(account_id, descriptor_key, (amount_in > 0));
  CREATE INDEX IF NOT EXISTS transactions_overlap ON transactions(account_id, day, descriptor_key, amount_in, amount_out);
  CREATE TABLE IF NOT EXISTS batches (
    account_id INTEGER NOT NULL REFERENCES accounts(id), digest TEXT NOT NULL,
    PRIMARY KEY (account_id, digest)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS rules (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id),
    descriptor_key TEXT NOT NULL, incoming INTEGER NOT NULL,
    example_id INTEGER NOT NULL REFERENCES transactions(id),
    kind TEXT NOT NULL, category TEXT, subcategory TEXT, merchant TEXT, paused INTEGER NOT NULL DEFAULT 0,
    UNIQUE (account_id, descriptor_key, incoming)
  ) STRICT;
`;

const ledgerColumns = `t.id, t.account_id AS accountId, a.name AS account, a.currency,
  t.datetime, t.day, t.details, t.payment_type AS paymentType, t.source_id AS sourceId,
  t.amount_in AS amountIn, t.amount_out AS amountOut, t.kind, t.category, t.subcategory, t.merchant,
  t.provenance, t.revision, ${needsReviewSQL} AS needsReview`;
const accountsJoin = `FROM transactions t JOIN accounts a ON a.id = t.account_id`;
const recentFirst = `ORDER BY t.day DESC, t.statement_time DESC, t.id DESC`;
const matchWhere = `account_id = ? AND descriptor_key = ? AND (amount_in > 0) = ?`;
export const ledgerPageSize = 40;
export const matchLimit = 25;
const rulePageSize = 30;
const importSampleLimit = 12;

type Account = { id: number; name: string; currency: Currency };
export type LedgerRow = Original & Fields & { id: number; accountId: number; account: string; currency: Currency;
  provenance: Provenance; revision: number; needsReview: number };
export type ReportRow = Fields & Pick<LedgerRow, "day" | "amountIn" | "amountOut" | "needsReview">;
type Rule = Fields & { id: number; paused: number; exampleId: number };
type ImportItem = { row: StatementRow; overlap: boolean; rule: Rule | undefined };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fieldsValues = ({ kind, category, subcategory, merchant }: Fields) => [kind, category, subcategory, merchant];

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
  const db = new DatabaseSync(join(dir, "accounts.sqlite"));
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(schema);
  } catch (error) { db.close(); throw error; }

  function atomic<T>(run: () => T): T {
    db.exec("BEGIN IMMEDIATE");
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

  const findRule = db.prepare(`SELECT id, kind, category, subcategory, merchant, paused, example_id AS exampleId
    FROM rules WHERE account_id = ? AND descriptor_key = ? AND incoming = ?`);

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

  function importPlan(input: Record<string, unknown>) {
    const { selectedCurrency, label, accountKey, account } = checkImportAccount(input.account, input.currency);
    const parsed = parseCsv(input.csv, selectedCurrency);
    const { rows, errors, invalid, rowCount } = parsed;
    const digest = hash(rows.map(original));
    const repeated = !invalid && !!account && !!db.prepare("SELECT 1 FROM batches WHERE account_id = ? AND digest = ?").get(account.id, digest);
    const sourceLookup = db.prepare(`SELECT datetime, details, payment_type AS paymentType, source_id AS sourceId,
      amount_in AS amountIn, amount_out AS amountOut FROM transactions WHERE account_id = ? AND source_id = ?`);
    const possibleOverlap = db.prepare(`SELECT 1 FROM transactions WHERE account_id = ? AND day = ? AND descriptor_key = ?
      AND amount_in = ? AND amount_out = ? AND (? IS NULL OR source_id IS NULL) LIMIT 1`);
    const seen = new Map<string, Original>();
    const items: ImportItem[] = [];
    let conflicts = 0;
    let skips = repeated ? rows.length : 0;
    for (const row of repeated ? [] : rows) {
      const { sourceId } = row;
      const descriptor = key(row.details);
      if (sourceId) {
        const existing = seen.get(sourceId) ?? (account && sourceLookup.get(account.id, sourceId) as Original | undefined);
        if (existing) {
          if (hash(original(row)) === hash(original(existing))) skips++;
          else {
            conflicts++;
            if (errors.length < errorLimit) errors.push(`Line ${row.line}: Transaction ID has different original fields in this account or file. Check the export and correct it before importing.`);
          }
          continue;
        }
        seen.set(sourceId, row);
      }
      const overlap = !!account && !!possibleOverlap.get(account.id, row.day, descriptor, row.amountIn, row.amountOut, sourceId);
      const match = account && findRule.get(account.id, descriptor, Number(!!row.amountIn)) as Rule | undefined;
      items.push({ row, overlap, rule: match?.paused === 0 ? match : undefined });
    }
    if (items.length) {
      const size = Number(db.prepare("SELECT count(*) AS count FROM transactions").get()!.count);
      if (size + items.length > maxLedger) throw new AccountsError(`The ledger can hold at most ${maxLedger} transactions.`);
    }
    const token = errors.length ? null : hash([accountKey, selectedCurrency, digest, skips,
      items.map(({ row, overlap, rule }) => [row.line, overlap, rule])]);
    const summarize = ({ row: { statementTime: _time, ...row }, overlap, rule }: ImportItem) => ({ ...row, overlap,
      classification: rule ? { kind: rule.kind, category: rule.category, subcategory: rule.subcategory, merchant: rule.merchant } : null });
    const flagged = items.filter(item => item.overlap);
    return { account, items, digest, accountKey, preview: {
      account: account?.name ?? label, currency: selectedCurrency, rowCount, repeated, errors, invalid, conflicts, skips,
      additions: items.length, overlaps: flagged.length, automatic: items.filter(item => item.rule).length, token,
      sample: items.slice(0, importSampleLimit).map(summarize), flagged: flagged.slice(0, importSampleLimit).map(summarize),
    } };
  }

  function previewImport(input: Record<string, unknown>) { return importPlan(input).preview; }

  function commitImport(input: Record<string, unknown>) {
    return atomic(() => {
      const { account, items, digest, accountKey, preview } = importPlan(input);
      if (!preview.token) throw new AccountsError("Fix the invalid or conflicting rows before importing.");
      // A lost response can be retried after stable IDs or a batch digest cover every row.
      if (!items.length) return { added: 0, skipped: preview.skips, repeated: true };
      if (input.token !== preview.token) throw new AccountsError("The import preview is no longer current. Preview the file again.");
      if (preview.overlaps && input.acceptOverlap !== true) {
        throw new AccountsError("Review the possible overlaps and explicitly confirm that you want to import all of them.");
      }
      const accountId = account?.id ?? db.prepare("INSERT INTO accounts(name, name_key, currency) VALUES (?, ?, ?)")
        .run(preview.account, accountKey, preview.currency).lastInsertRowid;
      const insert = db.prepare(`INSERT INTO transactions (account_id, datetime, day, statement_time, details, payment_type, source_id,
        amount_in, amount_out, descriptor_key, kind, category, subcategory, merchant, provenance)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const { row, rule } of items) {
        insert.run(accountId, row.datetime, row.day, row.statementTime, row.details, row.paymentType, row.sourceId, row.amountIn, row.amountOut,
          key(row.details), ...fieldsValues(rule ?? unassigned), rule ? "automatic" : "review");
      }
      // All-ID files are already idempotent without batch state. Store a digest only if a row has no stable ID.
      if (items.some(({ row }) => row.sourceId === null)) db.prepare("INSERT INTO batches VALUES (?, ?)").run(accountId, digest);
      return { added: items.length, skipped: preview.skips, repeated: false };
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

  function transactionSummaries(input: Record<string, unknown>) {
    const { where, args } = scoped(input);
    // Never include the original descriptor, type, or stable bank ID in model tool results.
    const rows = db.prepare(`SELECT a.name AS account, t.datetime, t.amount_in AS amountIn, t.amount_out AS amountOut,
      t.kind, t.category, t.subcategory, t.merchant, t.provenance, ${needsReviewSQL} AS needsReview
      ${accountsJoin} ${where} ${recentFirst} LIMIT 11`).all(...args);
    return { currency: currency(input.currency), transactions: rows.slice(0, 10), more: rows.length > 10 };
  }

  function editor(id: number) {
    const row = getRow(id);
    const args = [row.accountId, key(row.details), Number(!!row.amountIn)] as const;
    const rule = findRule.get(...args) as Rule | undefined;
    const clause = `${matchWhere} AND t.id <> ?`;
    const counts = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE provenance = 'approved') AS protected,
      count(*) FILTER (WHERE provenance = 'automatic') AS automatic, max(id) AS newest, sum(revision) AS revision
      FROM transactions t WHERE ${clause}`).get(...args, id)!;
    const matches = db.prepare(`SELECT ${ledgerColumns} ${accountsJoin}
      WHERE ${clause} AND provenance <> 'approved' ${recentFirst} LIMIT ?`).all(...args, id, matchLimit) as LedgerRow[];
    return { args, row, rule, matches, eligible: Number(counts.total) - Number(counts.protected),
      protected: Number(counts.protected), automatic: Number(counts.automatic), token: hash([row, rule, counts]) };
  }

  function editPreview(id: number) {
    const { args: _args, ...preview } = editor(id);
    return preview;
  }

  function edit(id: number, input: Record<string, unknown>) {
    return atomic(() => {
      const context = editor(id);
      if (input.token !== context.token) throw new AccountsError("This edit preview has changed. Reopen the transaction to review it again.");
      const fields = classification(input, context.row.amountIn);
      const selection = input.past ?? [];
      const allowed = new Set(context.matches.map(row => row.id));
      if (selection !== "all" && (!Array.isArray(selection) || selection.length > matchLimit || selection.some(id => !allowed.has(id)))) {
        throw new AccountsError("Select only eligible transactions from the preview.");
      }
      if (fields.kind === "unassigned" && (input.saveRule === true || selection.length)) {
        throw new AccountsError("Choose a transaction kind before teaching a rule or updating past matches.");
      }
      const values = fieldsValues(fields);
      const set = "SET kind = ?, category = ?, subcategory = ?, merchant = ?, revision = revision + 1";
      db.prepare(`UPDATE transactions ${set}, provenance = 'approved' WHERE id = ?`).run(...values, id);
      let updated = 0;
      if (selection === "all") {
        updated = Number(db.prepare(`UPDATE transactions ${set}, provenance = 'automatic'
          WHERE ${matchWhere} AND id <> ? AND provenance <> 'approved'`).run(...values, ...context.args, id).changes);
      } else if (selection.length) {
        const update = db.prepare(`UPDATE transactions ${set}, provenance = 'automatic' WHERE id = ?`);
        for (const past of new Set<number>(selection)) updated += Number(update.run(...values, past).changes);
      }
      if (input.saveRule === true) {
        db.prepare(`INSERT INTO rules (account_id, descriptor_key, incoming, example_id, kind, category, subcategory, merchant)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account_id, descriptor_key, incoming)
          DO UPDATE SET example_id = excluded.example_id, kind = excluded.kind, category = excluded.category,
            subcategory = excluded.subcategory, merchant = excluded.merchant, paused = 0`).run(...context.args, id, ...values);
      }
      return { updated, savedRule: input.saveRule === true };
    });
  }

  function rules(rawOffset: unknown) {
    const offset = offsetOf(rawOffset);
    const rows = db.prepare(`SELECT r.id, r.example_id AS exampleId, r.descriptor_key AS descriptor,
      r.incoming, r.kind, r.category, r.subcategory, r.merchant, r.paused, a.name AS account, a.currency
      FROM rules r JOIN accounts a ON a.id = r.account_id ORDER BY r.id DESC LIMIT ? OFFSET ?`).all(rulePageSize + 1, offset);
    return { rows: rows.slice(0, rulePageSize), offset, next: rows.length > rulePageSize ? offset + rulePageSize : null };
  }

  function pauseRule(id: number, input: Record<string, unknown>) {
    if (typeof input.paused !== "boolean") throw new AccountsError("Choose whether to pause this rule.");
    const result = db.prepare("UPDATE rules SET paused = ? WHERE id = ?").run(Number(input.paused), id);
    if (!result.changes) throw new AccountsError("This rule was not found. Reload the rules list.");
    return { paused: input.paused };
  }

  return { accounts, checkImportAccount, previewImport, commitImport, ledger, reportRows, transactionSummaries, editPreview, edit, rules, pauseRule,
    close: () => db.close() };
}

export type AccountsStore = ReturnType<typeof openAccountsStore>;
