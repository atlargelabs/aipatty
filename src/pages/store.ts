import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { HttpError } from "../http.ts";
import { maxPageTitle, pageIdPattern, validLabel, type LibraryPage, type PageDetails } from "./shared.ts";

export const maxHtmlBytes = 256 * 1024;
const maxPages = 128;
const librarySection = 1;

function pageTitle(input: unknown): string {
  const value = typeof input === "string" ? input.trim() : input;
  if (!validLabel(value, maxPageTitle)) throw new HttpError(400, `Expected a page title of 1 to ${maxPageTitle} characters without control characters.`);
  return value;
}

function pageId(input: unknown): string {
  if (typeof input !== "string" || !pageIdPattern.test(input)) throw new HttpError(400, "Invalid page ID.");
  return input;
}

function htmlBytes(html: unknown): Buffer {
  if (typeof html !== "string" || Buffer.byteLength(html) > maxHtmlBytes || !html.trim()) {
    throw new HttpError(400, `Expected non-empty HTML of at most ${maxHtmlBytes / 1024} KiB.`);
  }
  return Buffer.from(html);
}

export function openPagesStore(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS sections (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE
      ) STRICT;
      INSERT OR IGNORE INTO sections (id, name) VALUES (${librarySection}, 'Unsorted');
      CREATE TABLE IF NOT EXISTS pages (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('static', 'interactive')),
        html BLOB NOT NULL,
        section INTEGER NOT NULL REFERENCES sections(id),
        position INTEGER NOT NULL
      ) STRICT;
    `);

    // Add membership without changing the columns that the flat library reads and writes.
    if (!db.prepare("PRAGMA table_info(pages)").all().some(column => column.name === "saved")) {
      db.exec("ALTER TABLE pages ADD COLUMN saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1))");
    }

    // Flatten in one atomic statement, preserving legacy display order (ID breaks ties).
    // Leave an already-flat library with unique positions alone.
    const needsFlatten = db.prepare(`SELECT 1 FROM pages GROUP BY section, position
      HAVING section <> ? OR COUNT(*) > 1 LIMIT 1`);
    if (needsFlatten.get(librarySection)) {
      db.prepare(`
        WITH ordered AS MATERIALIZED (
          SELECT id, ROW_NUMBER() OVER (ORDER BY section, position, id) - 1 AS position FROM pages
        )
        UPDATE pages SET section = ?, position = ordered.position
        FROM ordered WHERE pages.id = ordered.id;
      `).run(librarySection);
    }

    const insertPage = db.prepare(`INSERT INTO pages (id, title, mode, html, section, position)
      SELECT ?, ?, ?, ?, ${librarySection}, COALESCE(MAX(position) + 1, 0) FROM pages`);
    const updatePage = db.prepare(`UPDATE pages SET title = COALESCE(?, title), html = COALESCE(?, html)
      WHERE id = ? AND mode = COALESCE(?, mode) RETURNING id, title, mode`);
    const pageCount = db.prepare("SELECT COUNT(*) AS count FROM pages");
    const selectPage = db.prepare("SELECT mode, html FROM pages WHERE id = ?");
    const pageExists = db.prepare("SELECT 1 FROM pages WHERE id = ?");
    const selectLinks = db.prepare("SELECT id, title, mode, saved FROM pages ORDER BY position, id");
    const selectOrder = db.prepare(`SELECT id, position FROM pages
      WHERE saved = (SELECT saved FROM pages WHERE id = ?) ORDER BY position, id`);
    const markSaved = db.prepare(`UPDATE pages SET saved = 1, position = (SELECT MAX(position) + 1 FROM pages)
      WHERE id = ? AND saved = 0`);
    const swapPositions = db.prepare("UPDATE pages SET position = CASE id WHEN ? THEN ? ELSE ? END WHERE id IN (?, ?)");
    const deletePage = db.prepare("DELETE FROM pages WHERE id = ?");

    // Synchronous calls on the instance-owned DB; no other request can interleave a read and its update.
    return {
      close: () => db.close(),
      save({ pageId: idInput, title: titleInput, html: htmlInput, interactive }: {
        pageId?: unknown; title?: unknown; html?: unknown; interactive?: unknown;
      }): PageDetails {
        if (interactive !== undefined && typeof interactive !== "boolean") throw new HttpError(400, "Expected a boolean interactive mode.");
        const title = titleInput === undefined ? null : pageTitle(titleInput);
        const html = htmlInput === undefined ? null : htmlBytes(htmlInput);
        const mode = interactive === undefined ? null : interactive ? "interactive" : "static";
        if (idInput !== undefined) {
          const id = pageId(idInput);
          if (title === null && html === null) throw new HttpError(400, "Provide at least one of title or html to update a page.");
          const updated = updatePage.get(title, html, id, mode) as PageDetails | undefined;
          if (updated) return updated;
          if (!pageExists.get(id)) throw new HttpError(404, "Page no longer available. Check the page ID in the Pages library.");
          throw new HttpError(409, "Cannot change a page's execution mode. Publish a new page to change it.");
        }
        if (title === null || html === null) throw new HttpError(400, "Provide both title and html to publish a new page.");
        if (Number(pageCount.get()!.count) >= maxPages) throw new HttpError(409, `Pages is full (${maxPages} pages). Delete a page from the library first.`);
        const id = randomBytes(16).toString("hex");
        insertPage.run(id, title, mode ?? "static", html);
        return { id, title, mode: mode ?? "static" };
      },
      page(id: string) {
        return selectPage.get(pageId(id)) as { mode: PageDetails["mode"]; html: Uint8Array } | undefined;
      },
      library(): LibraryPage[] {
        const rows = selectLinks.all() as (PageDetails & { saved: number })[];
        return rows.map(({ saved, ...page }) => ({ ...page, saved: saved === 1 }));
      },
      saveToLibrary(input: unknown) {
        const id = pageId(input);
        // The first Save appends at a globally unique position. A retry leaves it where it is.
        if (!markSaved.run(id).changes && !pageExists.get(id)) {
          throw new HttpError(404, "Page no longer available. Reload the library.");
        }
      },
      step(input: unknown, direction: unknown) {
        const id = pageId(input);
        if (direction !== "up" && direction !== "down") throw new HttpError(400, "Expected up or down.");
        const order = selectOrder.all(id) as { id: string; position: number }[];
        const at = order.findIndex(page => page.id === id);
        if (at < 0) throw new HttpError(404, "Page no longer available. Reload the library.");
        const neighbor = order[at + (direction === "up" ? -1 : 1)];
        if (neighbor) swapPositions.run(id, neighbor.position, order[at].position, id, neighbor.id);
      },
      delete(input: unknown) {
        // Retrying a delete is harmless. The transcript (in a different DB) is not touched.
        deletePage.run(pageId(input));
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
