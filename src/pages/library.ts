import { brandStylePath } from "../web/brand.ts";
import { pagesPath } from "./shared.ts";

export const libraryScriptPath = `${pagesPath}/library.js`;
export const libraryStylePath = `${pagesPath}/library.css`;

export const libraryHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pages · aipatty</title>
<link rel="stylesheet" href="${brandStylePath}">
<link rel="stylesheet" href="${libraryStylePath}">
<script type="module" src="${libraryScriptPath}"></script>
</head>
<body>
<header class="masthead">
  <div class="header-inner">
    <h1 class="product-name">Pages</h1>
    <a href="/">Back to chat</a>
  </div>
</header>
<main>
  <p id="status" role="status" tabindex="-1">Loading library…</p>
  <div id="library" hidden>
    <section id="saved" class="page-group" aria-labelledby="saved-heading">
      <h2 id="saved-heading">Saved</h2>
      <p class="empty">Nothing saved yet. Use the floppy-disk icon on a New page to move it here.</p>
      <ul class="page-list" role="list" hidden></ul>
    </section>
    <section id="new" class="page-group" aria-labelledby="new-heading">
      <h2 id="new-heading">New</h2>
      <p class="empty">No new pages. Ask aipatty to publish one in chat.</p>
      <ul class="page-list" role="list" hidden></ul>
    </section>
  </div>
  <noscript>The library needs JavaScript to show and organize links. It does not run any published pages.</noscript>
</main>
</body>
</html>
`;

export const libraryCss = `
:root { --content-width: 54rem; }
main { max-width: var(--content-width); margin: 12px auto; padding-inline: 16px; }
#status { margin: 0 0 6px; color: var(--muted); font-size: .8125rem; overflow-wrap: anywhere; }
.page-group + .page-group { margin-top: 16px; }
.page-group h2 { margin: 0 0 4px; font-size: .875rem; }
.page-list, .empty { margin: 0; background: var(--paper); border: 1px solid var(--line); border-radius: 8px; }
.empty { padding: 8px 12px; color: var(--muted); font-size: .8125rem; }
.page-list { padding: 0; list-style: none; }
.page-list li {
  display: grid;
  grid-template: "title mode actions" / minmax(0, 1fr) auto auto;
  align-items: center;
  column-gap: 12px;
  min-height: 39px;
  padding-inline: 12px 8px;
}
.page-list li + li { border-top: 1px solid var(--line); }
.page-title { grid-area: title; display: grid; align-self: stretch; align-content: center; padding-block: 4px; font-weight: 600; overflow-wrap: anywhere; }
.page-mode { grid-area: mode; color: var(--muted); }
.page-actions { grid-area: actions; display: flex; }
.page-actions .icon-button { width: 32px; height: 32px; border-color: transparent; background: transparent; }
.page-actions .icon-button:enabled:not([aria-disabled]):hover { background: var(--quiet); }
.page-actions .danger:enabled:not([aria-disabled]):hover { background: var(--danger-fill); }
.page-actions .icon-button:disabled { opacity: .38; }
.page-actions .icon-button[aria-disabled] { opacity: .62; cursor: wait; }
.page-actions .icon-button[aria-disabled]:hover { background: transparent; }
.page-actions .icon-button:focus-visible { outline-offset: -2px; }
.page-actions .icon-button[data-action="save"] { background: var(--quiet); }
.page-actions .icon-button[data-action="save"]:not([aria-disabled]):is(:hover, :focus-visible) { background: var(--phosphor); }
@media (max-width: 600px), (any-pointer: coarse) {
  .page-title { min-height: 44px; }
  .page-actions .icon-button { width: 44px; height: 44px; }
}
@media (max-width: 480px) {
  main { padding-inline: 12px; }
  .page-list li { grid-template: "title actions" "mode actions" / minmax(0, 1fr) auto; column-gap: 8px; padding: 0 4px 4px 8px; }
  .page-mode { overflow-wrap: anywhere; }
}
`;
