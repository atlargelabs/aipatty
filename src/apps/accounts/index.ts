import { readFile } from "node:fs/promises";
import { HttpError, jsonBody, requireMethod, sendJson } from "../../http.ts";
import { brandHeaders } from "../../web/brand.ts";
import type { ConnectedApp } from "../app.ts";
import { maxBatchCsvBytes, maxBatchFiles, maxCsvBytes, maxImportRows } from "./csv.ts";
import { AccountsError, currencies, kinds, taxonomy } from "./model.ts";
import { page } from "./page.ts";
import { pdfImport } from "./pdf.ts";
import { accountsProposals, StaleLabelSnapshot } from "./proposal.ts";
import { blocks, totals, trend } from "./report.ts";
import { openAccountsStore } from "./store.ts";
import { instructions, accountsTools } from "./tools.ts";

const assets = new Map(["accounts.css", "accounts.js", "charts.js", "view.js"].map(file => ["/" + file, new URL(file, import.meta.url)]));
// A control byte can grow to six bytes when enclosed in JSON (in addition to the metadata).
const maxImportBody = maxCsvBytes * 6 + 4096;
const maxBatchBody = maxBatchCsvBytes * 6 + 4096;

export const accountsApp: ConnectedApp = {
  id: "accounts",
  title: "Accounts",
  instructions,
  open({ dataDir, chat }) {
    const store = openAccountsStore(dataDir);
    const proposals = accountsProposals(store);
    const extractPdf = pdfImport(chat, store.checkImportAccount);
    try {
      return {
        tools: accountsTools(store.path, proposals),
        web: new URL("./web.ts", import.meta.url),
        close() { proposals.clear(); store.close(); },
        async handle(req, res, path) {
          const asset = assets.get(path);
          if (path === "/" || asset) {
            requireMethod(req, res, "GET");
            const body = asset ? await readFile(asset) : page;
            const type = !asset ? "text/html" : path.endsWith(".css") ? "text/css" : "text/javascript";
            res.writeHead(200, { "Content-Type": type + "; charset=utf-8", ...(!asset && brandHeaders) });
            res.end(body);
            return;
          }
          try {
            const params = new URL(req.url ?? "/", "http://localhost").searchParams;
            if (path === "/api/import/pdf") return await extractPdf(req, res, params);
            const query = Object.fromEntries(params);
            if (path === "/api/import/preview" || path === "/api/import/commit") {
              requireMethod(req, res, "POST");
              const body = await jsonBody(req, maxImportBody);
              sendJson(res, 200, path.endsWith("preview") ? store.previewImport(body) : store.commitImport(body));
              return;
            }
            if (path === "/api/import/batch/preview" || path === "/api/import/batch/commit") {
              requireMethod(req, res, "POST");
              const body = await jsonBody(req, maxBatchBody);
              sendJson(res, 200, path.endsWith("preview") ? store.previewBatchImport(body) : store.commitBatchImport(body));
              return;
            }
            const edit = /^\/api\/transactions\/([1-9]\d{0,4})(\/preview)?$/u.exec(path);
            if (edit) {
              const id = Number(edit[1]);
              if (edit[2]) {
                requireMethod(req, res, "POST");
                sendJson(res, 200, store.editPreview(id, await jsonBody(req)));
              } else {
                requireMethod(req, res, "GET", "PUT");
                sendJson(res, 200, req.method === "GET" ? store.editPreview(id) : store.edit(id, await jsonBody(req)));
              }
              return;
            }
            const rule = /^\/api\/(rules|regex-rules)\/([1-9]\d{0,14})(\/preview)?$/u.exec(path);
            if (rule) {
              const ref = { matchMode: rule[1] === "rules" ? "exact" : "regex", id: Number(rule[2]) } as const;
              if (rule[3]) {
                requireMethod(req, res, "POST");
                sendJson(res, 200, store.rulePreview(ref, await jsonBody(req)));
              } else {
                requireMethod(req, res, "GET", "PUT");
                if (req.method === "GET") sendJson(res, 200, store.rulePreview(ref));
                else {
                  const body = await jsonBody(req);
                  sendJson(res, 200, Object.hasOwn(body, "paused") ? store.pauseRule(ref.id, body, ref.matchMode) : store.editRule(ref, body));
                }
              }
              return;
            }
            if (path === "/api/classification-proposals" || path === "/api/proposals") {
              requireMethod(req, res, "GET", "POST");
              const labels = path === "/api/classification-proposals";
              if (req.method === "GET") {
                const review = labels ? (query.view === "list" ? store.reviewClassificationList() : store.reviewClassification()) : proposals.review();
                sendJson(res, 200, review);
              } else {
                // The host checks Host and any Origin. Decisions also require an explicit same-origin request
                // and a token from the corresponding private review lane, never from the chat tool.
                if (!req.headers.origin) throw new HttpError(403, "Review and act on the proposal in the Accounts app.");
                const body = await jsonBody(req, 1024);
                const decision = labels ? (body.action === "approve-all" ? store.approveClassificationList(body) : store.decideClassification(body)) : proposals.decide(body);
                sendJson(res, 200, decision);
              }
              return;
            }
            if (path === "/api/reset") {
              requireMethod(req, res, "POST");
              if ((await jsonBody(req)).confirm !== true) throw new HttpError(400, "Confirm that you want to delete all Accounts data.");
              const result = store.reset();
              proposals.clear();
              sendJson(res, 200, result);
              return;
            }
            requireMethod(req, res, "GET");
            switch (path) {
              case "/api/setup":
                sendJson(res, 200, { accounts: store.accounts(), currencies, taxonomy, kinds, maxCsvBytes, maxImportRows, maxBatchFiles, maxBatchCsvBytes });
                return;
              case "/api/ledger":
                sendJson(res, 200, store.ledger(query));
                return;
              case "/api/dashboard": {
                // Category/subcategory here control only the block drilldown, not the dashboard totals.
                const { currency, from, to, account } = query;
                const rows = store.reportRows({ currency, from, to, account });
                sendJson(res, 200, { totals: totals(rows), blocks: blocks(rows, query) });
                return;
              }
              case "/api/trend":
                sendJson(res, 200, trend(store.reportRows(query), {
                  ...query, series: params.has("series") ? params.getAll("series").filter(Boolean) : undefined,
                }));
                return;
              case "/api/rules":
                // An older open tab only knows how to act on exact rule IDs.
                sendJson(res, 200, store.rules(query.offset, query.matchModes === "all"));
                return;
              default: throw new HttpError(404, "Accounts page not found");
            }
          } catch (error) {
            if (error instanceof StaleLabelSnapshot) throw new HttpError(409, error.message);
            if (error instanceof AccountsError) throw new HttpError(400, error.message);
            throw error;
          }
        },
      };
    } catch (error) { store.close(); throw error; }
  },
};
