import { defineExtension, defineTool, hook, NestedCallDoc, ToolTask } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, type CodemodeNestedCall } from "@earendil-works/pi-durable/codemode";
import { bool, compile, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { HttpError, jsonBody, pageHeaders, requireMethod, sendJson } from "../http.ts";
import { brandFontPaths, brandHeaders, brandStylePath } from "../web/brand.ts";
import { libraryCss, libraryHtml, libraryScriptPath, libraryStylePath } from "./library.ts";
import { maxPageTitle, pageIdPattern, pagePath, pagePathPattern, pagesLibraryApi, pagesPath, pagesPreviewScript, publishedPagesField, publishPageTool, readPageDetails, type PageDetails } from "./shared.ts";
import { maxHtmlBytes, openPagesStore } from "./store.ts";

const afterCodemode = hook(ToolTask, {
  async afterTool(call, written, api, context) {
    if (call.name !== CODEMODE_TOOL_NAME || call.parent) return;
    const { details } = written;
    if (!details || typeof details !== "object" || Array.isArray(details) || !Array.isArray(details.calls)) return;
    // Codemode's final call rows are host-produced and in script order, even if the script threw.
    // Read only committed, successful direct children while their task-scoped receipts still exist.
    const pages = new Map<string, PageDetails>();
    let missingReceipt = false;
    for (const child of details.calls as CodemodeNestedCall[]) {
      if (child.name !== publishPageTool || child.status !== "ok") continue;
      try {
        const nested = await api.snapshot(NestedCallDoc, api.taskId, `c${child.id}`, context);
        const page = nested?.result?.isError === false && readPageDetails(nested.result.details);
        if (page) {
          pages.set(page.id, page); // Keep the first position and the latest successful details for this ID.
          continue;
        }
      } catch (error) {
        if (context.abortSignal?.aborted) break;
        console.error("Could not read a codemode Pages receipt:", error);
      }
      missingReceipt = true;
    }
    if (!pages.size && !missingReceipt) return;
    return {
      ...written,
      details: pages.size ? { ...details, [publishedPagesField]: [...pages.values()] } : details,
      diagnostics: missingReceipt ? [...(written.diagnostics ?? []), {
        severity: "warn", message: "Could not verify all Pages preview receipts. Look for the saved pages in the Pages library.",
      }] : written.diagnostics,
    };
  },
});

export function isPagesPath(path: string): boolean {
  return path === pagesPath || path.startsWith(`${pagesPath}/`);
}

function pageCsp(interactive: boolean, origin: string): string {
  return [
    interactive ? "sandbox allow-scripts" : "sandbox",
    "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'",
    `style-src 'unsafe-inline' ${origin}${brandStylePath}`,
    `font-src ${brandFontPaths.map(path => origin + path).join(" ")}`, "img-src data: https: http:",
    ...(interactive ? ["script-src 'unsafe-inline'", "connect-src https: http: wss: ws:"] : []),
  ].join("; ");
}

function script(file: string) {
  return stripTypeScriptTypes(readFileSync(new URL(file, import.meta.url), "utf8"));
}

function openPagesAt(path: string) {
  const assets = new Map([
    [pagesPath, { body: libraryHtml, type: "text/html" }],
    [`${pagesPath}/`, { body: libraryHtml, type: "text/html" }],
    [libraryStylePath, { body: libraryCss, type: "text/css" }],
    [libraryScriptPath, { body: script("./library-web.ts"), type: "text/javascript" }],
    [pagesPreviewScript, { body: script("./preview.ts"), type: "text/javascript" }],
    [`${pagesPath}/shared.ts`, { body: script("./shared.ts"), type: "text/javascript" }],
  ]);
  const store = openPagesStore(path);
  const parameters = obj({
    pageId: opt(str({ pattern: pageIdPattern.source, description: "To edit an existing page, copy the 32 lowercase hex characters from its /pages/<id>/ URL." })),
    title: opt(str({ minLength: 1, maxLength: maxPageTitle, description: "A short title shown in the library; required when creating a page." })),
    html: opt(str({ minLength: 1, maxLength: maxHtmlBytes, description: `Standalone HTML source (not a path), at most ${maxHtmlBytes / 1024} KiB in UTF-8; required when creating a page.` })),
    interactive: opt(bool({ description: "Allow inline JavaScript (inline chat previews require a click). Default false on create. Omit on edit to retain the current mode; a conflicting value is rejected. Publish a new page to change modes." })),
  });
  const editArguments = compile(parameters);
  const extension = defineExtension({
    name: "aipatty-pages",
    hooks: [afterCodemode],
    sections: [{
      key: "aipatty-pages",
      render: () => "Use ordinary Markdown links for external URLs and [Descriptive title](/pages/<page-id>/) for managed Pages. "
        + "Do not wrap clickable links in backticks. Static previews load automatically; interactive previews require Run inline.",
    }],
    tools: [defineTool({
      name: publishPageTool,
      description: "Publish or update a standalone HTML page and return its link and chat preview. Omit pageId to create a new page "
        + "with title and html. Supply pageId and at least one of title or html to update the same URL, keeping any omitted field. "
        + "Share the returned /pages/<page-id>/ path as a Markdown link, not in backticks. Static previews load automatically; interactive previews require Run inline. "
        + "Prefer static HTML. Default to the aipatty brand for all generated pages, static or interactive, unless the user requests another theme. "
        + `Add <link rel=\"stylesheet\" href=\"${brandStylePath}\"> (no crossorigin). Use .masthead for Pine with Phosphor links, `
        + "the default Chalk reading surface and local Source Code Pro (400/600), and .product-name for the lowercase aipatty wordmark if shown (no byline lockup). "
        + "Use Sage, Cyan or Violet tokens sparingly for meaning and keep links recognizable and high contrast. Add page-specific layout without replacing the base styling; preserve user-supplied custom HTML. "
        + "Use same-tab links (no target=_blank). For destinations such as GitHub that block framing, tell the reader to use Open full page first. "
        + "Pages are sandboxed; external data is requested by the user's browser, not by aipatty. Do not bundle credentials.",
      parameters,
      replay: "unsafe", // An interrupted call may already have created its page.
      prepareArguments(args) {
        // For edits, don't let the harness coerce invalid content or drop an explicit null pageId.
        if (args && typeof args === "object" && "pageId" in args) {
          const result = editArguments.validate(args);
          if (!result.ok) throw new HttpError(400, `Invalid edit arguments: ${result.errors.map(error => `${error.path}: ${error.message}`).join("; ")}`);
          return result.value;
        }
        return args as Static<typeof parameters>; // The harness validates create arguments as before.
      },
      async execute(args, _api, context) {
        context.abortSignal?.throwIfAborted();
        const details = store.save(args);
        const action = args.pageId === undefined ? "Published" : "Updated";
        return { output: [{ type: "text", text: `${action} ${details.title} (${details.mode}): ${pagePath(details.id)}` }], details };
      },
    })],
  });
  return {
    extension, close: store.close,
    // The listener has already validated Host and Origin. This subrouter never opens a path from the request.
    async handle(req: IncomingMessage, res: ServerResponse, pathname: string, origin: string) {
      for (const [key, value] of Object.entries(pageHeaders)) res.setHeader(key, value);
      res.setHeader("Cache-Control", "no-store");
      const asset = assets.get(pathname);
      if (asset) {
        requireMethod(req, res, "GET");
        res.writeHead(200, { "Content-Type": `${asset.type}; charset=utf-8`, ...(asset.type === "text/html" && brandHeaders) });
        res.end(asset.body);
      } else if (pathname === pagesLibraryApi) {
        requireMethod(req, res, "GET", "POST", "DELETE");
        if (req.method !== "GET") {
          const body = await jsonBody(req);
          if (req.method === "DELETE") store.delete(body.id);
          else if (body.action === "step") store.step(body.id, body.direction);
          else if (body.action === "save") store.saveToLibrary(body.id);
          else throw new HttpError(400, "Unknown library action.");
        }
        // Keep the read envelope so open chat tabs can check previews across upgrades and rollbacks.
        sendJson(res, 200, { sections: [{ id: 1, name: "Unsorted", pages: store.library() }] });
      } else {
        const id = pagePathPattern.exec(pathname)?.[1];
        if (!id) throw new HttpError(404, "Page not found.");
        requireMethod(req, res, "GET", "HEAD");
        const page = store.page(id);
        if (!page) throw new HttpError(404, "Page no longer available.");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": pageCsp(page.mode === "interactive", origin),
          "Content-Length": page.html.byteLength,
        });
        res.end(req.method === "HEAD" ? undefined : page.html);
      }
    },
  };
}

export type Pages = ReturnType<typeof openPagesAt>;

/** Open the instance's library at startup. A failure must not take down chat. */
export function openPages(dataDir: string): Pages | undefined {
  const path = join(dataDir, "pages.sqlite");
  try { return openPagesAt(path); }
  catch (error) { console.error(`Pages unavailable at ${path}:`, error); }
}
