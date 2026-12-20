// Shared by the listener, the tool and the trusted browser modules. No server imports.
export const pagesPath = "/pages";
export const pagesLibraryApi = `${pagesPath}/library.json`;
export const pagesPreviewScript = `${pagesPath}/preview.js`;
export const publishPageTool = "publish_page";
// Host-owned field on settled codemode results, never read from the script's output or return value.
export const publishedPagesField = "aipattyPublishedPages";
export const maxPageTitle = 100;
const pageIdSource = "[0-9a-f]{32}";
export const pageIdPattern = new RegExp(`^${pageIdSource}$`);
export const pagePathPattern = new RegExp(`^${pagesPath}/(${pageIdSource})/$`);

export type PageDetails = { id: string; title: string; mode: "static" | "interactive" };
// Only library records carry membership. A flat snapshot from an older server has no saved field.
export type LibraryPage = PageDetails & { saved?: boolean };
// Keep the legacy read envelope for already-open chat tabs; there are no section operations.
export type PagesLibrary = { sections: { pages: LibraryPage[] }[] };

export function pagePath(id: string): string {
  return `${pagesPath}/${id}/`;
}

export function validLabel(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim()
    && !/[\u0000-\u001f\u007f]/.test(value);
}

export function readPageDetails(value: unknown): PageDetails | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, title, mode } = value as Record<string, unknown>;
  if (typeof id === "string" && pageIdPattern.test(id) && validLabel(title, maxPageTitle)
    && (mode === "static" || mode === "interactive")) return { id, title, mode };
}
