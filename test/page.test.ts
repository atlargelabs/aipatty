import { awaitWithContext, BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { contentText, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type FauxResponseFactory, type JsonObject } from "@earendil-works/pi-ai";
import { LiveDoc, type Tx } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { startApi } from "../src/api.ts";
import { proposalIdSelect } from "../src/apps/accounts/proposal.ts";
import { openAccountsStore } from "../src/apps/accounts/store.ts";
import type { GymSet } from "../src/apps/gym/model.ts";
import { openHost, type AgentHost } from "../src/host.ts";
import { pagePath, pagePathPattern, pagesLibraryApi, pagesPath, publishedPagesField, publishPageTool, type PageDetails } from "../src/pages/shared.ts";
import { runInspector } from "../src/pi-run-inspect.ts";
import { forkPromptEntryKind, messageText, piRunApiPath, piRunInspectionHeader, upgradeEntryKind, type PiRunInspection } from "../src/protocol.ts";
import { createScheduleTask, scheduling } from "../src/schedules.ts";
import { brandStylePath } from "../src/web/brand.ts";
import { operatorRouteEntryKind, operatorRouteReceiptKind, peerEntryKind, type Delegation, type OperatorRoute } from "../src/web/shared.ts";
import { complete, hasPoppler, splitPdf, splitRows, syntheticPdf, textPage } from "./fixtures/accounts-pdf.ts";
import { accountsSqlAvailable, fixtureProposalId, importLedgerRows } from "./fixtures/accounts-sql.ts";
import { fixtureApp } from "./fixtures/app.ts";
import { fauxPages, pagesBrowserFixture } from "./fixtures/pages.ts";
import { endTool, jsonLine, jsonLines, proseEvent, startTool, toolResultEvent, viewChild, viewJob, viewRun } from "./fixtures/pi-run-view.ts";
import { archivedPiRun, checkout, fauxConfig, fixture, realConfig, until } from "./helpers.ts";

const health = { ok: true as const, commit: "test", startedAt: "now", version: "0" };

/** A Chrome or Chromium binary: `CHROME_PATH`, or the usual macOS and Linux locations. */
function findChrome(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find(path => path && existsSync(path));
}

const chrome = findChrome();

/** One headless Chrome page driven over the DevTools protocol, without a browser library. */
async function openBrowser(t: TestContext, flags: string[] = []) {
  // Chrome's own directory, removed only after Chrome has exited: it writes to its profile until then.
  const profile = await mkdtemp(join(checkout, "node_modules", "aipatty-test-chrome-"));
  const child = spawn(chrome!, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", ...flags, "about:blank",
  ], { stdio: "ignore" });
  const exited = new Promise(resolve => child.once("exit", resolve));
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
    // Chrome's helper processes can outlive it for a moment.
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // Chrome writes the port it chose to this file once DevTools listens.
  const portFile = join(profile, "DevToolsActivePort");
  // The first launch on a cold machine, such as a CI runner, can take longer than the default wait.
  const port = await until(async () => (await readFile(portFile, "utf8").catch(() => "")).split("\n")[0], Boolean, 40_000);
  const targets = async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as
    { type: string; url: string; webSocketDebuggerUrl: string }[];
  const target = await until(async () => (await targets()).find(candidate => candidate.type === "page"));

  const socket = new WebSocket(target!.webSocketDebuggerUrl);
  t.after(() => socket.close());
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let nextId = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const errors: string[] = [];
  const requested: string[] = [];
  const loaded = new Set<string>();
  let fileChooser: number | undefined;
  socket.onmessage = event => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter?.reject(new Error(message.error.message));
      else waiter?.resolve(message.result);
    } else if (message.method === "Network.requestWillBeSent") {
      requested.push(message.params.request.url);
    } else if (message.method === "Page.fileChooserOpened") {
      fileChooser = message.params.backendNodeId;
    } else if (message.method === "Page.lifecycleEvent" && message.params.name === "load") {
      loaded.add(message.params.loaderId);
    } else if (message.method === "Runtime.exceptionThrown") {
      const details = message.params.exceptionDetails;
      errors.push(details.exception?.description ?? details.text);
    } else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      errors.push(message.params.args.map((arg: { value?: unknown; description?: string }) => arg.value ?? arg.description).join(" "));
    }
  };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<unknown>((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const evaluate = async <T>(expression: string, userGesture = false, contextId?: number, sessionId?: string): Promise<T> => {
    const result = await send("Runtime.evaluate", { expression, userGesture, contextId, returnByValue: true, awaitPromise: true }, sessionId) as {
      result: { value: T }; exceptionDetails?: { text: string };
    };
    if (result.exceptionDetails) throw new Error(`In the page: ${result.exceptionDetails.text}`);
    return result.result.value;
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.setLifecycleEventsEnabled", { enabled: true });
  return {
    errors,
    evaluate,
    // Inspect the actual cross-origin frame through DevTools, not through the parent document.
    async waitForFrameValue<T>(url: string, expression: string) {
      const frameTarget = await until(async () => {
        const { targetInfos } = await send("Target.getTargets") as { targetInfos: { targetId: string; type: string; url: string }[] };
        const iframe = targetInfos.find(info => info.type === "iframe" && info.url === url);
        if (iframe) return { targetId: iframe.targetId };
        const { frameTree } = await send("Page.getFrameTree") as { frameTree: { childFrames?: { frame: { id: string; url: string } }[] } };
        const frame = frameTree.childFrames?.find(child => child.frame.url === url)?.frame;
        if (frame) return { frameId: frame.id };
      });
      assert.ok(frameTarget, `No frame at ${url}`);
      if (frameTarget.targetId) {
        const { sessionId } = await send("Target.attachToTarget", { targetId: frameTarget.targetId, flatten: true }) as { sessionId: string };
        try { return await until(() => evaluate<T>(expression, false, undefined, sessionId)); }
        finally { await send("Target.detachFromTarget", { sessionId }); }
      }
      const { executionContextId } = await send("Page.createIsolatedWorld", { frameId: frameTarget.frameId }) as { executionContextId: number };
      return until(() => evaluate<T>(expression, false, executionContextId));
    },
    async tabs() { return (await targets()).filter(target => target.type === "page").map(target => target.url); },
    async watchRequests() { await send("Network.enable"); return requested; },
    async onNewDocument(source: string) {
      const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", { source }) as { identifier: string };
      return () => send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    },
    async navigate(url: string) {
      const { loaderId, errorText } = await send("Page.navigate", { url }) as { loaderId?: string; errorText?: string };
      if (errorText) throw new Error(`Could not navigate to ${url}: ${errorText}`);
      // The command can return before the new document is ready. A same-document navigation has no new loader.
      if (loaderId) await until(() => loaded.has(loaderId));
    },
    viewport: (width: number, height: number) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }),
    async chooseFiles(clickAttach: () => Promise<void>, files: string[]) {
      fileChooser = undefined;
      await send("Page.setInterceptFileChooserDialog", { enabled: true });
      await clickAttach();
      const backendNodeId = await until(() => fileChooser);
      await send("DOM.setFileInputFiles", { backendNodeId, files });
    },
    allowDownloads: (downloadPath: string) => send("Page.setDownloadBehavior", { behavior: "allow", downloadPath }),
    async screenshot(path: string) {
      const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }) as { data: string };
      await writeFile(path, Buffer.from(data, "base64"));
    },
    timezone: (timezoneId: string) => send("Emulation.setTimezoneOverride", { timezoneId }),
    locale: (locale: string) => send("Emulation.setLocaleOverride", { locale }),
    emulateTouch: (enabled = true) => send("Emulation.setTouchEmulationEnabled", { enabled }),
    async touch(x: number, y: number) {
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
    type: (text: string) => send("Input.insertText", { text }),
    async key(key: "ArrowLeft" | "ArrowDown" | "ArrowUp" | "Backspace" | "Enter" | "Escape" | "Tab", modifiers = 0) {
      const params = { key, code: key, windowsVirtualKeyCode: { ArrowLeft: 37, ArrowDown: 40, ArrowUp: 38,
        Backspace: 8, Enter: 13, Escape: 27, Tab: 9 }[key], modifiers };
      await send("Input.dispatchKeyEvent", { type: "keyDown", ...params, ...(key === "Enter" && { text: "\r" }) });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
    },
    /** Press or release the left mouse button at a point of the page, as a person's click does in two steps. */
    mouse: (type: "mousePressed" | "mouseReleased", x: number, y: number, clickCount = 1) =>
      send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount }),
  };
}

/** What the page shows: the branch title without its ID prefix, the highlighted branch, the URL fragment and the visible messages. */
interface Shown { title: string; current: string | null; hash: string; messages: string[] }
const shown = `({
  title: document.getElementById("title").textContent.replace(/^#\\d+ · /, ""),
  current: document.querySelector("#branch-list [aria-current] .branch-name")?.textContent ?? null,
  hash: location.hash,
  messages: [...document.querySelectorAll("#entries .card-body")].map(body => body.innerText),
})`;

/** Wait until the page shows `done`; on timeout, fail with what it showed and any script errors. */
async function waitFor(browser: Awaited<ReturnType<typeof openBrowser>>, what: string, done: (value: Shown) => boolean): Promise<Shown> {
  let last: Shown | undefined;
  try {
    return await until(async () => (last = await browser.evaluate<Shown>(shown)), done);
  } catch (error) {
    throw new Error(`The page never showed ${what}. It showed ${JSON.stringify(last)}; script errors: ${JSON.stringify(browser.errors)}`, { cause: error });
  }
}

async function say(host: AgentHost, id: string, content: string): Promise<void> {
  const conversation = (await host.conversation(id))!;
  assert.equal((await (await host.submit(conversation, { type: "input", content })).wait(ctx)).status, "done");
}

test("clicking a branch in the page's list switches to it, and back", { skip: chrome ? false : "no Chrome found; set CHROME_PATH", timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const host = await openHost(fauxConfig(dir));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.harness.close(ctx); });
  const base = `http://127.0.0.1:${api.port}`;

  await say(host, "root", "on main");
  const side = await host.fork((await host.conversation("root"))!, { title: "Side" });
  await say(host, String(side.id), "only on side");

  const browser = await openBrowser(t);
  await browser.navigate(`${base}/`);
  const main = await waitFor(browser, "the main branch", value => value.messages.length === 2);
  assert.deepEqual(main, { title: "Main", current: "Main", hash: "#1", messages: ["on main", "Faux reply: on main"] });
  const heading = `document.querySelector('header h1').innerText`;
  assert.equal(await browser.evaluate(heading), "#1 · Main");
  assert.deepEqual(await browser.evaluate(`[...document.querySelectorAll('#branch-list .branch-item')].map(b => b.innerText).sort()`),
    ["Main", "Side"]);
  await browser.key("Tab");
  assert.equal(await browser.evaluate("document.activeElement.id"), "skip-to-chat");
  await browser.key("Enter");
  assert.deepEqual(await browser.evaluate("[document.activeElement.id, location.hash]"), ["input", "#1"]);

  const clickBranch = (title: string) => browser.evaluate(`[...document.querySelectorAll("#branch-list .branch-item")]
    .find(button => button.querySelector(".branch-name").textContent === ${JSON.stringify(title)}).click()`);
  await clickBranch("Side");
  const onSide = await waitFor(browser, "the side branch after clicking it", value => value.messages.length === 4);
  assert.deepEqual(onSide, {
    title: "Side", current: "Side", hash: `#${side.id}`,
    messages: ["on main", "Faux reply: on main", "only on side", "Faux reply: only on side"],
  });
  assert.equal(await browser.evaluate(heading), `#${side.id} · Side`);

  await browser.viewport(390, 780);
  await browser.emulateTouch();
  await touchButton(browser, "#menu");
  await until(() => browser.evaluate(`document.querySelector('#menu').ariaExpanded === "true"`));
  await activate(browser, `li[data-branch="1"] button`);
  const back = await waitFor(browser, "the main branch after keyboard selection", value => value.title === "Main" && value.messages.length === 2);
  assert.deepEqual(back.messages, ["on main", "Faux reply: on main"]);
  assert.equal(await browser.evaluate(`document.activeElement.id + ':' + document.activeElement.ariaExpanded`), "menu:false");

  // Opening the page with a branch's fragment shows that branch. A fragment-only change would not reload the page.
  await browser.navigate("about:blank");
  await browser.navigate(`${base}/#${side.id}`);
  await waitFor(browser, "the branch named in the fragment", value => value.title === "Side" && value.messages.length === 4);
  const renamed = "<em>Side & friends</em>";
  await browser.evaluate(`window.prompt = () => ${JSON.stringify(renamed)}; document.querySelector('#rename').click()`);
  await waitFor(browser, "the renamed side branch", value => value.title === renamed && value.current === renamed);
  assert.deepEqual(await browser.evaluate(`[${heading}, document.title, location.hash]`),
    [`#${side.id} · ${renamed}`, `${renamed} · aipatty`, `#${side.id}`]);
  assert.deepEqual(browser.errors, []);
});

test("the fork diagram follows ancestry, keeps folds, and works in the phone drawer", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const root = (await host.conversation("root"))!;
  await say(host, "root", "Compare two walks for Saturday.");
  const fork = async (id: number, title: string) => (await host.fork((await host.conversation(String(id)))!, { title })).id;
  const parent = await fork(root.id, "Riverside route");
  const selected = await fork(parent, "Trail notes");
  const longTitle = "AnUnbrokenBranchTitleForAVeryDetailedSetOfNotesAboutPathsAndWalkingRoutes";
  const tip = await fork(selected, longTitle);
  const sibling = await fork(root.id, "Trail notes"); // Duplicate titles must not merge or determine parentage.
  const fresh = (await host.newBranch("Packing list")).id;
  const archived = await fork(root.id, "Archived plan");
  const orphan = await fork(archived, "Rain plan");
  const orphanChild = await fork(orphan, "Covered route");
  await host.archive((await host.conversation(String(archived)))!);

  // In this listing some children precede their parents, and both root and sibling order differ from creation order.
  const order = [fresh, sibling, selected, root.id, orphanChild, parent, tip, orphan];
  const api = await startApi({ ...host, async branches(options) {
    const { branches, totalCost } = await host.branches(options);
    return { totalCost, branches: branches.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) };
  } }, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const browser = await openBrowser(t);
  await browser.viewport(1000, 680);
  await browser.navigate(`http://127.0.0.1:${api.port}/#${selected}`);
  const chat = await waitFor(browser, "the nested branch from the URL", state => state.hash === `#${selected}` && state.messages.length === 2);
  assert.deepEqual(await browser.evaluate(`[...document.querySelectorAll('#branch-list li')].map(li => [
    Number(li.dataset.branch), Number(li.parentElement.closest('li')?.dataset.branch ?? 0),
  ])`), [[fresh, 0], [root.id, 0], [sibling, root.id], [parent, root.id], [selected, parent], [tip, selected], [orphan, 0], [orphanChild, orphan]]);

  const item = (id: number, control = "item") => `li[data-branch="${id}"] > .branch-row .branch-${control}`;
  const foldParent = item(parent, "toggle");
  const foldSelected = item(selected, "toggle");
  const visible = (id: number) => browser.evaluate<boolean>(`!!document.querySelector('${item(id)}').getClientRects().length`);
  const focusIs = (selector: string) => browser.evaluate<boolean>(`document.activeElement.matches(${JSON.stringify(selector)})`);
  // Hit-test just before each ring. This checks actual geometry, not only which paths are marked as selected.
  const pathTo = (ids: number[]) => until(() => browser.evaluate<boolean>(`(() => {
    const path = document.querySelector('.branch-lineage');
    const { left, top } = path.ownerSVGElement.getBoundingClientRect();
    const ends = [...document.querySelectorAll('#branch-list li')].filter(li => {
      const ring = li.querySelector(':scope > .branch-row .branch-ring').getBoundingClientRect();
      return ring.width && path.isPointInStroke(new DOMPoint(ring.left - left - 0.5, ring.top - top + ring.height / 2));
    }).map(li => Number(li.dataset.branch));
    return JSON.stringify(ends) === '${JSON.stringify(ids)}';
  })()`));
  await pathTo([parent, selected]);
  assert.deepEqual(await browser.evaluate(`(() => {
    const toggle = document.querySelector('${foldParent}');
    const group = document.getElementById(toggle.getAttribute('aria-controls'));
    const rect = toggle.getBoundingClientRect();
    return [toggle.ariaExpanded, toggle.ariaLabel, group.matches('li[data-branch="${parent}"] > ul'), rect.width, rect.height];
  })()`), ["true", "Collapse forks of Riverside route", true, 44, 44]);
  await browser.evaluate(click(foldSelected));
  assert.equal(await visible(tip), false);
  await browser.evaluate(`document.querySelector('${item(parent)}').focus()`);
  await browser.key("Tab");
  assert.equal(await focusIs(foldParent + ":focus-visible"), true);
  await browser.key("Enter");
  assert.equal(await visible(selected), false);
  assert.deepEqual(await browser.evaluate(shown), chat); // Keep current, URL and transcript, even when the current name is hidden.
  await pathTo([parent]);

  const parentGroup = await browser.evaluate(`document.querySelector('${foldParent}').getAttribute('aria-controls')`);
  await browser.viewport(1000, 325);
  const scrollTop = await browser.evaluate<number>(`(() => {
    const sidebar = document.getElementById('branches');
    sidebar.scrollTop = 30;
    return sidebar.scrollTop;
  })()`);
  assert.ok(scrollTop > 0);
  await host.rename((await host.conversation(String(fresh)))!, "Weekend packing list");
  await until(() => browser.evaluate(`document.querySelector('${item(fresh)}').innerText === 'Weekend packing list'`), Boolean, 15_000);
  assert.equal(await focusIs(foldParent), true, "metadata refresh keeps the focused control");
  assert.equal(await browser.evaluate(`document.getElementById('branches').scrollTop`), scrollTop);
  assert.equal(await visible(selected), false, "metadata refresh does not reopen a collapsed subtree");
  assert.equal(await browser.evaluate(`document.querySelector('${foldParent}').getAttribute('aria-controls')`), parentGroup);
  await browser.key("Enter");
  await pathTo([parent, selected]);
  assert.equal(await visible(tip), false, "opening an ancestor keeps the descendant's own fold");

  await browser.viewport(320, 600);
  await browser.emulateTouch();
  assert.equal(await visible(root.id), false);
  await touchButton(browser, "#menu");
  assert.equal(await focusIs(item(selected)), true);
  await pathTo([parent, selected]);
  await touchButton(browser, foldParent);
  await pathTo([parent]);
  assert.equal(await browser.evaluate(`document.querySelector('#menu').ariaExpanded`), "true");
  assert.deepEqual(await browser.evaluate(shown), chat);
  await browser.key("Escape");
  assert.equal(await focusIs('#menu[aria-expanded="false"]'), true);
  await touchButton(browser, "#menu");
  assert.equal(await focusIs(item(parent)), true, "drawer focuses the nearest visible ancestor");

  await touchButton(browser, item(fresh));
  await waitFor(browser, "the unrelated root", state => state.current === "Weekend packing list" && state.messages.length === 0);
  assert.equal(await focusIs('#menu[aria-expanded="false"]'), true);
  await browser.evaluate(`location.hash = '#${selected}'`);
  await waitFor(browser, "the revealed branch from a new fragment", state => state.hash === `#${selected}` && state.messages.length === 2);
  await touchButton(browser, "#menu");
  assert.equal(await focusIs(item(selected)), true);
  assert.equal(await visible(tip), false);
  await touchButton(browser, foldSelected);
  await pathTo([parent, selected]);
  assert.equal(await browser.evaluate(`(() => {
    const nav = document.getElementById('branches');
    const leaf = document.querySelector('${item(tip)}');
    return leaf.offsetHeight > 44 && leaf.scrollWidth <= leaf.clientWidth
      && nav.scrollWidth <= nav.clientWidth && document.documentElement.scrollWidth === innerWidth;
  })()`), true, "the phone drawer wraps long nested labels without horizontal scrolling at normal depths");
  await browser.key("Escape");

  // A same-tab link should not point at an archived branch while showing a different chat.
  await browser.evaluate(`location.hash = '#${archived}'`);
  await until(() => browser.evaluate(`location.hash === '#${selected}' && document.querySelector('#notice').textContent.includes('#${archived}')`));
  const newest = await fork(orphan, "Creek shelter");
  await browser.evaluate(`location.hash = '#${newest}'`);
  // The usual sidebar refresh discovers a fork made elsewhere; linking to it does not start another poll.
  await until(() => browser.evaluate(`location.hash === '#${newest}' && document.querySelector('${item(newest)}').ariaCurrent === 'page'`), Boolean, 15_000);

  const later = await fork(orphan, "Bridge option");
  await browser.evaluate(`location.hash = '#${later}'`);
  await until(() => browser.evaluate(`location.hash === '#${newest}' && !document.querySelector('#notice').hidden`));
  await browser.evaluate(`history.back()`);
  await until(() => browser.evaluate(`document.querySelector('#notice').hidden`));
  // Rename refreshes the list (now including the new fork), but Back has cancelled the link.
  await browser.evaluate(`window.prompt = () => 'Shelter route'; document.getElementById('rename').click()`);
  await until(() => browser.evaluate(`!!document.querySelector('${item(later)}')`));
  assert.equal(await browser.evaluate(shown + ".current"), "Shelter route");
  assert.deepEqual(browser.errors, []);
});

test("unread dots follow saved messages and the selected masthead follows the running branch", { skip: !chrome, timeout: 60_000 }, async t => {
  const finishPi = Promise.withResolvers<void>();
  const finishNotes = Promise.withResolvers<void>();
  const notesStarted = Promise.withResolvers<void>();
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage("I’ll keep each workstream in its own fork so we can pick up either one independently."),
    async () => { await finishPi.promise; return fauxAssistantMessage("The draft settings are ready to review."); },
    async () => {
      notesStarted.resolve();
      await finishNotes.promise;
      return fauxAssistantMessage("The draft release notes are ready.");
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(await fixture(t)), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { finishPi.resolve(); finishNotes.resolve(); await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}/`;
  const root = (await host.conversation("root"))!;
  await say(host, "root", "Let’s use this thread for planning, and split settings and release notes into forks.");
  const fork = async (parent: typeof root, title: string) => (await host.conversation(String((await host.fork(parent, { title })).id)))!;
  const pi = await fork(root, "Pi settings");
  const keys = await fork(pi, "Keyboard shortcuts");
  const notes = await fork(root, "Release notes");
  await keys.commit(tx => tx.appendEntry(keys.id, { kind: "fixture.progress", data: { step: 1 } }), ctx);

  const browser = await openBrowser(t);
  await browser.viewport(1040, 650);
  // Trigger the real sidebar callback on demand so the test needn't wait for several ten-second ticks.
  await browser.onNewDocument(`
    const setTimer = window.setInterval;
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 10000) window.pollBranches = callback;
      return setTimer(callback, delay, ...args);
    };
  `);
  const item = (id: number) => `li[data-branch="${id}"] > .branch-row .branch-item`;
  const select = (id: number) => browser.evaluate(`document.querySelector(${JSON.stringify(item(id))}).click()`);
  const row = (id: number) => browser.evaluate<{
    fill: string; border: string; name: string; label: string | null; current: string | null;
  }>(`(() => {
    const button = document.querySelector(${JSON.stringify(item(id))});
    const ring = getComputedStyle(button.querySelector('.branch-ring'));
    return { fill: ring.backgroundColor, border: ring.borderTopColor, name: getComputedStyle(button.querySelector('.branch-name')).color,
      label: button.ariaLabel, current: button.ariaCurrent };
  })()`);
  const masthead = () => browser.evaluate(`[document.querySelector('#title').textContent,
    ...['#title', '.wordmark', '#cost'].map(selector => getComputedStyle(document.querySelector(selector)).color)]`);
  const geometry = () => browser.evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(item(pi.id))});
    return [
      [...document.querySelectorAll('.branch-edges path')].map(path => [path.getAttribute('d'), getComputedStyle(path).stroke]),
      ...[button, button.querySelector('.branch-ring')].map(node => node.getBoundingClientRect().toJSON())
    ];
  })()`);
  const phosphor = "rgb(184, 237, 138)", chalk = "rgb(242, 246, 241)", sage = "rgb(177, 196, 180)";
  const cyan = "rgb(115, 216, 232)", clear = "rgba(0, 0, 0, 0)";
  const selectedRead = { fill: clear, border: cyan, name: chalk, label: null, current: "page" };

  await browser.navigate(base);
  await waitFor(browser, "the visible root messages", state => state.messages.length === 2);
  assert.deepEqual(await row(root.id), selectedRead);
  await select(pi.id);
  await waitFor(browser, "the inherited Pi settings transcript", state => state.hash === `#${pi.id}` && state.messages.length === 2);
  await until(() => browser.evaluate(`document.querySelector('.branch-lineage').getAttribute('d')?.startsWith('M ')`));
  await browser.evaluate("document.fonts.ready.then(() => true)");
  const originalGeometry = await geometry();
  const neutralKeys = await row(keys.id);
  assert.notEqual(neutralKeys.border, phosphor);
  assert.deepEqual(neutralKeys, { ...selectedRead, current: null, border: (await row(root.id)).border });
  assert.deepEqual(await row(root.id), neutralKeys);
  assert.deepEqual(await masthead(), [`#${pi.id} · Pi settings`, chalk, chalk, sage]);

  // Delay an idle sidebar snapshot until after the stream announces the turn.
  await browser.evaluate(`
    const fetchList = window.fetch;
    window.fetch = async (...args) => {
      window.fetch = fetchList;
      const list = await (await fetchList(...args)).json();
      await new Promise(resolve => { window.releaseBranchList = resolve; });
      return { ok: true, json: async () => list };
    };
    window.pollBranches();
  `);
  await until(() => browser.evaluate("typeof window.releaseBranchList === 'function'"));
  // An installed stream draws the saved input while hidden, but doesn't mark it as read.
  await browser.evaluate(`Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'))`);
  const piRun = await host.submit(pi, { type: "input", content: "Draft a short checklist for reviewing the Pi settings." });
  await until(() => row(pi.id), value => value.label === "Pi settings, busy, unread");
  const selectedBusy = { ...selectedRead, border: phosphor, name: phosphor, label: "Pi settings, busy" };
  await browser.evaluate("window.releaseBranchList(); new Promise(resolve => setTimeout(resolve, 0))");
  assert.deepEqual(await row(pi.id), { ...selectedBusy, label: "Pi settings, busy, unread", fill: phosphor });
  assert.deepEqual(await masthead(), [`#${pi.id} · Pi settings`, phosphor, chalk, sage]);
  assert.deepEqual(await geometry(), originalGeometry);
  await browser.evaluate(`delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'))`);
  assert.deepEqual(await row(pi.id), selectedBusy);

  const notesRun = await host.submit(notes, { type: "input", content: "Draft the release notes." });
  await notesStarted.promise;
  await browser.evaluate("window.pollBranches()");
  await until(() => row(notes.id), value => value.label === "Release notes, busy, unread");
  assert.deepEqual(await row(notes.id), { fill: phosphor, border: phosphor, name: phosphor, label: "Release notes, busy, unread", current: null });
  await select(notes.id);
  await waitFor(browser, "the already saved Release notes input", state => state.messages.at(-1) === "Draft the release notes.");
  assert.deepEqual(await row(notes.id), { ...selectedBusy, label: "Release notes, busy" });
  await select(pi.id);
  await waitFor(browser, "Pi settings again", state => state.hash === `#${pi.id}` && state.messages.length === 3);
  assert.equal((await row(notes.id)).fill, clear);
  finishNotes.resolve();
  assert.equal((await notesRun.wait(ctx)).status, "done");
  await browser.evaluate("window.pollBranches()");
  await until(() => row(notes.id), value => value.label === "Release notes, unread");
  assert.deepEqual(await row(notes.id), { fill: phosphor, border: phosphor, name: chalk, label: "Release notes, unread", current: null });
  assert.deepEqual(await row(keys.id), neutralKeys);
  assert.deepEqual(await geometry(), originalGeometry);

  await select(notes.id);
  await waitFor(browser, "the previously unread reply", state => state.messages.at(-1) === "The draft release notes are ready.");
  assert.deepEqual(await row(notes.id), selectedRead);
  assert.deepEqual(await masthead(), [`#${notes.id} · Release notes`, chalk, chalk, sage]);
  await select(pi.id);
  await until(() => row(pi.id), value => value.current === "page" && value.label === "Pi settings, busy");
  finishPi.resolve();
  assert.equal((await piRun.wait(ctx)).status, "done");
  await waitFor(browser, "the selected reply after settle", state => state.messages.at(-1) === "The draft settings are ready to review.");
  await until(() => browser.evaluate("document.querySelector('#abort').disabled"));
  assert.deepEqual(await row(pi.id), selectedRead);
  assert.deepEqual(await masthead(), [`#${pi.id} · Pi settings`, chalk, chalk, sage]);

  await browser.navigate("about:blank");
  await browser.navigate(base);
  await waitFor(browser, "Main on reload", state => state.hash === `#${root.id}` && state.messages.length === 2);
  for (const id of [pi.id, notes.id]) assert.deepEqual(await row(id), neutralKeys);
  assert.deepEqual(browser.errors, []);
});

async function fillBranchEditor(browser: Awaited<ReturnType<typeof openBrowser>>, heading: string, title: string, role = "") {
  assert.deepEqual(await browser.evaluate(`[
    document.querySelector('#branch-editor').matches(':modal'),
    document.querySelector('#branch-editor-heading').textContent,
    document.activeElement.id,
    document.querySelector('#branch-editor-role').value,
  ]`), [true, heading, "branch-editor-title", ""]);
  await browser.type(title);
  if (role) {
    await browser.key("Tab");
    assert.equal(await browser.evaluate("document.activeElement.id"), "branch-editor-role");
    await browser.type(role);
  }
}

test("a legacy fork prompt is saved Assistant prose, but identical browser input is User", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  const title = "Sample review";
  const content = "Review the **sample** notes.";
  const created = await host.fork((await host.conversation("root"))!, { title });
  const branch = (await host.conversation(String(created.id)))!;
  // The current fork tool delivers a peer message. Seed the older saved entry kind explicitly.
  const seed = await (await branch.submit({ type: "input", content, entry: { kind: forkPromptEntryKind } }, ctx)).wait(ctx);
  assert.equal(seed.status, "done");

  const browser = await openBrowser(t);
  await browser.navigate(`${base}/#${branch.id}`);
  const reply = "Faux reply: Review the sample notes.";
  await waitFor(browser, "the first fork reply", state => state.title === title && state.messages.at(-1) === reply);
  // A browser can supply identical content, but extra author fields must not influence the saved attribution.
  const body = JSON.stringify({ content, role: "assistant", entry: { kind: forkPromptEntryKind } });
  assert.equal(await browser.evaluate(`fetch('/api/conversations/${branch.id}/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(body)},
  }).then(response => response.status)`), 202);
  await waitFor(browser, "both fork replies", state => state.messages.filter(text => text === reply).length === 2);
  const [prompt, answer, user, secondAnswer] = await browser.evaluate<{
    key: string; label: string; classes: string; colors: string[]; strong: string;
  }[]>(`[...document.querySelectorAll('#entries .entry:not(.inherited)')].map(card => {
    const role = card.querySelector('.role');
    const style = getComputedStyle(card);
    return { key: card.dataset.key, label: role.textContent, classes: card.className,
      colors: [style.borderInlineStartColor, style.backgroundColor, getComputedStyle(role).backgroundColor],
      strong: card.querySelector('.card-body strong')?.textContent };
  })`);
  assert.equal(prompt.key, `${seed.entry}:0`);
  assert.equal(prompt.label, `Assistant · ${seed.entry}`);
  assert.equal(prompt.strong, "sample");
  assert.equal(answer.classes, "entry prose assistant");
  assert.match(answer.label, /^Assistant · \d+$/);
  assert.equal(prompt.classes, answer.classes);
  assert.deepEqual(prompt.colors, answer.colors);
  assert.equal(user.classes, "entry prose user");
  assert.match(user.label, /^User · \d+$/);
  assert.equal(user.strong, prompt.strong);
  assert.notDeepEqual(user.colors, prompt.colors);
  assert.equal(secondAnswer.classes, answer.classes);

  await browser.evaluate(`window.prompt = () => 'sample'; document.querySelector('#search').click()`);
  const search = await until(() => browser.evaluate<string>("document.querySelector('#notice').textContent"), text => text.includes(content));
  assert.ok(search.split("\n").includes(`[${seed.entry}] Assistant: ${content}`));
  assert.ok(search.split("\n").includes(`[${user.key.split(":")[0]}] user: ${content}`));

  const forkHere = `#entries [data-key="${prompt.key}"] button[data-action="fork"]`;
  await assertIconButtons(browser, forkHere, ["Fork here"]);
  await browser.evaluate(click(forkHere));
  await fillBranchEditor(browser, "Fork branch", "Inherited sample");
  await browser.key("Enter");
  await waitFor(browser, "the fork from the first prompt", state =>
    state.title === "Inherited sample" && state.messages.at(-1) === "Review the sample notes.");
  const marker = `#entries .prose.assistant.inherited[data-key="${prompt.key}"] .inherited-marker:not([hidden])`;
  assert.equal(await browser.evaluate(`!!document.querySelector(${JSON.stringify(marker)})`), true);
  assert.deepEqual(browser.errors, []);
});

test("toolbar New starts blank, Fork here keeps history, and Archive works while busy", { skip: !chrome, timeout: 60_000 }, async t => {
  const faux = fauxProvider();
  const settle = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  faux.setResponses([fauxAssistantMessage("original answer"), async () => {
    await settle.promise;
    return fauxAssistantMessage("finished before archiving");
  }, async () => {
    await gate.promise;
    return fauxAssistantMessage("finished while archived");
  }]);
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(await fixture(t)), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { settle.resolve(); gate.resolve(); await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  const root = (await host.conversation("root"))!;
  await host.rename(root, "Home");
  await say(host, "root", "original message");
  await root.commit(tx => tx.appendEntry(root.id, { kind: "test", model: [
    { role: "user", content: "A later entry that should not appear in the fork.", timestamp: Date.now() },
  ] }), ctx);

  const browser = await openBrowser(t);
  await browser.navigate(base);
  const home = await waitFor(browser, "the renamed root", state => state.title === "Home" && state.messages.length === 3);
  assert.equal(await browser.evaluate(`document.querySelector('#archive').hidden`), true);
  assert.ok(!(await browser.evaluate<string[]>(`[...document.querySelectorAll('#controls button')].map(b => b.textContent)`)).includes("Fork"));
  assert.equal(await browser.evaluate(`document.querySelector('#new').textContent`), "New");
  const forkHere = '#entries .assistant button[data-action="fork"]';
  await assertIconButtons(browser, forkHere, ["Fork here"]);
  await browser.evaluate(`document.querySelector('#entries .user button').focus()`);
  await browser.key("Tab");
  assert.equal(await browser.evaluate(`(() => {
    const focused = document.activeElement;
    return focused.matches(${JSON.stringify(forkHere)} + ':focus-visible') && getComputedStyle(focused).outlineStyle === 'solid';
  })()`), true);
  await browser.key("Enter");
  await fillBranchEditor(browser, "Fork branch", "Main");
  await browser.key("Enter");
  const side = await waitFor(browser, "the fork at the selected entry", state => state.current === "Main" && state.messages.length === 2);
  assert.deepEqual(side.messages, home.messages.slice(0, 2));
  assert.equal(await browser.evaluate(`document.querySelectorAll('#entries .inherited-marker:not([hidden])').length`), 2);
  const id = side.hash.slice(1);
  const branch = (await host.conversation(id))!;
  const item = `document.querySelector('li[data-branch="${id}"] button')`;
  const row = () => browser.evaluate<{
    text: string; tooltip: string; label: string | null; current: string | null; nameColor: string;
    buttonColor: string; edge: string; evenBorder: boolean; ring: string;
  }>(`(() => {
    const button = ${item};
    const style = getComputedStyle(button);
    return { text: button.innerText, tooltip: button.title, label: button.ariaLabel, current: button.ariaCurrent,
      nameColor: getComputedStyle(button.querySelector('.branch-name')).color, buttonColor: style.color,
      edge: style.borderInlineStartColor, evenBorder: style.borderInlineStartWidth === style.borderInlineEndWidth,
      ring: getComputedStyle(button.querySelector('.branch-ring')).borderTopColor };
  })()`);
  const chalk = "rgb(242, 246, 241)";
  const cyan = "rgb(115, 216, 232)";
  const phosphor = "rgb(184, 237, 138)";
  const transparent = "rgba(0, 0, 0, 0)";
  const lineage = `document.querySelector('.branch-lineage')`;
  const idle = { text: "Main", tooltip: "", label: null, current: "page", nameColor: chalk, buttonColor: chalk,
    edge: transparent, evenBorder: true, ring: cyan };
  assert.deepEqual(await row(), idle);
  await until(() => browser.evaluate(`${lineage}.getAttribute('d')?.startsWith('M ')`));
  const path = await browser.evaluate(`${lineage}.getAttribute('d')`);
  assert.equal(await browser.evaluate(`getComputedStyle(${lineage}).stroke`), cyan);
  assert.equal(await browser.evaluate(`getComputedStyle(document.querySelector('#send')).backgroundColor`), cyan);

  const first = await host.submit(branch, { type: "input", content: "start working" });
  await until(() => browser.evaluate(`!document.querySelector('#abort').disabled`));
  const running = { ...idle, label: "Main, busy", nameColor: phosphor, ring: phosphor };
  assert.deepEqual(await row(), running);
  assert.deepEqual(await browser.evaluate(`[${lineage}.getAttribute('d'), getComputedStyle(${lineage}).stroke]`), [path, cyan]);

  await browser.evaluate(click("#new"));
  await fillBranchEditor(browser, "New branch", "Fresh");
  await browser.key("Enter");
  const fresh = await waitFor(browser, "a blank branch", state => state.current === "Fresh" && state.messages.length === 0);
  const mutedRing = await browser.evaluate(`getComputedStyle(document.querySelector('li[data-branch="1"] .branch-ring')).borderTopColor`);
  assert.deepEqual(await row(), { ...running, current: null, ring: mutedRing });
  assert.deepEqual(await browser.evaluate(`(() => {
    const ring = document.querySelector('#branch-list [aria-current] .branch-ring');
    return [getComputedStyle(ring).borderTopColor, getComputedStyle(ring, '::after').content];
  })()`), [cyan, '""']);
  await until(() => browser.evaluate(`${lineage}.getAttribute('d') === ''`));
  await browser.evaluate(`${item}.click()`);
  await until(() => browser.evaluate(`!document.querySelector('#abort').disabled && location.hash === '#${id}'`));

  settle.resolve();
  assert.equal((await first.wait(ctx)).status, "done");
  await until(() => browser.evaluate(`document.querySelector('#abort').disabled && ${item}.ariaLabel === null`));
  assert.deepEqual(await row(), idle);

  const active = await host.submit(branch, { type: "input", content: "keep working" });
  await until(() => browser.evaluate(`!document.querySelector('#abort').disabled`));
  assert.equal(await browser.evaluate(`document.querySelector('#archive').matches(':not([hidden]):enabled')`), true);
  const confirmation = await browser.evaluate<string>(`
    window.confirm = text => { window.confirmation = text; return true; };
    document.querySelector('#archive').click(); window.confirmation;
  `);
  assert.ok(confirmation.includes(`“Main” (#${id})`));
  assert.match(confirmation, /removed from the sidebar.*history and forks will be kept/);
  await waitFor(browser, "back on Main", state => state.current === "Home" && state.hash === home.hash && state.messages.length === 3);
  await until(() => browser.evaluate(`!${item}`));
  gate.resolve();
  assert.equal((await active.wait(ctx)).status, "done");

  await browser.navigate("about:blank");
  await browser.navigate(`${base}/${side.hash}`);
  await waitFor(browser, "Main after opening an archived branch URL", state => state.current === "Home" && state.hash === home.hash);
  const freshId = fresh.hash.slice(1);
  await browser.evaluate(`document.querySelector('li[data-branch="${freshId}"] button').click()`);
  await waitFor(browser, "Fresh selected again", state => state.hash === fresh.hash);
  await browser.evaluate(`document.querySelector('#input').value = 'unsent draft'`);
  // Archiving in another client also falls back after the page's existing sidebar refresh.
  assert.equal((await fetch(`${base}/api/conversations/${freshId}/archive`, { method: "POST" })).status, 200);
  await until(() => browser.evaluate(`location.hash === '${home.hash}'`), Boolean, 15_000);
  assert.equal(await browser.evaluate(`document.querySelector('#input').value`), "unsent draft");
  assert.match(await browser.evaluate<string>(`document.querySelector('#notice:not([hidden])').textContent`), /draft was kept.*root branch/);
  assert.deepEqual(browser.errors, []);
});

test("phone branch roles are literal snapshots and peer links navigate by exact branch ID", { skip: !chrome, timeout: 60_000 }, async t => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(await fixture(t)), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  const recipient = (await host.conversation("root"))!;
  const role = "R&D <b> café・雪";
  const revised = "Plan — café + 雪";
  const deliveries = [
    ["Share the pea notes.", "Garden note: sow the peas."],
    ["Share the bean notes.", "Garden note: label the beans."],
    ["Share the tray notes.", "Garden note: move the trays."],
    ["Share the seed notes.", "Garden note: count the seeds."],
  ] as const;
  const respond: FauxResponseFactory = ({ messages }) => {
    const last = messages.at(-1)!;
    const delivery = last.role === "user" && deliveries.find(([request]) => request === messageText(last));
    if (delivery) return fauxAssistantMessage(fauxToolCall("send_to_branch", { branch: recipient.id, message: delivery[1] }), { stopReason: "toolUse" });
    if (last.role === "toolResult") return fauxAssistantMessage(messageText(last));
    return fauxAssistantMessage("Ready for the sample garden.");
  };
  faux.setResponses(Array.from({ length: 20 }, () => respond));
  await host.setRole(recipient, "Coordinator");
  await say(host, "root", "Collect the garden notes here.");

  const browser = await openBrowser(t);
  await browser.viewport(390, 844);
  await browser.emulateTouch();
  const touch = (selector: string) => touchButton(browser, selector);
  const screenshot = async (name: string) => {
    if (!process.env.BRANCH_ROLE_SCREENSHOTS) return;
    const path = join(process.env.BRANCH_ROLE_SCREENSHOTS, name);
    await browser.evaluate("document.fonts.ready.then(() => true)");
    await browser.screenshot(path);
    t.diagnostic(`Captured ${path}`);
  };
  const main = `#${recipient.id}`;
  const on = (hash: string, title: string, message?: string) => waitFor(browser, `${title} at ${hash}`, state =>
    state.hash === hash && state.current === title && (!message || state.messages.includes(message)));
  await browser.navigate(base);
  await on(main, "Main", "Collect the garden notes here.");
  const newBranch = async (title: string) => {
    await touch("#new");
    await fillBranchEditor(browser, "New branch", title, role);
    await touch("#branch-editor-save");
    const state = await waitFor(browser, `blank ${title}`, state => state.current === title && state.messages.length === 0);
    const id = Number(state.hash.slice(1));
    const info = (await host.branches()).branches.find(branch => branch.id === id)!;
    assert.deepEqual([info.role, info.parent], [role, null]);
    const branch = (await host.conversation(String(id)))!;
    assert.equal((await branch.entries({}, 10, undefined, ctx)).items.length, 0);
    return id;
  };
  const first = await newBranch("Pea notes");
  const second = await newBranch("Bean notes");
  assert.notEqual(first, second);
  const sources = [first, second, first, first];
  const deliver = async (index: number) => {
    await say(host, String(sources[index]), deliveries[index][0]);
    await recipient.waitForIdle(ctx);
  };
  await deliver(0);
  await deliver(1);
  await touch("#menu");
  await touch(`li[data-branch="${recipient.id}"] > .branch-row .branch-item`);
  const peerLinks = "#entries a.role.source-branch";
  const linkDetails = (selector: string) => browser.evaluate<[string, string, string | null, number][]>(`
    [...document.querySelectorAll(${JSON.stringify(selector)})].map(a => [a.textContent, a.getAttribute('href'), a.getAttribute('target'), a.childElementCount])
  `);
  const sourceLabel = (index: number, snapshot?: string) => snapshot
    ? `Assistant#${snapshot} (branch ${sources[index]})` : `Assistant#${sources[index]}`;
  const peer = (index: number) => `${peerLinks}[href="#${sources[index]}"]`;
  const cardKeys = () => browser.evaluate<string[]>(`[...document.querySelectorAll(${JSON.stringify(peerLinks)})]
    .map(a => a.closest('.entry').dataset.key.split(':')[0])`);
  const checkPeers = async (snapshots: (string | undefined)[]) => {
    const ids = await cardKeys();
    assert.deepEqual(await linkDetails(peerLinks), snapshots.map((snapshot, i) =>
      [`${sourceLabel(i, snapshot)} · ${ids[i]}`, `#${sources[i]}`, null, 0]));
    assert.deepEqual(await browser.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(peerLinks)}), a =>
      a.closest('.entry.assistant').querySelector('.card-body').innerText)`), deliveries.slice(0, snapshots.length).map(([, body]) => body));
    return ids;
  };
  await waitFor(browser, "Main's two peer notes and replies", state =>
    state.hash === main && state.messages.length === 6 && state.messages.at(-1) === "Ready for the sample garden.");
  const initialIds = await checkPeers([role, role]);
  await screenshot("branch-peer-transcript-phone.png");

  // A normal fragment link changes the selected transcript without a reload or new tab. Back returns to the recipient.
  await browser.evaluate("window.branchLinkTest = true");
  const back = async () => {
    await browser.evaluate("history.back()");
    await on(main, "Main", deliveries[1][1]);
    assert.deepEqual(await browser.tabs(), [`${base}/${main}`]);
    assert.equal(await browser.evaluate("window.branchLinkTest"), true);
  };
  await touch(peer(0));
  await on(`#${first}`, "Pea notes", deliveries[0][0]);
  assert.deepEqual(await cardKeys(), []);
  assert.deepEqual(await browser.tabs(), [`${base}/#${first}`]);
  await back();
  await browser.evaluate("window.prompt = () => 'Garden note:'");
  await touch("#search");
  const results = "#notice a.source-branch";
  const found = await until(() => linkDetails(results), links => links.length === 2);
  assert.deepEqual(found, [1, 0].map(i => [sourceLabel(i, role), `#${sources[i]}`, null, 0]));
  await activate(browser, `${results}[href="#${second}"]`);
  await on(`#${second}`, "Bean notes", deliveries[1][0]);
  assert.deepEqual(await cardKeys(), []);
  assert.deepEqual(await browser.tabs(), [`${base}/#${second}`]);
  await back();

  const editRole = async (value: string) => {
    await touch("#branch-more");
    await browser.key("Tab");
    assert.equal(await browser.evaluate("document.activeElement.id"), "edit-role");
    await browser.key("Enter");
    assert.deepEqual(await browser.evaluate(`(() => {
      const dialog = document.querySelector('#branch-editor');
      const field = document.querySelector('#branch-editor-role');
      return [dialog.matches(':modal'), document.getElementById(dialog.getAttribute('aria-labelledby')).textContent,
        document.activeElement.id, field.labels[0].innerText, field.value,
        document.getElementById(field.getAttribute('aria-describedby')).textContent.includes('Leave blank for no role.')];
    })()`), [true, "Edit branch role", "branch-editor-role", "Role (optional)", value, true]);
  };
  const saveRole = async (value: string) => {
    await browser.evaluate("document.querySelector('#branch-editor-role').select()");
    if (value) await browser.type(value);
    else await browser.key("Backspace");
    await browser.key("Enter");
    await until(() => browser.evaluate("!document.querySelector('#branch-editor').open"));
    assert.equal(await browser.evaluate("document.activeElement.id"), "branch-more");
    assert.equal((await host.branches()).branches.find(branch => branch.id === first)?.role, value || undefined);
  };
  await touch(peer(0));
  await on(`#${first}`, "Pea notes", deliveries[0][0]);
  await editRole(role);
  await screenshot("branch-role-editor-phone.png");
  await saveRole(revised);
  await deliver(2);
  await back();
  await on(main, "Main", deliveries[2][1]);
  await checkPeers([role, role, revised]);
  await touch(peer(0));
  await on(`#${first}`, "Pea notes", deliveries[2][0]);
  await editRole(revised);
  await saveRole("");
  await deliver(3);
  await back();
  await on(main, "Main", deliveries[3][1]);
  const finalIds = await checkPeers([role, role, revised, undefined]);
  assert.deepEqual(finalIds.slice(0, 2), initialIds);

  // Supplying trusted-looking fields on the browser's normal message route cannot turn User into a peer.
  const body = deliveries[0][1];
  const forged = { content: body, role: "assistant", entry: { kind: peerEntryKind, data: { sourceBranch: first, sourceRole: role, body } } };
  assert.equal(await browser.evaluate(`fetch('/api/conversations/${recipient.id}/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(forged))},
  }).then(response => response.status)`), 202);
  await waitFor(browser, "both copies of the garden note", state => state.messages.filter(message => message === body).length === 2);
  const [label, id, tag, text] = await browser.evaluate<string[]>(`(() => {
    const card = [...document.querySelectorAll('#entries .entry.prose.user')].at(-1);
    const role = card.querySelector('.role');
    return [role.textContent, card.dataset.key.split(':')[0], role.tagName, card.querySelector('.card-body').innerText];
  })()`);
  assert.deepEqual([label, tag, text], [`User · ${id}`, "SPAN", body]);
  assert.equal((await cardKeys()).length, 4);

  await touch(`#entries [data-key="${initialIds[0]}:0"] button[data-action="fork"]`);
  await fillBranchEditor(browser, "Fork branch", "Garden follow-up");
  await touch("#branch-editor-save");
  const child = await waitFor(browser, "the fork through the first peer note", state =>
    state.current === "Garden follow-up" && state.messages.at(-1) === body);
  assert.deepEqual(await linkDetails("#entries .entry.inherited a.role.source-branch"),
    [[`${sourceLabel(0, role)} · ${initialIds[0]}`, `#${first}`, null, 0]]);
  assert.equal(await browser.evaluate(
    `!document.querySelector('#entries [data-key="${initialIds[0]}:0"] .inherited-marker').hidden`), true);
  await editRole(""); // Forked history keeps the old attribution, not Main's Coordinator role.
  await browser.key("Escape");
  assert.equal(await browser.evaluate("document.querySelector('#branch-editor').open"), false);
  assert.equal(await browser.evaluate("location.hash"), child.hash);
  await host.archive((await host.conversation(String(first)))!);
  await browser.navigate("about:blank");
  await browser.navigate(`${base}/${child.hash}`);
  await on(child.hash, "Garden follow-up", body);
  await touch(peer(0));
  const archived = await until(() => browser.evaluate<string>("document.querySelector('#notice').textContent"),
    text => text.includes("is archived"), 15_000);
  assert.ok(archived.includes(`aipatty branches read ${first}`));
  assert.equal(await browser.evaluate("location.hash"), child.hash);

  // A direct URL (including from a separately opened tab) shows the same guidance on startup.
  const sourceUrl = await browser.evaluate<string>(`document.querySelector(${JSON.stringify(peer(0))}).href`);
  await browser.navigate("about:blank");
  await browser.navigate(sourceUrl);
  await on(main, "Main", "Collect the garden notes here.");
  assert.equal(await until(() => browser.evaluate<string>("document.querySelector('#notice').textContent"),
    text => text.includes("is archived")), archived);

  // Simulate a lost response after the synthetic server receives the write: the modal must become dismissible,
  // and it must not suggest blindly creating a second branch. Speed up only the branch dialog's request deadline.
  await browser.evaluate(`window.realDeadline = AbortSignal.timeout;
    AbortSignal.timeout = ms => window.realDeadline(ms === 8000 ? 150 : ms);
    window.realFetch = window.fetch;
    window.fetch = (url, options) => {
      if (url !== '/api/branches' || options?.method !== 'POST') return window.realFetch(url, options);
      void window.realFetch(url, { ...options, signal: undefined });
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
    };`);
  try {
    await touch("#new");
    await fillBranchEditor(browser, "New branch", "Lost response fixture");
    await touch("#branch-editor-save");
    const failure = await until(() => browser.evaluate<string>("document.querySelector('#branch-editor-status').textContent"));
    assert.match(failure, /request timed out.*Check the branch list before retrying; the branch may already exist/);
    assert.equal(await browser.evaluate("document.querySelector('#branch-editor-cancel').disabled"), false);
    await browser.key("Escape");
    assert.equal(await browser.evaluate("document.querySelector('#branch-editor').open"), false);
    assert.equal(await browser.evaluate("document.activeElement.id"), "new");
    const createdDespiteTimeout = await until(async () => (await host.branches()).branches.filter(info => info.title === "Lost response fixture"),
      matches => matches.length > 0);
    assert.equal(createdDespiteTimeout.length, 1);
  } finally {
    await browser.evaluate("AbortSignal.timeout = window.realDeadline; window.fetch = window.realFetch;");
  }
  assert.deepEqual(browser.errors, []);
  t.diagnostic(`Checked ${finalIds.length} peer cards, ${found.length} search links, one User card, one inherited peer card, and archived-source guidance.`);
});

test("delegated tasks update in an on-demand branch dialog without polling or starting a parent turn", { skip: !chrome, timeout: 60_000 }, async t => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(await fixture(t)), { models });
  const api = await startApi(host, health, 0, { tailscaleOrigin: "https://assistant.invalid" });
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  const browser = await openBrowser(t);
  const requested = await browser.watchRequests();
  await browser.viewport(360, 520);
  await browser.emulateTouch();
  await browser.onNewDocument(`window.chatStreams = [];
    window.WebSocket = class extends WebSocket {
      constructor(...args) { super(...args); window.chatStreams.push(this); }
    };`);
  const parent = (await host.conversation("root"))!;
  const history = Array.from({ length: 60 }, (_, i) => `Sample note ${i + 1}`).join("\n");
  await parent.commit(tx => tx.appendEntry(parent.id, { kind: "test", model: [fauxAssistantMessage(history)] }), ctx);
  const delegate = await host.newBranch("Research desk");
  const release = Promise.withResolvers<void>();
  const assignment = "Read sample notes";
  let turns = 0;
  const research: FauxResponseFactory = async ({ messages }, options) => {
    turns++;
    const last = messages.at(-1)!;
    if (last.role !== "user") return fauxAssistantMessage("Research ended.");
    await awaitWithContext(release.promise, { ...ctx, abortSignal: options?.signal });
    const id = JSON.parse(messageText(last).split("\n")[1]).delegationId;
    return fauxAssistantMessage(fauxToolCall("report_delegation", { id, result: { status: "completed",
      summary: "Literal <b>result</b>\n" + history, links: ["https://example.invalid/artifact", "https://assistant.invalid/api/pi-runs",
        "https://assistant.invalid:8443/other-app/", `/pages/${"a".repeat(32)}/`],
      remaining: ["One open question"] } }), { stopReason: "toolUse" });
  };
  faux.setResponses([research, research]);
  await browser.navigate(base);
  const initial = await waitFor(browser, "the scrollable parent transcript", state => state.messages.length === 1);
  const dialog = "document.querySelector('#delegations-dialog')";
  const selector = "#delegation-tasks > li";
  const destination = `${selector} a.source-branch`;
  const count = () => browser.evaluate<string>("document.querySelector('#delegation-count').textContent");
  const focus = () => browser.evaluate<string>("document.activeElement.id");
  const assertClosed = async () => assert.deepEqual(await browser.evaluate(`[${dialog}.open,
    document.querySelector('#branch-more-actions').hidden]`), [false, true]);
  const openTasks = async () => {
    await touchButton(browser, "#branch-more");
    await touchButton(browser, "#show-delegations");
    assert.deepEqual(await browser.evaluate(`[${dialog}.matches(':modal'),
      document.getElementById(${dialog}.getAttribute('aria-labelledby')).textContent,
      document.querySelector('#branch-more-actions').hidden, document.activeElement.id]`),
    [true, "Delegated tasks", true, "delegations-close"]);
  };
  await assertClosed();
  assert.equal(await browser.evaluate("document.querySelector('#delegations') === null"), true);
  await activate(browser, "#branch-more"); // Keyboard opening reaches the new action via the existing menu.
  await browser.key("Tab");
  await browser.key("Tab");
  assert.equal(await focus(), "show-delegations");
  assert.ok(await browser.evaluate("document.activeElement.getBoundingClientRect().height >= 44"));
  await browser.key("Enter");
  assert.equal(await browser.evaluate(`${dialog}.matches(':modal')`), true);
  assert.equal(await count(), "No delegated tasks in this branch.");
  await browser.key("Escape");
  await assertClosed();
  assert.equal(await focus(), "branch-more");

  const chatPlace = () => browser.evaluate<number[]>(`(() => {
    const box = document.querySelector('#transcript');
    return [box.getBoundingClientRect().top - document.querySelector('#controls').getBoundingClientRect().bottom,
      box.clientHeight, box.scrollHeight, box.scrollTop];
  })()`);
  await browser.evaluate(`document.querySelector('#input').focus({ preventScroll: true });
    document.querySelector('#transcript').scrollTop = 100;`);
  const before = await chatPlace();
  assert.equal(before[0], 0, "the transcript starts just below the controls");
  assert.equal(before[3], 100, "the parent is reading above the bottom");
  assert.ok(before[2] - before[1] > before[3]);
  const post = async () => {
    const response = await fetch(base + "/api/conversations/root/delegations", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch: delegate.id, message: assignment, requestId: "00000000-0000-4000-8000-000000000001" }) });
    assert.equal(response.status, 201);
    return response.json() as Promise<Delegation>;
  };
  const first = await post();
  assert.equal(first.status, "running");
  await until(count, text => text === "1 active · 0 recent outcomes");
  await assertClosed();
  assert.deepEqual(await chatPlace(), before, "receiving tasks with the dialog closed does not resize or scroll chat");
  assert.equal(await focus(), "input");

  await openTasks();
  assert.equal(await browser.evaluate(`document.querySelector('#delegation-branch').textContent`), `Branch ${initial.hash} · ${initial.title}`);
  assert.ok(await browser.evaluate(`['#delegations-close', '${destination}', '${selector} button'].every(s =>
    document.querySelector(s).getBoundingClientRect().height >= 44)`), "the phone dialog has full-size controls");
  assert.equal(await browser.evaluate(`document.querySelector('${selector} p').textContent`), assignment);
  assert.equal(await browser.evaluate(`document.querySelector('${selector} strong').textContent`), "Running · ");
  await browser.evaluate("window.confirm = text => { window.cancelWarning = text; return false; };");
  await touchButton(browser, `${selector} button`);
  assert.equal(await browser.evaluate("window.cancelWarning"), "Cancel tracking this task? This does not stop work in the delegate branch.");
  await browser.evaluate(`window.runningCard = document.querySelector('${selector}');
    document.querySelector('${destination}').focus({ preventScroll: true });
    window.chatStreams[0].close();`);
  await until(() => browser.evaluate("window.chatStreams[1]?.readyState === WebSocket.OPEN"));
  assert.equal(await count(), "1 active · 0 recent outcomes", "a same-branch reconnect retains the last-known tasks");
  release.resolve();
  const finished = await until(() => browser.evaluate<string>(`document.querySelector('${selector}')?.textContent`), text => text?.includes("Completed"));
  assert.match(finished, /Literal <b>result<\/b>.*One open question/s);
  assert.ok(await browser.evaluate(`${dialog}.getBoundingClientRect().height <= innerHeight - 24
    && ${dialog}.scrollHeight > ${dialog}.clientHeight`), "long results scroll inside the bounded dialog");
  assert.equal(await browser.evaluate(`window.runningCard === document.querySelector('${selector}')`), true);
  assert.equal(await browser.evaluate(`document.activeElement === document.querySelector('${destination}')`), true);
  assert.equal(await count(), "0 active · 1 recent outcomes");
  assert.deepEqual(await browser.evaluate(`Array.from(document.querySelectorAll('${selector} a[target]'), link => link.href)`),
    ["https://example.invalid/artifact", `${base}/pages/${"a".repeat(32)}/`]);
  assert.equal(await browser.evaluate(`document.querySelector('${destination}').getAttribute('href')`), `#${delegate.id}`);
  assert.equal(await browser.evaluate(`document.querySelectorAll('${selector} b, ${selector} button').length`), 0);
  assert.deepEqual(await browser.evaluate(shown), initial, "the parent transcript did not gain a result or turn");
  assert.equal((await post()).id, first.id, "retrying the API admission does not start another turn");
  assert.equal(await browser.evaluate(`document.querySelectorAll('${selector}').length`), 1);
  await touchButton(browser, "#delegations-close");
  await assertClosed();
  assert.equal(await focus(), "branch-more");
  assert.deepEqual(await chatPlace(), before);

  await openTasks();
  await touchButton(browser, destination);
  const destHash = `#${delegate.id}`;
  await waitFor(browser, "the delegate transcript", state => state.hash === destHash && state.messages.at(-1) === "Research ended.");
  await assertClosed();
  const late = JSON.stringify({ type: "delegations", tasks: [first] });
  await browser.evaluate(`window.chatStreams[1].dispatchEvent(new MessageEvent('message', { data: ${JSON.stringify(late)} }));`);
  assert.equal(await count(), "No delegated tasks in this branch.", "an old parent frame cannot populate the delegate's dialog");
  assert.equal(await browser.evaluate(`document.querySelectorAll('${selector}').length`), 0);
  assert.deepEqual(await browser.tabs(), [`${base}/${destHash}`]);
  await browser.evaluate("history.back()");
  await waitFor(browser, "the parent after Back", state => state.hash === initial.hash && state.title === initial.title);
  await until(count, text => text === "0 active · 1 recent outcomes");
  await assertClosed();
  await openTasks();
  await browser.evaluate(`location.hash = '${destHash}'`); // A route change, not a click inside the dialog.
  await waitFor(browser, "the delegate after a fragment change", state => state.hash === destHash && state.title === "Research desk");
  await assertClosed();
  assert.equal(await count(), "No delegated tasks in this branch.");
  assert.ok(!requested.some(url => url.includes("/delegations") || url.includes(`/api/conversations/${delegate.id}?`)), "the page receives status over its own stream");
  assert.equal(turns, 2);
  assert.deepEqual(browser.errors, []);
});

async function assertBranding(browser: Awaited<ReturnType<typeof openBrowser>>, name: string, title: string) {
  const [productName, documentTitle, header] = await browser.evaluate<[string, string, string]>(`[
    document.querySelector('header .product-name').textContent, document.title,
    document.querySelector('header').textContent,
  ]`);
  assert.equal(productName, name);
  assert.equal(documentTitle, title);
  assert.doesNotMatch(header, /@tLarge Labs/i);
}

test("phone controls fit with long model and cost labels and leave room for chat in landscape", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const title = "Training with a long branch title that should be truncated on narrow phones";
  const side = await host.newBranch(title);
  await host.appCommand((await host.conversation(String(side.id)))!, { connect: true, args: ["gym"] });

  const browser = await openBrowser(t);
  await browser.navigate(`http://127.0.0.1:${api.port}/#${side.id}`);
  await until(() => browser.evaluate(`!document.querySelector('#card-header').hidden`));
  // The short Faux option would fit even with the desktop cap.
  await browser.evaluate(`document.fonts.ready.then(() => {
    document.querySelector('#model').add(new Option(
      'an-especially-long-model-identifier-2026-11-26 (faux)', 'faux/long', false, true));
    document.querySelector('#cost').textContent = '$129.77 / $1234.56';
  })`);

  for (const width of [320, 375, 390]) {
    await browser.viewport(width, 600);
    const layouts = await browser.evaluate<[string, boolean][]>(`(() => {
      const model = document.querySelector('#model');
      const thinking = document.querySelector('#thinking');
      model.value = 'faux/long';
      return [...thinking.options].map(({ value }) => {
        thinking.value = value;
        const modelBox = model.getBoundingClientRect();
        const thinkingBox = thinking.getBoundingClientRect();
        const sameRow = modelBox.right < thinkingBox.left && modelBox.top < thinkingBox.bottom && thinkingBox.top < modelBox.bottom;
        return [value, sameRow];
      });
    })()`);
    assert.deepEqual(layouts.map(([level]) => level), ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    for (const [level, sameRow] of layouts) assert.ok(sameRow, `Thinking (${level}) should fit beside Model at ${width}px`);
    assert.equal(await browser.evaluate(`(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('.wordmark'));
      const heading = document.querySelector('#title');
      return range.getBoundingClientRect().right <= box('.pages-link').left
        && box('#title').right <= box('#cost').left
        && heading.scrollWidth > heading.clientWidth && getComputedStyle(heading).textOverflow === 'ellipsis'
        && document.documentElement.scrollWidth === innerWidth;
    })()`), true, `branding and costs fit, and the long title truncates at ${width}px`);
  }
  await assertBranding(browser, "aipatty", `${title} · aipatty`);

  await browser.viewport(320, 400);
  await browser.emulateTouch();
  const composerLayout = () => browser.evaluate<{ height: number; bottom: number; readingHeight: number }>(`(() => {
    const { height, bottom } = document.querySelector('#input').getBoundingClientRect();
    const transcript = document.querySelector('#transcript');
    const { paddingTop, paddingBottom } = getComputedStyle(transcript);
    return { height, bottom, readingHeight: transcript.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom) };
  })()`);
  const compact = await composerLayout();
  await touchButton(browser, "#expand");
  const expanded = await composerLayout();
  assert.ok(expanded.height >= compact.height + 16 && expanded.bottom === compact.bottom && expanded.readingHeight >= 24,
    `even with the app header, the draft grows upward and leaves transcript space: ${JSON.stringify({ compact, expanded })}`);
  await touchButton(browser, "#expand");

  await browser.viewport(568, 320);
  const landscape = await browser.evaluate<{ model: DOMRect; archive: DOMRect; log: DOMRect }>(`(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    return { model: box('#model'), archive: box('#archive'), log: box('#transcript') };
  })()`);
  assert.ok(landscape.model.top === landscape.archive.top && landscape.archive.height >= 44 && landscape.log.height >= 100,
    `even with Gym linked, there is space to read in landscape: ${JSON.stringify(landscape)}`);

  await browser.viewport(844, 390);
  assert.deepEqual(await browser.evaluate(`['#model', '#thinking'].map(selector => getComputedStyle(document.querySelector(selector)).fontSize)`),
    ["16px", "16px"], "native pickers remain large enough to avoid iOS focus zoom above the drawer breakpoint");

  await browser.viewport(1000, 600);
  const modelWidthInRem = await browser.evaluate<number>(`document.querySelector('#model').getBoundingClientRect().width /
    parseFloat(getComputedStyle(document.documentElement).fontSize)`);
  assert.equal(modelWidthInRem, 14);
});

test("saved prose renders Markdown on narrow screens and survives live updates", { skip: !chrome, timeout: 60_000 }, async t => {
  const faux = fauxPages();
  const host = await openHost(fauxConfig(await fixture(t)), { models: faux.models });
  const serveName = "operator.example.ts.net";
  const serve = `https://${serveName}`;
  const orangutan = `${serve}:8443/orangutan/`;
  const api = await startApi(host, health, 0, { tailscaleOrigin: serve });
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  const external = `HTTPS://EXAMPLE.ORG:443/docs/../path?literal=%3Cem%3E&more=${"x".repeat(160)}`;
  const normalizedExternal = `https://example.org/path?literal=%3Cem%3E&more=${"x".repeat(160)}`;
  const code = "const value = " + "x".repeat(200);
  const longCell = "x".repeat(80);
  const raw = '<img src="/markdown-image-probe" onerror="window.bad = true">';
  const branch = await host.newBranch("Published from another branch");
  const { page } = await faux.publish(host, String(branch.id), { title: "Gym Analytics mockup", html: "<!doctype html><h1>Gym Analytics</h1>" });
  const managed = pagePath(page.id);
  const absolute = base + managed;
  const missingId = "a".repeat(32);
  const missing = pagePath(missingId);
  const app = "/apps/fixture42"; // No app with this ID is installed.
  const rejectedAppPaths = [
    "/apps/", "/apps/Fixture42", "/apps/fixture-42", "/apps/fixturé", "/app/fixture42", `${app}//`,
    `${app}/api/status`, `${app}/style.css`, `${app}?x=1`, `${app}/#top`, "/apps/%66ixture42/", "/apps/../apps/fixture42/",
  ];
  const source = [
    "## Heading", "", "A **strong** and *emphasized* `word`.", "Next line.", "",
    "> quoted", "", "- one", "- two", "", "1. first", "2. second", "", "```js", code, "```", "",
    `[**site** &lt;em&gt;](${external} "&quot; onclick=&quot;literal") <http://example.com/> [Orangutan][other-service]`, "",
    `[other-service]: ${orangutan}`, "",
    raw, "", "![remote](https://example.org/image.png) ![local](/markdown-image-probe)", "",
    "[script](java&#x73;cript&colon;alert%281%29) [data](data:text/html,hello)",
    "[empty]() [relative](/api/shutdown) [fragment](#1) [protocol relative](//example.org)",
    `[internal](${base}/api/shutdown) [alias](http://localhost.:${api.port}/api/shutdown) [serve](${serve}:443/api/shutdown)`,
    `[named listener](http://${serveName}:${api.port}/api/status) [named HTTPS listener](${serve}:${api.port}/api/status)`,
    "[credentials](https://someone@example.org/) [empty userinfo](https://@example.org/) <https://writer@example.org/>", "",
    `[Open the interactive Gym Analytics mockup](${managed}) [Not published](${missing})`, "",
    `[absolute](${absolute}) [angle](<${absolute}>) <${absolute}> [reference][managed] [external page](https://example.org${managed})`, "",
    `[managed]: ${absolute} "Page title"`, "",
    `${absolute} \`[code](${absolute})\``, "", // Bare URLs and links in code stay plain.
    `[query](${managed}?x=1) [anchor](${managed}#1) [absolute query](${absolute}?) [absolute anchor](${absolute}#)`,
    `[alias page](http://localhost:${api.port}${managed}) [serve page](${serve}${managed})`,
    `[wrong scheme](${absolute.replace("http:", "https:")}) [wrong port](http://127.0.0.1${managed})`,
    `[userinfo](${absolute.replace("://", "://@")}) [absolute library](${base}/pages/) [absolute asset](${base}/pages/preview.js)`,
    `[encoded slash](${base}/pages%2F${page.id}/) [encoded id](${base}/pages/%61${missingId.slice(1)}/)`,
    `[dot segment](${base}/pages/%2e/${page.id}/) [absolute traversal](${base}/pages/../pages/${page.id}/)`,
    `[backslash repair](${base}\\pages\\${page.id}/) [escaped slash](${base}/pages\\/${page.id}/)`,
    `[encoded Markdown entity](${absolute.replace(":", "&#58;")}) [absolute space](<${absolute} >)`,
    `[no slash](${managed.slice(0, -1)}) [uppercase](${pagePath(missingId.toUpperCase())}) [short](/pages/abc/)`,
    `[percent](/pages/%30${missingId.slice(1)}/) [backslash](/pages\\${page.id}/) [traversal](/pages/../pages/${page.id}/)`,
    `[relative page entity](/pages/&#x61;${missingId.slice(1)}/)`,
    `[other authority](//${serveName}${managed}) [space](<${managed} >)`,
    "[library](/pages) [library slash](/pages/) [asset](/pages/preview.js)", "",
    "[Accounts](/apps/accounts/)",
    `[app root](${app}) [app slash](${app}/) [absolute app](${base}${app}) [absolute app slash](${base}${app}/)`,
    "[external app](https://example.org/apps/fixture42/api/status)", "",
    ...rejectedAppPaths.map(path => `[relative ${path}](${path}) [absolute ${path}](${base}${path})`),
    `[relative entity](/apps/&#102;ixture42/) [absolute entity](${base}/apps/&#102;ixture42/)`,
    `[escaped app](/apps\\/fixture42/) [alias app](http://localhost:${api.port}${app}) [serve app](${serve}${app})`,
    `[protocol relative app](//127.0.0.1:${api.port}${app}/) [extra space](<${app}/ >)`, "",
    "| Default | Left | Middle | Right |",
    "| --- | :--- | :---: | ---: |",
    `| ${longCell} | **Name** | ready | 42 |`,
  ].join("\n");
  const root = (await host.conversation("root"))!;
  const assistant = fauxAssistantMessage([
    { type: "text", text: source + "\n\n~~~txt\nAn open fence" },
    fauxToolCall("bash", { command: "echo **literal**" }, { id: "shell" }),
    { type: "text", text: "**After the call**" },
  ], { stopReason: "toolUse" });
  await root.commit(tx => tx.appendEntry(root.id, { kind: "test", model: [
    { role: "user", content: source, timestamp: 0 },
    assistant,
    { role: "toolResult", toolName: "bash", toolCallId: "shell", content: [{ type: "text", text: "**literal result**" }],
      timestamp: 0, isError: false },
  ] }), ctx);

  const browser = await openBrowser(t);
  await browser.viewport(390, 600);
  const requested = await browser.watchRequests();
  await browser.navigate(base);
  await waitFor(browser, "the saved cards", state => state.messages.length === 5);
  assert.deepEqual(await browser.evaluate(`['.prose.assistant', '.toolResult', '.prose.user', '.toolCall'].map(role => {
    const card = document.querySelector('#entries .entry' + role);
    const style = getComputedStyle(card);
    return [style.borderInlineStartColor, getComputedStyle(card.querySelector('.role')).backgroundColor, style.backgroundColor];
  })`), [
    ["rgb(184, 237, 138)", "rgb(184, 237, 138)", "rgb(236, 245, 229)"], // Phosphor
    ["rgb(227, 165, 184)", "rgb(227, 165, 184)", "rgb(250, 237, 241)"], // Dusty Rose
    ["rgb(115, 216, 232)", "rgb(115, 216, 232)", "rgb(232, 245, 246)"], // Cyan
    ["rgb(181, 164, 227)", "rgb(181, 164, 227)", "rgb(243, 238, 249)"], // Violet
  ]);
  for (const role of ["user", "assistant"]) {
    const rendered = await browser.evaluate(`(() => {
      const body = document.querySelector('#entries .${role}.prose .card-body');
      const pre = body.querySelector('pre');
      const table = body.querySelector('table');
      const transcript = document.querySelector('#transcript');
      pre.scrollLeft = 80;
      table.parentElement.scrollLeft = 80;
      return {
        heading: body.querySelector('h2').textContent,
        paragraph: body.querySelector('p').innerText,
        inline: ['strong', 'em', 'p code', 'blockquote'].map(tag => body.querySelector(tag).textContent.trim()),
        items: [...body.querySelectorAll('li')].map(li => li.textContent),
        code: pre.querySelector('code').textContent,
        scrolls: pre.scrollLeft > 0 && table.parentElement.scrollLeft > 0 && transcript.scrollWidth === transcript.clientWidth,
        table: [...table.rows].map(row => [...row.cells].map(cell =>
          [cell.tagName, cell.textContent, getComputedStyle(cell).textAlign])),
        links: [...body.querySelectorAll('a[href]')].map(a => [a.textContent, a.getAttribute('href'), a.target, a.rel]),
        destinations: [...body.querySelectorAll('.markdown-destination')].map(destination => {
          const space = destination.previousSibling;
          const link = space.previousSibling;
          return [link.textContent, link.href, destination.innerText, space.nodeValue,
            destination.childElementCount, destination.getClientRects().length > 0];
        }),
        unsafe: !!body.querySelector('iframe, img, script, [onerror], [onclick], [style]'),
        raw: body.textContent.includes(${JSON.stringify(raw)}),
        imagePlaceholder: body.textContent.includes('[image]'),
      };
    })()`);
    assert.deepEqual(rendered, {
      heading: "Heading", paragraph: "A strong and emphasized word.\nNext line.",
      inline: ["strong", "emphasized", "word", "quoted"], items: ["one", "two", "first", "second"],
      code: code + "\n", scrolls: true,
      table: [
        [["TH", "Default", "left"], ["TH", "Left", "left"], ["TH", "Middle", "center"], ["TH", "Right", "right"]],
        [["TD", longCell, "left"], ["TD", "Name", "left"], ["TD", "ready", "center"], ["TD", "42", "right"]],
      ],
      links: [["site <em>", external, "_blank", "noopener noreferrer"],
        ["http://example.com/", "http://example.com/", "_blank", "noopener noreferrer"],
        ["Orangutan", orangutan, "_blank", "noopener noreferrer"],
        ["Open the interactive Gym Analytics mockup", managed, "_blank", "noopener noreferrer"],
        ["Not published", missing, "_blank", "noopener noreferrer"],
        ...["absolute", "angle", absolute, "reference"].map(label => [label, managed, "_blank", "noopener noreferrer"]),
        ["external page", `https://example.org${managed}`, "_blank", "noopener noreferrer"],
        ["wrong scheme", absolute.replace("http:", "https:"), "_blank", "noopener noreferrer"],
        ["wrong port", `http://127.0.0.1${managed}`, "_blank", "noopener noreferrer"],
        ["Accounts", "/apps/accounts/", "_blank", "noopener noreferrer"],
        ["app root", app, "_blank", "noopener noreferrer"], ["app slash", `${app}/`, "_blank", "noopener noreferrer"],
        ["absolute app", app, "_blank", "noopener noreferrer"], ["absolute app slash", `${app}/`, "_blank", "noopener noreferrer"],
        ["external app", `https://example.org${app}/api/status`, "_blank", "noopener noreferrer"]],
      destinations: [["site <em>", normalizedExternal], ["http://example.com/", "http://example.com/"],
        ["Orangutan", orangutan], ["external page", `https://example.org${managed}`],
        ["wrong scheme", absolute.replace("http:", "https:")], ["wrong port", `http://127.0.0.1${managed}`],
        ["external app", `https://example.org${app}/api/status`],
      ].map(([label, url]) => [label, url, `(${url})`, " ", 0, true]),
      unsafe: false, raw: true, imagePlaceholder: true,
    });
  }
  assert.deepEqual(await browser.evaluate(`(() => {
    const tool = document.querySelector('#entries .toolCall .card-body');
    const result = document.querySelector('#entries .toolResult .card-body');
    const after = tool.parentElement.nextElementSibling;
    window.savedLink = document.querySelector('#entries .user .card-body a[href]');
    return [tool.textContent, tool.childElementCount, after.querySelector('strong').textContent,
      result.textContent, result.childElementCount];
  })()`), ['→ bash {"command":"echo **literal**"}', 0, "After the call", "**literal result**", 0]);

  assert.ok(!requested.some(url => {
    const { pathname, origin } = new URL(url);
    return origin !== base || [managed, missing, pagesLibraryApi, "/markdown-image-probe"].includes(pathname) || pathname.startsWith("/apps/");
  }), "Markdown does not fetch linked destinations, images, or the Pages library");
  assert.equal((await fetch(base + managed)).status, 200);
  assert.equal((await fetch(base + missing)).status, 404);

  // Stream unfinished Markdown and a partial call: both stay literal, and the saved link keeps its identity.
  await root.commit(async tx => {
    (await tx.doc(LiveDoc, root.id)).generation = { attempt: 1, message: JSON.parse(JSON.stringify(fauxAssistantMessage([
      { type: "text", text: "**Writing" }, fauxToolCall("bash", { command: "partial" }),
    ]))) };
  }, ctx);
  await until(() => browser.evaluate(`!!document.querySelector('#live .liveText')`));
  assert.deepEqual(await browser.evaluate(`(() => {
    const live = document.querySelector('#live .liveText .card-body');
    return [live.textContent, live.childElementCount, window.savedLink.isConnected];
  })()`), ['**Writing\n→ bash {"command":"partial"}', 0, true]);
  const [[liveBorder, ...liveColors], [savedBorder, ...savedColors]] = await browser.evaluate<[string[], string[]]>(`
    ['#live .entry.liveText', '#entries .entry.prose.assistant'].map(selector => {
      const card = document.querySelector(selector);
      const style = getComputedStyle(card);
      return [style.borderInlineStartStyle, style.borderInlineStartColor,
        getComputedStyle(card.querySelector('.role')).backgroundColor, style.backgroundColor];
    })`);
  assert.deepEqual(liveColors, savedColors);
  assert.deepEqual([liveBorder, savedBorder], ["dashed", "solid"]);
  const clickPageLink = (label: string) => browser.evaluate(`[...document.querySelectorAll('#entries .user a[href]')]
    .find(a => a.textContent === ${JSON.stringify(label)}).click()`, true);
  for (const [index, label] of ["Open the interactive Gym Analytics mockup", "absolute"].entries()) {
    await clickPageLink(label);
    await until(async () => (await browser.tabs()).filter(url => url === absolute).length === index + 1);
  }
  assert.deepEqual(browser.errors, []);
});

test("saved chat math uses local KaTeX under the chat CSP", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  const invalid = String.raw`\(\notACommand <img src="/math-probe" onerror="window.bad=true">\)`;
  const literal = String.raw`Literal: $5 or $10; \$x\$; \\(x\\).`;
  const code = String.raw`\(x\) \[x\] $x$ $$x$$`;
  const fraction = String.raw`\frac{x_1}{2}`;
  const aligned = String.raw`\begin{aligned}a &= b \\ c &= d\end{aligned}`;
  const wide = Array(65).fill("x_1").join(" + ");
  const wideInline = String.raw`\frac{${"x".repeat(120)}}{2}`;
  const source = [
    `Inline \\(${fraction}\\) and $x^2$.`, `\\[${fraction}\\]`, "$$", aligned, "$$", "",
    `$$${wide}$$`, "", `Wide inline $${wideInline}$.`, "", literal, "", "`" + code + "`", "",
    "```tex", code, "```", "", invalid, "",
    String.raw`\(\href{https://example.org/math-probe}{x}\) \(\includegraphics{/math-probe}\) \(\htmlClass{injected}{x}\)`,
  ].join("\n");
  const root = (await host.conversation("root"))!;
  await root.commit(tx => tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage(source)] }), ctx);

  const browser = await openBrowser(t);
  const requested = await browser.watchRequests();
  await browser.onNewDocument(`window.cspViolations = [];
    document.addEventListener('securitypolicyviolation', event => cspViolations.push(event.violatedDirective));`);
  await browser.viewport(390, 600);
  await browser.navigate(base);
  await waitFor(browser, "the saved math card", state => state.messages.length === 1);
  const rendered = await browser.evaluate(`(async () => {
    const body = document.querySelector('#entries .assistant .card-body');
    const math = [...body.querySelectorAll('math')].slice(0, 6);
    const line = body.querySelector('.frac-line');
    const wide = body.querySelectorAll('.math-display')[2];
    const wideInline = body.querySelectorAll('.math-inline')[2];
    const transcript = document.querySelector('#transcript');
    await document.fonts.ready;
    wide.scrollLeft = 80;
    wideInline.scrollLeft = 80;
    return {
      formulas: math.map(node => [node.getAttribute('display'), node.querySelector('annotation').textContent.trim()]),
      styled: getComputedStyle(line).display === 'inline-block' && parseFloat(getComputedStyle(line).borderBottomWidth) > 0,
      localFont: [...document.fonts].some(face => face.family.startsWith('KaTeX_') && face.status === 'loaded'),
      scrolls: wide.scrollLeft > 0 && wideInline.scrollLeft > 0 && transcript.scrollWidth === transcript.clientWidth,
      code: [...body.querySelectorAll('code')].map(node => node.textContent.trim()),
      price: [...body.querySelectorAll('p')].find(node => node.textContent.startsWith('Literal:')).textContent,
      invalid: [...body.querySelectorAll('p')].some(node => node.textContent === ${JSON.stringify(invalid)}),
      unsafe: !!body.querySelector('a, img, script, [href], [src], [onerror], .injected'),
      violations: window.cspViolations,
    };
  })()`);
  assert.deepEqual(rendered, {
    formulas: [[null, fraction], [null, "x^2"], ["block", fraction], ["block", aligned], ["block", wide], [null, wideInline]],
    styled: true, localFont: true, scrolls: true, code: [code, code], price: String.raw`Literal: $5 or $10; $x$; \(x\).`,
    invalid: true, unsafe: false, violations: [],
  });
  assert.ok(requested.some(url => url.startsWith(`${base}/katex/fonts/`) && url.endsWith(".woff2")), requested.join("\n"));
  assert.ok(requested.every(url => url.startsWith(base + "/") && !url.endsWith("/math-probe")), requested.join("\n"));
  assert.deepEqual(browser.errors, []);
});

test("chat math scrolls only horizontally when needed", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const inline = String.raw`q_i`;
  const distance = String.raw`\mathrm{Ham}(W,z_i)=\frac{h-w^\top q_i}{2}.`;
  const update = String.raw`\boxed{\quad\text{if }a^\top q_i\le 0,\qquad a\leftarrow a+q_i.\quad}`;
  const loss = String.raw`\max(0,\mathrm{Ham}(W,z_i)-r) = \tfrac12\max(0,1-w^\top q_i).`;
  const sum = String.raw`A_{ij}^2 = \sum_{k=0}^{\infty} \frac{1}{b_k^3}`;
  const wide = Array(65).fill("x_1").join(" + ");
  const source = String.raw`For \(${inline}\), the distance is
\[${distance}\]
The update is
\[${update}\]
The loss is
\[${loss}\]

$$${sum}$$

$$${wide}$$`;
  const root = (await host.conversation("root"))!;
  await root.commit(tx => tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage(source)] }), ctx);

  const browser = await openBrowser(t);
  await browser.viewport(390, 600);
  await browser.navigate(`http://127.0.0.1:${api.port}`);
  await waitFor(browser, "the saved math card", state => state.messages.length === 1);
  for (const width of [390, 1100]) {
    await t.test(`${width}px viewport`, async () => {
      await browser.viewport(width, 600);
      assert.deepEqual(await browser.evaluate(`(async () => {
        const formulas = [...document.querySelectorAll('#entries .assistant :is(.math-display, .math-inline)')];
        const [sum, wide] = formulas.slice(-2);
        await document.fonts.ready;
        wide.scrollLeft = 80;
        return {
          formulas: formulas.map(node => {
            node.scrollTop = 80;
            return {
              tex: node.querySelector('annotation')?.textContent.trim(),
              verticalOverflow: node.scrollHeight - node.clientHeight,
              scrollTop: node.scrollTop,
            };
          }),
          sumFitsHorizontally: sum.scrollWidth === sum.clientWidth,
          wideScrollsHorizontally: wide.scrollLeft > 0,
        };
      })()`), {
        formulas: [inline, distance, update, loss, sum, wide].map(tex => ({ tex, verticalOverflow: 0, scrollTop: 0 })),
        sumFitsHorizontally: true,
        wideScrollsHorizontally: true,
      });
    });
  }
});

test("web evidence opens in ordinary tool cards with literal content and safe source links", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const serve = "https://chat.example.ts.net";
  const otherService = `${serve}:8443/other-app/`;
  const api = await startApi(host, health, 0, { tailscaleOrigin: `${serve}:9443` });
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const call = fauxToolCall("web_search", { query: "fixture moon timetable" });
  await root.commit(async tx => {
    await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage(call, { stopReason: "toolUse" })] });
    await tx.appendEntry(root.id, { kind: "test", model: [{
      role: "toolResult", toolName: call.name, toolCallId: call.id, isError: false, timestamp: 0,
      content: [{ type: "text", text: "<img src=/api/branches onerror=alert(1)> Untrusted provider output" }],
      details: { webSources: [
        { url: "https://sources.invalid/timetable", title: "<em>Fixture timetable</em>" },
        { url: "javascript:alert(1)", title: "unsafe scheme" },
        { url: "https://user:pass@sources.invalid/", title: "credentialed" },
        { url: "http://127.0.0.1:8790/", title: "local address" },
        { url: otherService, title: "Same hostname but another service" },
      ] },
    }] });
    await tx.appendEntry(root.id, { kind: "test", model: [{
      role: "toolResult", toolName: "codemode", toolCallId: "fixture-batch", isError: false, timestamp: 0,
      content: [{ type: "text", text: "Fetched from codemode" }],
      details: { webSources: [{ url: "https://sources.invalid/batch", title: "Batch source" }, { url: otherService, title: "Other service" }] },
    }] });
    await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage(
      `See the [fixture source](https://sources.invalid/timetable) or [other service](${otherService}). `
      + `[default Serve](${serve}/api/status) [configured Serve](${serve}:9443/api/status)`,
    )] });
  }, ctx);
  const browser = await openBrowser(t);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  const card = "document.querySelector('.toolResult details')";
  await until(() => browser.evaluate(`!!${card}`));
  assert.equal(await browser.evaluate(`${card}.open`), false);
  assert.equal(await browser.evaluate(`${card}.querySelector('summary').textContent`), "web_search · fixture moon timetable");
  await browser.evaluate(`${card}.querySelector('summary').click()`);
  assert.equal(await browser.evaluate(`${card}.open`), true);
  assert.match(await browser.evaluate<string>(`${card}.innerText`), /<img src=\/api\/branches onerror=alert\(1\)> Untrusted provider output/);
  assert.equal(await browser.evaluate(`${card}.querySelector('img, em')`), null);
  assert.deepEqual(await browser.evaluate(`[...${card}.querySelectorAll('a')].map(a => [a.href, a.textContent, a.rel, a.target])`), [
    ["https://sources.invalid/timetable", "<em>Fixture timetable</em>", "noopener noreferrer", "_blank"],
  ]);
  assert.deepEqual(await browser.evaluate(`[...document.querySelectorAll('.toolResult .card-head a')].map(a => [a.href, a.textContent])`), [
    ["https://sources.invalid/batch", "Batch source"],
  ]);
  assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('.prose.assistant a[href]')].map(a => a.href)"),
    ["https://sources.invalid/timetable", otherService]);
  assert.equal(await browser.evaluate("document.querySelector('.toolResult .markdown-destination')"), null);
  assert.deepEqual(browser.errors, []);
});

test("Pi calls open the exact archive across pages and forks, without rebuilding the chat", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const host = await openHost(fauxConfig(dir));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const first = "20260101T010101-aaaaaaaa", second = "20260101T020202-bbbbbbbb", missing = "20260101T030303-cccccccc";
  const duplicate = "20260101T040404-dddddddd";
  const markup = '<img src="x" onerror="window.bad = true">';
  const firstArchive = await archivedPiRun(dir, first, { summary: "First archive " + markup }, jsonLines(
    proseEvent("Visible activity"), ...Array.from({ length: 58 }, (_, i) => proseEvent(`Activity line ${i + 1}`)),
    startTool("later", "read", { path: "page-boundary.md" }), endTool("later", "read", { content: [{ type: "text", text: "In the next page" }] }),
    ...Array.from({ length: 18 }, (_, i) => proseEvent(`Activity line ${i + 59}`)),
  ));
  await writeFile(join(firstArchive, "stderr.log"), "x".repeat(15_000) + "recent diagnostic");
  await archivedPiRun(dir, second, { summary: "Second archive", status: "failed", durationMs: 65_000 });
  await archivedPiRun(dir, duplicate, { summary: "Duplicate-ID archive" });
  const call = (task: string, id: string) => fauxToolCall("pi", { task }, { id });
  const exchange = (tx: Tx, toolName: string, toolCallId: string, text: string, runId?: string) =>
    tx.appendEntry(root.id, { kind: "test", model: [{
      role: "toolResult", toolName, toolCallId, content: [{ type: "text", text }], timestamp: 0,
      isError: runId === undefined && toolName === "pi", ...(runId && { details: { runId }, durationMs: 2_500 }),
    }] });
  const forkAt = await root.commit(async tx => {
    await tx.appendEntry(root.id, { kind: "test", model: [{ role: "user", content: `→ pi {"runId":"${second}"}`, timestamp: 0 }] });
    await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage([
      { type: "text", text: 'Pasted → pi {} stays plain' },
      call("First task\nDo not show the rest of the task", "first"), call("Second task", "second"),
      fauxToolCall("bash", { command: "echo fixture" }, { id: "shell" }),
    ], { stopReason: "toolUse" })] });
    // Parallel results can arrive in a different order than the calls.
    await exchange(tx, "pi", "second", "second result", second);
    await exchange(tx, "pi", "first", "first result", first);
    return (await exchange(tx, "bash", "shell", "fixture")).id;
  }, ctx);
  const side = await host.fork(root, { title: "Forked history", at: forkAt });
  await root.commit(async tx => {
    await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage([call("Missing archive", "missing"), call("Refused", "first")], { stopReason: "toolUse" })] });
    await exchange(tx, "pi", "missing", "old result", missing);
    await exchange(tx, "pi", "first", `Pi run ${first} is still active on branch 1. Wait for it, or abort this branch.`);
    await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage([call("Unfinished task", "never")], { stopReason: "aborted" })] });
    await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage([call("Ambiguous A", "duplicate"), call("Ambiguous B", "duplicate")], { stopReason: "toolUse" })] });
    await exchange(tx, "pi", "duplicate", "Refused duplicate");
    await exchange(tx, "pi", "duplicate", "duplicate result", duplicate);
    for (let i = 0; i < 41; i++) await tx.appendEntry(root.id, { kind: "test", model: [{ role: "user", content: `filler ${i}`, timestamp: 0 }] });
  }, ctx);

  const browser = await openBrowser(t);
  await browser.viewport(1250, 850);
  const base = `http://127.0.0.1:${api.port}`;
  const html = await fetch(base);
  assert.equal(html.headers.get("content-security-policy"), "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; font-src 'self'; frame-src 'self'");
  await browser.navigate(base);
  // The newest 50 entries: two of them are assistant messages that each made two calls, a card apiece.
  await waitFor(browser, "the cards of the 50 newest entries", state => state.messages.length === 52);
  const runButtons = `[...document.querySelectorAll('.toolResult button[data-action="openPane"]')]`;
  const click = async (label: string) => browser.evaluate(`${runButtons}.find(button => button.textContent.includes(${JSON.stringify(label)})).click()`);
  const paneText = () => browser.evaluate<string>(`document.querySelector('#pi-run').textContent`);
  const shows = async (text: string) => {
    try { return await until(paneText, value => value.includes(text)); }
    catch { assert.fail(`Expected ${text} in the pane; found ${await paneText()}; errors: ${browser.errors.join(", ")}`); }
  };
  // A result has its own control even though its call isn't on this page yet. A refused request has none.
  const labels = () => browser.evaluate<string[]>(`${runButtons}.map(button => button.textContent)`);
  assert.deepEqual(await labels(), ["Open Pi run", "Open Pi run · Missing archive", "Open Pi run"]);
  await browser.evaluate(`${runButtons}[0].click()`);
  await shows("First archive");
  await browser.evaluate(`document.querySelector('#pi-run-close').click(); window.kept = document.querySelector('#entries .entry'); document.querySelector('#older').click()`);
  await until(() => browser.evaluate(`document.querySelector('#older').hidden`));
  // The older page brings the first result's call, so its card gains the task's first line and stays in place.
  // A call's ID used twice in one message names neither task. Results can arrive in another order than the calls.
  assert.equal(await browser.evaluate("window.kept.isConnected"), true);
  assert.deepEqual(await labels(), [
    "Open Pi run · Second task", "Open Pi run · First task", "Open Pi run · Missing archive", "Open Pi run",
  ]);
  assert.equal(await browser.evaluate(`document.querySelectorAll('.entry:not(.toolResult) button[data-action="openPane"]').length`), 0);
  // An assistant message is a card for its text and one for each call, in the order it wrote them.
  assert.deepEqual(await browser.evaluate(`[...document.querySelectorAll('#entries .entry')].slice(0, 5).map(card => [card.className, card.lastChild.innerText])`), [
    ["entry prose user", `→ pi {"runId":"${second}"}`],
    ["entry prose assistant", "Pasted → pi {} stays plain"],
    ["entry toolCall assistant", '→ pi {"task":"First task\\nDo not show the rest of the task"}'],
    ["entry toolCall assistant", '→ pi {"task":"Second task"}'],
    ["entry toolCall assistant", '→ bash {"command":"echo fixture"}'],
  ]);

  // This desktop width wraps the controls when the side pane narrows the transcript.
  await browser.viewport(905, 850);
  const chatOffset = `document.querySelector('#entries .entry').getBoundingClientRect().top - document.querySelector('#transcript').getBoundingClientRect().top`;
  await browser.evaluate(`
    document.querySelector('#transcript').scrollTop = 0;
    window.entryOffset = ${chatOffset};
    window.openerButton = ${runButtons}.find(button => button.textContent.includes("First task"));
    window.openerButton.focus({ preventScroll: true });
  `);
  await browser.key("Enter");
  const content = await shows("First archive");
  assert.match(content, /completed · 0m 2s/);
  assert.ok(content.includes(markup) && content.includes("Visible activity"));
  await shows("More recorded events");
  assert.doesNotMatch(await paneText(), /Activity line 76/);
  await browser.evaluate(`document.querySelector('.run-group > summary').click()`);
  assert.match(await browser.evaluate<string>(`document.querySelector('#pi-run-view').innerText`), /Result not loaded/);
  await browser.evaluate(`document.querySelector('#pi-run-jump').click()`);
  await shows("Activity line 76");
  assert.equal(await browser.evaluate(`document.querySelector('#pi-run-view').innerText.includes('Visible activity')`), false);
  await browser.evaluate(`document.querySelector('.run-browse').click()`);
  await until(() => browser.evaluate(`document.querySelector('#pi-run-view').innerText.includes('Visible activity')`));
  await browser.evaluate(`document.querySelector('#pi-run-files').click();
    [...document.querySelectorAll('.run-artifacts summary')].find(row => row.textContent.includes('Pi stderr')).click()`);
  await shows("recent diagnostic");
  assert.equal(await browser.evaluate(`document.querySelector('.run-artifacts details[data-present="false"]') !== null`), true);
  assert.equal(await browser.evaluate(`(${chatOffset}) === window.entryOffset`), true);
  assert.equal(await browser.evaluate(`!!document.querySelector('#pi-run img') || !!window.bad`), false);
  assert.equal(await browser.evaluate(`document.querySelector('main').getBoundingClientRect().right <= document.querySelector('#pi-run').getBoundingClientRect().left`), true);
  await browser.key("Escape");
  assert.equal(await browser.evaluate(`document.querySelector('#pi-run').hidden && document.activeElement === window.openerButton`), true);
  await click("Second task");
  const failed = await shows("Second archive");
  assert.match(failed, /failed · 1m 5s/);
  assert.match(failed, /No activity log available/);
  await click("Missing archive");
  await shows("archive unavailable");
  // An aborted message's call has no result and so no control; the result of an ambiguous call opens its own run.
  assert.equal(await browser.evaluate(`document.querySelector('#entries').textContent.includes('Unfinished task')`), true);
  await browser.evaluate(`[...document.querySelectorAll('.toolResult')].find(entry => entry.textContent.includes('duplicate result')).querySelector('button[data-action="openPane"]').click()`);
  await shows("Duplicate-ID archive");

  // A branch change closes the pane. A reload of the fork reads the original exchange, not the later reused ID.
  await browser.evaluate(`document.querySelector('[data-branch="${side.id}"] button').click()`);
  await waitFor(browser, "the fork", state => state.current === "Forked history" && state.messages.length === 8);
  assert.equal(await browser.evaluate(`document.querySelector('#pi-run').hidden`), true);
  await browser.navigate("about:blank");
  await browser.navigate(base + "/#" + side.id);
  await waitFor(browser, "reloaded fork", state => state.current === "Forked history" && state.messages.length === 8);
  await browser.viewport(390, 480);
  await browser.evaluate(`document.querySelector('#transcript').scrollTop = 85; window.chatTop = document.querySelector('#transcript').scrollTop`);
  await click("First task");
  await shows("First archive");
  assert.equal(await browser.evaluate(`document.querySelector('main').inert && document.querySelector('#pi-run').getBoundingClientRect().width === 390`), true);
  await browser.evaluate(`document.querySelector('#pi-run-close').click()`);
  assert.equal(await browser.evaluate(`!document.querySelector('main').inert && document.querySelector('#transcript').scrollTop === window.chatTop`), true);
  assert.deepEqual(browser.errors, []);
});

test("the Pi run pane follows appended events, keeps its reading position, and stops watching", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const first = "20260102T010101-aaaaaaaa", second = "20260102T020202-bbbbbbbb";
  await root.commit(async tx => {
    await tx.appendEntry(root.id, { kind: "test", model: [{
      role: "toolResult", toolName: "pi", toolCallId: "old", content: [{ type: "text", text: "Old result" }],
      timestamp: 0, isError: false, details: { runId: second },
    }] });
    await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage([
      fauxToolCall("pi", { task: "Current task" }, { id: "current" }),
    ], { stopReason: "toolUse" })] });
    (await tx.doc(LiveDoc, root.id)).tools = [{ name: "pi", callId: "current", status: "pending" }];
  }, ctx);

  const browser = await openBrowser(t);
  await browser.viewport(1100, 600);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  await waitFor(browser, "the current Pi call", state => state.messages.length === 2);
  // Keep real browser timers and the conversation WS. Control only the snapshot responses, including allowing
  // a cancelled request to finish late so the stale-pane guard is exercised independently of fetch's abort.
  await browser.evaluate(`(() => {
    const fetch = window.fetch;
    window.runRequests = [];
    window.fetch = (path, init) => path.startsWith(${JSON.stringify(piRunApiPath)})
      ? new Promise(reply => window.runRequests.push({ path, signal: init.signal, reply }))
      : fetch(path, init);
  })()`);
  const requests = () => browser.evaluate<string[]>("window.runRequests.map(request => request.path)");
  let count = 0;
  const next = async (id = first) => {
    const seen = await until(requests, paths => paths.length > count);
    assert.equal(new URL(seen[count++], 'http://localhost').pathname, piRunApiPath + id + "/inspect");
    assert.equal(seen.length, count);
  };
  const reply = (body: PiRunInspection | { error: string }, status = 200, index = count - 1) =>
    browser.evaluate(`window.runRequests[${index}].reply(Response.json(${JSON.stringify(body)}, { status: ${status} }))`);
  const snapshot = (label: string, cursor: number, { runId = first, status = "running" }: {
    runId?: string; status?: PiRunInspection["status"];
  } = {}): PiRunInspection => ({
    runId, status, files: [], page: { file: "events.jsonl", version: "1-1-1", cursor: `1-1-1:${cursor}:${cursor}`, more: false, partial: false, events: [{
      kind: "text", output: { text: Array.from({ length: 40 }, (_, i) => `${label} ${i}`).join("\n"), truncated: false }, start: cursor - 1, end: cursor,
    }] },
  });
  const pane = () => browser.evaluate<{ text: string; top: number; bottom: boolean; jump: boolean }>(`(() => {
    const view = document.querySelector('#pi-run-view');
    return { text: view.textContent, top: view.scrollTop,
      bottom: view.scrollHeight - view.clientHeight - view.scrollTop <= 4,
      jump: !document.querySelector('#pi-run-jump').hidden };
  })()`);
  const banner = () => browser.evaluate<string>(`document.querySelector('#pi-run > .run-status').textContent`);
  const atLatest = (text: string) => until(pane, value => value.text.includes(text) && value.top > 0 && value.bottom && !value.jump);
  const click = (selector: string) => browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const pause = async () => {
    await browser.evaluate(`document.querySelector('#pi-run-view').scrollTop = 95`);
    return until(pane, value => value.top === 95 && value.jump);
  };

  // A call that has not finished has a card of its own after the transcript, which opens the run as it happens.
  const liveRun = '#live .liveTool button[data-action="openPane"]', oldRun = '.toolResult button[data-action="openPane"]';
  assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(liveRun)}).textContent`), "Open Pi run · Current task");
  await browser.evaluate(`window.liveButton = document.querySelector(${JSON.stringify(liveRun)})`);
  await click(liveRun);
  assert.match(await banner(), /Waiting for this call/);
  assert.deepEqual(await requests(), []);
  assert.equal(await browser.evaluate(`[...document.querySelectorAll('#pi-run button')].some(button => button.textContent === 'Refresh')`), false);
  await root.commit(async tx => {
    (await tx.doc(LiveDoc, root.id)).tools = [{ name: "pi", callId: "current", status: "running", details: { runId: first } }];
  }, ctx);
  await next();
  assert.equal(await browser.evaluate("window.liveButton.isConnected"), true, "a change of the live state keeps the card's button");
  const initialSnapshot = snapshot("first output", 1);
  initialSnapshot.page!.earlier = true;
  await reply({ ...initialSnapshot, durationMs: 1000 });
  const initial = await atLatest("first output 39");
  await browser.viewport(1100, 470);
  assert.ok((await atLatest("first output 39")).top > initial.top);
  await browser.evaluate(`window.logBeforeTick = document.querySelector('#pi-run-data .run-prose');
    window.statusBeforeTick = document.querySelector('#pi-run-message').firstChild`);
  await next();
  assert.match((await requests()).at(-1)!, /cursor=1-1-1%3A1%3A1$/);
  await reply({ ...initialSnapshot, durationMs: 2500 });
  await until(banner, text => text.includes("running · 0m 2s"));
  assert.equal(await browser.evaluate("window.logBeforeTick.isConnected && window.statusBeforeTick.isConnected"), true);
  await next();
  await reply(snapshot("appended output", 2));
  await atLatest("appended output 39");

  const reading = await pause();
  await browser.evaluate(`window.reading = document.querySelector('#pi-run-data .run-prose')`);
  await next();
  await reply(snapshot("intermediate output", 3));
  await next();
  await reply({ error: "Temporary failure" }, 503);
  await next();
  assert.match(await banner(), /Retrying/);
  assert.equal((await pane()).top, reading.top);
  await reply(snapshot("latest output", 4));
  await next();
  assert.equal((await pane()).top, reading.top);
  assert.equal((await pane()).jump, true);
  assert.equal(await browser.evaluate("window.reading.isConnected"), true);
  await browser.evaluate(`{
    const view = document.querySelector('#pi-run-view');
    view.scrollTop = view.scrollHeight - view.clientHeight - 2;
  }`);
  const resumed = await atLatest("latest output 39");
  assert.match(resumed.text, /first output[^]*intermediate output[^]*latest output/);

  const beforeCompletion = await pause();
  // A slow request must not trigger a second one while still in flight.
  await sleep(1800);
  assert.equal((await requests()).length, count);
  await reply(snapshot("final output", 5, { status: "completed" }));
  await until(banner, text => text.includes("completed"));
  await sleep(1800);
  assert.equal((await requests()).length, count);
  assert.equal((await pane()).top, beforeCompletion.top);
  await browser.evaluate(`document.querySelector('#pi-run-jump').focus()`);
  await browser.key("Enter");
  await atLatest("final output 39");
  assert.equal(await browser.evaluate(`document.activeElement.id`), "pi-run-view");
  await click(".run-browse");
  await next();
  assert.equal(new URL((await requests()).at(-1)!, 'http://localhost').search, "");
  await reply(snapshot("start of saved log", 1, { status: "completed" }));
  const beginning = await until(pane, value => value.text.includes("start of saved log"));
  assert.equal(beginning.top, 0, "Browse from start stays at the top even when the first page overflows");

  const stale = count;
  await click(liveRun);
  await next();
  await click(oldRun);
  await next(second);
  assert.equal(await browser.evaluate(`window.runRequests[${stale}].signal.aborted`), true);
  await reply(snapshot("other run", 1, { runId: second, status: "completed" }));
  const other = await atLatest("other run 39");
  await reply(snapshot("stale response", 1), 200, stale);
  await sleep(1800);
  assert.deepEqual(await pane(), other);
  assert.equal((await requests()).length, count);

  await click(liveRun);
  await next();
  const reopened = snapshot("reopened", 1);
  reopened.page!.earlier = true;
  await reply(reopened);
  await atLatest("reopened 39");
  await click(".run-browse");
  await next();
  const history = snapshot("history page one", 1);
  history.page!.more = true;
  await reply(history);
  await next();
  assert.match((await requests()).at(-1)!, /\?overview=1$/);
  await click("#pi-run-files");
  await reply({ runId: first, status: "running", files: [] });
  await next();
  assert.match((await requests()).at(-1)!, /\?overview=1$/);
  await click("#pi-run-timeline");
  assert.equal((await pane()).top, 0);
  const advance = ".run-timeline button:not([hidden])";
  await browser.evaluate(`document.querySelector('${advance}').focus({ preventScroll: true })`);
  await click(advance);
  await next();
  assert.match((await requests()).at(-1)!, /\?cursor=1-1-1%3A1%3A1$/);
  const emptyWindow = snapshot("ignored", 2);
  emptyWindow.page!.events = [];
  emptyWindow.page!.more = true;
  await reply(emptyWindow);
  await next();
  assert.match((await requests()).at(-1)!, /\?cursor=1-1-1%3A2%3A2$/);
  await click(advance); // Cancel the seek without leaving the historical selection.
  assert.equal(await browser.evaluate(`window.runRequests[${count - 1}].signal.aborted`), true);
  await reply(snapshot("canceled response", 3));
  await until(pane, value => value.text.includes("Scan canceled"));
  assert.doesNotMatch((await pane()).text, /canceled response/);
  await click(advance);
  await next();
  assert.match((await requests()).at(-1)!, /\?cursor=1-1-1%3A2%3A2$/, "retry from the last scanned window");
  await reply(emptyWindow);
  await until(pane, value => value.text.includes("cursor did not advance"));
  assert.equal((await requests()).length, count);
  await click(advance);
  await next();
  await reply(snapshot("history page two", 3));
  await until(pane, value => value.text.includes("history page two"));
  await browser.evaluate(`document.querySelector('#pi-run-view').scrollTop = document.querySelector('#pi-run-view').scrollHeight`);
  // When the result is saved, its card takes the place of the live one, and the open pane stays on the run.
  await root.commit(async tx => {
    await tx.appendEntry(root.id, { kind: "test", model: [{
      role: "toolResult", toolName: "pi", toolCallId: "current", content: [{ type: "text", text: "Current result" }],
      timestamp: 0, isError: false, details: { runId: first },
    }] });
    (await tx.doc(LiveDoc, root.id)).tools = [{ name: "pi", callId: "current", status: "done" }];
  }, ctx);
  await waitFor(browser, "the result's card", state => state.messages.length === 3);
  assert.equal(await browser.evaluate(`document.querySelectorAll('#live .entry').length`), 0);
  assert.deepEqual(await browser.evaluate(`[...document.querySelectorAll(${JSON.stringify(oldRun)})].map(button => button.textContent)`),
    ["Open Pi run", "Open Pi run · Current task"]);
  assert.equal(await browser.evaluate(`document.querySelector('#pi-run').hidden`), false);
  await next();
  const settled = (label: string, cursor: number) => {
    const page = snapshot(label, cursor, { status: "completed" });
    page.page!.more = true;
    return page;
  };
  await reply(settled("finished", 4));
  await until(pane, state => state.text.includes("finished 39") && state.jump);
  await click("#pi-run-jump");
  await next();
  assert.match((await requests()).at(-1)!, /\?tail=1$/);
  assert.match((await pane()).text, /finished 39/, "a pending jump doesn't clear the window");
  await reply({ error: "Synthetic tail failure" }, 503);
  const failedJump = await until(pane, state => state.text.includes("Could not load latest activity"));
  assert.match(failedJump.text, /finished 39/, "a failed jump doesn't clear the window");
  assert.equal(failedJump.jump, true);
  await click("#pi-run-jump");
  await next();
  assert.match((await requests()).at(-1)!, /\?tail=1$/);
  await reply(settled("first catch-up page", 4));
  await next();
  const interrupted = await pause();
  await reply(settled("second catch-up page", 5));
  await until(pane, state => state.text.includes("second catch-up page 39"));
  await sleep(350);
  assert.equal((await pane()).top, interrupted.top);
  assert.equal((await requests()).length, count, "scrolling back interrupts settled catch-up");

  await click("#pi-run-jump");
  await next();
  const stalled = settled("same cursor", 5);
  await reply(stalled);
  await next();
  await reply(stalled);
  await sleep(350);
  assert.equal((await requests()).length, count, "a repeated cursor stops automatic paging");
  assert.equal((await pane()).jump, true, "the reader can still retry manually");
  await click("#pi-run-close");
  await sleep(1800);
  assert.equal((await requests()).length, count);
  assert.equal(await browser.evaluate(`document.querySelector('#pi-run').hidden`), true);

  await root.commit(async tx => {
    await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage([
      fauxToolCall("pi", { task: "Refused task" }, { id: "refused" }),
    ], { stopReason: "toolUse" })] });
    (await tx.doc(LiveDoc, root.id)).tools = [{ name: "pi", callId: "refused", status: "pending" }];
  }, ctx);
  await until(() => browser.evaluate(`!!document.querySelector(${JSON.stringify(liveRun)})`));
  await click(liveRun);
  await until(banner, text => text.includes("Waiting for this call"));
  await root.commit(async tx => {
    await tx.appendEntry(root.id, { kind: "test", model: [{ role: "toolResult", toolName: "pi", toolCallId: "refused", content: [{ type: "text", text: "Refused" }], timestamp: 0, isError: true }] });
    (await tx.doc(LiveDoc, root.id)).tools = [{ name: "pi", callId: "refused", status: "done" }];
  }, ctx);
  await until(banner, text => text.includes("did not start a Pi run"));
  assert.doesNotMatch((await pane()).text, /Loading/);
  assert.equal((await requests()).length, count);
  assert.deepEqual(browser.errors, []);
});

test("Pi pairs oversized results and bounds automatic growth without stopping explicit history paging", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const config = fauxConfig(dir);
  const host = await openHost(config);
  let active = true;
  const startedAt = Date.now();
  const inspect = runInspector(dir, config.pi.repo, id => active && id === viewRun ? startedAt : undefined);
  const requests: string[] = [];
  const api = await startApi({ ...host, runs: { ...host.runs, inspect(id, action, query) {
    if (action === "inspect") requests.push(query.toString());
    return inspect(id, action, query);
  } } }, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  await root.commit(async tx => {
    (await tx.doc(LiveDoc, root.id)).tools = [{ name: "pi", callId: "long-live", status: "running", details: { runId: viewRun } }];
  }, ctx);
  const rows = (label: string, count: number) => jsonLines(...Array.from({ length: count }, (_, i) => proseEvent(`${label} ${i + 1}.`)));
  const log = join(await archivedPiRun(dir, viewRun, { summary: "Synthetic long run finished." }, jsonLines(
    proseEvent("First recorded activity"), startTool("both", "read", {}), endTool("both", "read", { output: "Done" }),
    startTool("wrapper", "bash", {}), startTool("missing-status", "write", {}), startTool("later", "edit", { path: "synthetic-cap.md" }),
  ) + rows("Initial activity", 55)), "events.jsonl");
  const browser = await openBrowser(t);
  await browser.viewport(1100, 580);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  const opener = '#live .liveTool button[data-action="openPane"]';
  await until(() => browser.evaluate(`!!document.querySelector(${JSON.stringify(opener)})`));
  const stream = ".run-stream:not([hidden])";
  const click = (selector: string) => browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const shows = (label: string) => until(() => browser.evaluate<string>("document.querySelector('#pi-run').innerText"), value => value.includes(label));
  const statuses = () => browser.evaluate<string[]>(`Array.from(document.querySelectorAll('${stream} .run-tool-status'), el => el.textContent)`);
  const prose = () => browser.evaluate<number>(`document.querySelectorAll('${stream} .run-prose').length`);
  await click(opener);
  await shows("Initial activity 55.");
  assert.equal(requests[0], "tail=1");
  assert.deepEqual(await statuses(), ["Finished", "Pending result", "Pending result", "Pending result"]);
  const output = "Synthetic large output\n".repeat(12_000);
  const duplicate = toolResultEvent("both", "read", output), wrapper = toolResultEvent("wrapper", "bash", output, true);
  // Pi includes structuredContent only in the execution end, so its wrapper can carry readable status.
  const failure = toolResultEvent("missing-status", "write", "Write failed", true);
  const failedEnd = jsonLine(endTool("missing-status", "write", { content: failure.message.content, structuredContent: { output } }, true));
  await appendFile(log, jsonLines({ ...duplicate, type: "message_start" }, duplicate, { ...wrapper, type: "message_start" }, wrapper)
    + failedEnd + jsonLine(failure));
  await until(statuses, labels => labels[2] === "Error");
  assert.deepEqual(await statuses(), ["Finished", "Result recorded", "Error", "Pending result"], "use available status from the matching wrapper without guessing");
  assert.equal(await browser.evaluate(`document.querySelectorAll('${stream} .run-log > .run-row').length`), 0, "no duplicate diagnostics");

  await appendFile(log, rows("Catch-up activity", 526)); // 590 projected records including duplicate wrappers.
  await shows("Catch-up activity 526.");
  const failedRow = `${stream} .run-row:nth-child(3)`;
  await click(`${stream} .run-group > summary`);
  await click(`${failedRow} > summary`);
  const recordedLength = await until(() => browser.evaluate<number>(`{
    const links = document.querySelectorAll('${failedRow} .run-download');
    const span = links.length === 2 ? new URL(links[1].href).searchParams : null;
    span ? Number(span.get('end')) - Number(span.get('offset')) : 0;
  }`));
  assert.equal(recordedLength, Buffer.byteLength(failedEnd), "filling in status preserves the original execution result span");
  await click(`${failedRow} > summary`);
  const editRow = `${stream} .run-row:last-child`;
  await click(`${editRow} > summary`);
  await shows("synthetic-cap.md");
  const top = await browser.evaluate<number>(`{
    const view = document.querySelector('#pi-run-view');
    window.readRow = view.querySelector('${editRow}'); window.readArgs = window.readRow.querySelector('pre');
    window.readRow.querySelector('summary').focus({ preventScroll: true });
    getSelection().setBaseAndExtent(window.readArgs.firstChild, 4, window.readArgs.firstChild, 14);
    view.scrollTop = 100; view.scrollTop;
  }`);
  await appendFile(log, rows("Last retained activity", 10) + jsonLine(endTool("later", "edit", { output: "After the window" }))
    + rows("Unrendered activity", 20));
  await shows("Latest window is full");
  assert.equal(await prose(), 591);
  assert.deepEqual(await statuses(), ["Finished", "Result recorded", "Error", "Result not loaded"]);
  assert.equal(await browser.evaluate(`window.readRow.open && window.readArgs.isConnected
    && document.activeElement === window.readRow.querySelector('summary') && getSelection().anchorNode === window.readArgs.firstChild
    && document.querySelector('#pi-run-view').scrollTop === ${top}`), true, "reaching the limit preserves reading and selection");

  const stopped = requests.length;
  await appendFile(log, rows("More recorded activity", 65));
  await until(() => requests.length, n => n > stopped);
  assert.ok(requests.slice(stopped).every(query => query === "overview=1"));
  assert.equal(await prose(), 591, "overview polling does not accumulate timeline rows");
  await browser.evaluate(`document.querySelector('#pi-run-view').scrollTop = document.querySelector('#pi-run-view').scrollHeight`);
  assert.equal(await browser.evaluate("document.querySelector('#pi-run-jump').hidden"), false, "Jump is available even at the bottom of a full window");
  await click("#pi-run-jump");
  await shows("More recorded activity 65.");
  assert.equal(requests.at(-1), "tail=1");
  assert.equal(await prose(), 60);
  assert.equal(await browser.evaluate("window.readRow.isConnected"), false, "only the explicit jump replaces the live window");
  await click(".run-browse");
  await shows("First recorded activity");
  assert.equal(requests.at(-1), "", "Browse fetches the start of the same log");

  const nextPage = ".run-timeline > button:last-child";
  for (let i = 0; !await browser.evaluate(`document.querySelector('${nextPage}').hidden`); i++) {
    assert.ok(i < 25, "history paging makes progress");
    await click(nextPage);
    await until(() => browser.evaluate(`document.querySelector('${nextPage}').textContent !== 'Cancel scan'`));
  }
  await shows("More recorded activity 65.");
  const historical = await prose();
  // Arrive at EOF each time, so the historical stream would keep growing forever without the cap.
  for (let i = 1; i <= 10; i++) {
    await appendFile(log, rows(`Live page ${i}, row`, 57));
    await shows(`Live page ${i}, row 57.`);
  }
  await shows("Automatic updates paused at the window limit");
  assert.equal(await prose(), historical + 570, "history finishes the page containing the limit");
  const paused = requests.length;
  await appendFile(log, jsonLines(proseEvent("Recorded while history is paused"), startTool("not-recorded", "read", {})));
  active = false;
  await shows("Synthetic long run finished.");
  assert.ok(requests.length > paused && requests.slice(paused).every(query => query === "overview=1"));
  assert.equal(await prose(), historical + 570, "history also stops growing automatically, even on settlement");
  await click(nextPage);
  await shows("Recorded while history is paused");
  assert.equal(await prose(), historical + 571, "manual paging resumes from exactly the last rendered page");
  assert.equal((await statuses()).at(-1), "Result not recorded", "a settled EOF is final even after a capped seek");
  assert.equal(await browser.evaluate(`document.querySelector('${nextPage}').hidden`), true);
  assert.deepEqual(browser.errors, []);
});

test("Pi inspection keeps live payloads in place and drills into the actual delegate archive", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const config = fauxConfig(dir);
  const host = await openHost(config);
  const startedAt = Date.now();
  let active = true, polls = 0;
  const inspect = runInspector(dir, config.pi.repo, id => active && id === viewRun ? startedAt : undefined);
  const api = await startApi({ ...host, runs: { ...host.runs, inspect(id, action, query) {
    if (action === "inspect") polls++;
    return inspect(id, action, query);
  } } }, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const task = "Draft Calendar release notes and verify the Markdown example.";
  await root.commit(async tx => {
    await tx.appendEntry(root.id, { kind: "test", model: [{ role: "user", content: "Please draft the Calendar release notes and have a delegate verify the example.", timestamp: 0 }] });
    await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage([
      { type: "text", text: "I’ll ask Pi to draft the notes and check the reminder example before handing them back." },
      fauxToolCall("pi", { task }, { id: "calendar" }),
    ], { stopReason: "toolUse" })] });
    await tx.appendEntry(root.id, { kind: "test", model: [{
      role: "toolResult", toolName: "pi", toolCallId: "calendar", timestamp: 0, isError: false, details: { runId: viewRun },
      content: [{ type: "text", text: "The release notes describe the new reminder layout. The delegate verified the Markdown example and the project checks passed." }],
    }] });
  }, ctx);
  const runDir = join(dir, "logs", "runs", viewRun);
  const job = join(runDir, "delegates", viewJob);
  await mkdir(job, { recursive: true });
  const events = join(runDir, "events.jsonl"), child = join(job, viewChild);
  const parentEnd = jsonLine(endTool("read-notes", "read", { content: [{ type: "text", text: "Calendar reminders: choose 5, 10, or 30 minutes before an event." }] }));
  const delegateStart = startTool("calendar-review", "delegate", { profile: "worker", name: "release-check", task: "Verify the Calendar reminder example." });
  await writeFile(events, jsonLines(proseEvent("I’ll review the draft and ask a delegate to verify the example."),
    startTool("read-notes", "read", { path: "docs/calendar-release-notes.md" })) + parentEnd.slice(0, -3));
  const firstPromptPage = (task + "\n" + "Synthetic prompt line\n".repeat(500)).padEnd(32_767, " ");
  const secondPromptPage = "☃ second preview page\n" + "Synthetic continuation line\n".repeat(100);
  await writeFile(join(runDir, "prompt.md"), firstPromptPage + secondPromptPage);
  await writeFile(join(job, "prompt.md"), "Verify the Calendar reminder example.");
  const childEnd = jsonLine(endTool("test", "bash", { content: [{ type: "text", text: "Type check passed. Reminder example is valid." }], details: { exitCode: 0 } }));
  await writeFile(child, jsonLines(proseEvent("The sample uses a supported reminder offset. I’ll run the project checks."),
    startTool("test", "bash", { command: "npm run check" })) + childEnd.slice(0, -5));
  await writeFile(join(job, "child-1.log"), jsonLines(startTool("test", "bash", { command: "echo previous attempt" }),
    endTool("test", "bash", { content: [{ type: "text", text: "Previous attempt result" }] }), startTool("unmatched", "read", { path: "old.md" })));

  const browser = await openBrowser(t);
  const base = `http://127.0.0.1:${api.port}`;
  await browser.viewport(1480, 1080);
  await browser.navigate(base);
  await waitFor(browser, "the Calendar tool result", state => state.messages.some(message => message.includes("verified the Markdown example")));
  const click = (selector: string) => browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const scope = '.run-current:not([hidden])';
  const stream = `${scope} .run-stream:not([hidden])`;
  const parentTool = `${stream} .run-row:first-child`;
  const visible = () => browser.evaluate<string>(`document.querySelector('#pi-run').innerText`);
  const shows = (phrase: string) => until(visible, value => value.includes(phrase));
  const waitForPoll = (count: number) => until(() => polls, n => n > count);
  await click('.toolResult button[data-action="openPane"]');
  await shows("Tool activity");
  assert.equal(await browser.evaluate(`document.querySelector('${stream} .run-group').open || !!document.querySelector('#pi-run pre')`), false);
  await browser.evaluate(`document.querySelector('${stream} .run-group > summary').focus()`);
  await browser.key("Enter");
  await shows("Pending result");
  assert.equal(await browser.evaluate(`document.querySelector('${parentTool}').open`), false);
  await browser.evaluate(`document.querySelector('${parentTool} > summary').focus()`);
  await browser.key("Enter");
  await shows("docs/calendar-release-notes.md");
  assert.doesNotMatch(await visible(), /Calendar reminders: choose/);
  await browser.evaluate(`{
    const details = document.querySelector('${parentTool}');
    window.parentDetails = details;
    window.parentSummary = details.firstElementChild;
    window.parentArgs = details.querySelector('pre');
    window.parentText = window.parentArgs.firstChild;
    window.getSelection().setBaseAndExtent(window.parentText, 2, window.parentText, 14);
    window.parentChanges = 0;
    new MutationObserver(records => window.parentChanges += records.length).observe(details, { subtree: true, childList: true, characterData: true, attributes: true });
  }`);
  await waitForPoll(polls);
  assert.equal(await browser.evaluate("window.parentChanges"), 0);
  await appendFile(events, parentEnd.slice(-3) + jsonLines({ type: "message_end", message: {
    role: "toolResult", toolCallId: "read-notes", toolName: "read", content: [{ type: "text", text: "Calendar reminders: choose 5, 10, or 30 minutes before an event." }], isError: false,
  } }, delegateStart));
  await shows("Calendar reminders: choose 5, 10, or 30 minutes");
  assert.equal(await browser.evaluate(`window.parentDetails.open && window.parentArgs.isConnected
    && document.activeElement === window.parentSummary && window.getSelection().anchorNode === window.parentText`), true);

  // The list discovers the running job by its real directory even though no manifest or delegate result is present.
  await shows("Open delegate log · " + viewJob);
  assert.match(await visible(), /no job status recorded/);
  await click(`${scope} .run-delegate button`);
  await shows("The sample uses a supported reminder offset.");
  assert.match(await visible(), /Parent run/);
  await click(`${stream} .run-group > summary`);
  await click(`${parentTool} > summary`);
  await shows("npm run check");
  await shows("No result yet");
  assert.doesNotMatch(await visible(), /Previous attempt result/);
  await browser.evaluate(`{
    const details = document.querySelector('${parentTool}');
    window.childDetails = details;
    window.childArgs = details.querySelector('pre');
    details.firstElementChild.focus();
  }`);
  await appendFile(child, childEnd.slice(-5));
  await shows("Type check passed. Reminder example is valid.");
  assert.equal(await browser.evaluate(`window.childDetails.open && window.childArgs.isConnected && document.activeElement === window.childDetails.firstElementChild`), true);
  const chooseLog = (file: string) => browser.evaluate(`{
    const select = document.querySelector('${scope} select'); select.value = ${JSON.stringify(file)}; select.dispatchEvent(new Event('change'));
  }`);
  await chooseLog("child-1.log");
  await until(() => browser.evaluate(`!window.childDetails.getClientRects().length && !!document.querySelector('${stream} .run-group')`));
  await click(`${stream} .run-group > summary`);
  await click(`${parentTool} > summary`);
  await shows("Previous attempt result");
  assert.match(await visible(), /Result not recorded/);
  assert.doesNotMatch(await visible(), /Reminder example is valid|Pending result/);
  await chooseLog("");
  await shows("Type check passed. Reminder example is valid.");
  await browser.evaluate(`document.querySelector('${scope} select').focus();
    document.querySelector('#pi-run-view').scrollTop = document.querySelector('#pi-run-view').scrollHeight`);
  const intermediate = "child-1767319200500.log";
  await writeFile(join(job, intermediate), "x".repeat(270_000) + "\n" + jsonLine(proseEvent("A continuation queued the final check.")));
  await shows("A continuation queued the final check.");
  assert.equal(await browser.evaluate(`document.activeElement === document.querySelector('${scope} select')`), true);
  await click(`${scope} .run-browse`);
  assert.equal(await browser.evaluate(`document.querySelector('${scope} select').value`), intermediate);
  await chooseLog("");
  await shows("A continuation queued the final check.");
  const continuation = "child-1767319201000.log";
  await click("#pi-run-files");
  await writeFile(join(job, continuation), jsonLines(proseEvent("I continued the check after reviewing the Markdown example."),
    startTool("test", "bash", { command: "npm run check" })) + childEnd);
  await writeFile(join(job, "job.json"), JSON.stringify({ id: viewJob, profileName: "worker", execution: "stopped",
    invocation: { name: "release-check", task: "Verify the Calendar reminder example." }, summary: "The reminder example and type check passed.",
    finishedAt: "2026-01-02T10:01:00Z", usage: { input: 1024, output: 76, cost: 0.02 } }));
  await appendFile(events, jsonLines(endTool("calendar-review", "delegate", { details: { delegateResult: { id: viewJob } } }),
    proseEvent("The example passed verification. I’ve included it in the notes.")));
  await archivedPiRun(dir, viewRun, { summary: "Drafted the Calendar release notes and verified the reminder example.", durationMs: 72_000,
    usage: { cost: { total: 0.05 } }, usageComplete: true });
  active = false;
  await shows("completed");
  assert.equal(await browser.evaluate(`window.childDetails.open && !window.childDetails.getClientRects().length`), true);
  await click("#pi-run-timeline");
  await shows("I continued the check");
  await click(`${stream} .run-group > summary`);
  await click(`${parentTool} > summary`);
  await shows("Type check passed. Reminder example is valid.");
  await click("#pi-run-back");
  assert.equal(await browser.evaluate(`window.parentDetails.open && document.activeElement === document.querySelector('${scope} .run-delegate button')`), true);
  await shows("example passed verification");
  const exactCall = `${stream} .run-row:nth-child(2)`;
  await click(`${exactCall} > summary`);
  await shows("Open delegate log · release-check");
  await until(() => browser.evaluate(`document.querySelector('${exactCall} .run-tool-links button')?.textContent.includes('release-check')`));
  const ready = async () => {
    await browser.evaluate(`document.fonts.ready.then(() => true)`);
    await browser.evaluate(`window.getSelection().removeAllRanges(); document.querySelector('#pi-run-view').scrollTop = 0`);
  };
  if (process.env.PI_INSPECTOR_SCREENSHOTS) {
    await click(`${exactCall} > summary`);
    await ready();
    await browser.screenshot(join(process.env.PI_INSPECTOR_SCREENSHOTS, "pi-inspector-parent.png"));
    await click(`${exactCall} > summary`);
  }
  await click(`${exactCall} .run-tool-links button`);
  await shows("Type check passed. Reminder example is valid.");
  await shows("Last recorded: stopped");
  if (process.env.PI_INSPECTOR_SCREENSHOTS) {
    await ready();
    await browser.screenshot(join(process.env.PI_INSPECTOR_SCREENSHOTS, "pi-inspector-delegate.png"));
  }

  // Real navigation does not pull a Blob into the page or take the reader out of the inspector.
  const downloads = join(dir, "fixture-downloads");
  await mkdir(downloads);
  await browser.allowDownloads(downloads);
  await browser.evaluate(`document.querySelector('${parentTool} a.run-download').focus()`);
  await browser.key("Enter");
  const saved = await until(() => readFile(join(downloads, continuation), "utf8").catch(() => ""));
  assert.equal(saved, jsonLine(startTool("test", "bash", { command: "npm run check" })));
  await click("#pi-run-back");
  assert.equal(await browser.evaluate(`document.activeElement === document.querySelector('${exactCall} .run-tool-links button') && window.parentDetails.open`), true);

  // A failed or pending byte request leaves the old page and inner scroll in place. A successful
  // page change starts at the top, including when a UTF-8 character crosses the byte boundary.
  await click("#pi-run-files");
  await browser.evaluate(`{
    window.fixtureFetch = window.fetch;
    window.fetch = (url, init) => {
      if (new URL(url, location.origin).searchParams.get('offset') !== '32768') return window.fixtureFetch(url, init);
      if (!window.previewFailed) {
        window.previewFailed = true;
        return Promise.resolve(Response.json({ error: 'Temporary preview failure' }, { status: 503 }));
      }
      return new Promise(resolve => { window.releasePreview = () => resolve(window.fixtureFetch(url, init)); });
    };
    [...document.querySelectorAll('${scope} .run-artifacts summary')].find(row => row.textContent.includes('Task prompt')).click();
  }`);
  await shows("Recorded bytes 1–32768");
  const promptRow = `${scope} .run-artifacts details[open]`;
  const nextBytes = `${promptRow} .run-preview-controls button:first-of-type`;
  const restartBytes = `${promptRow} .run-preview-controls button:last-of-type`;
  const scrollPreview = () => browser.evaluate(`document.querySelector('${promptRow} pre').scrollTop = 100`);
  const previewTop = () => browser.evaluate(`document.querySelector('${promptRow} pre').scrollTop`);
  await scrollPreview();
  await click(nextBytes);
  await shows("Temporary preview failure");
  assert.equal(await previewTop(), 100);
  await click(restartBytes);
  await shows("Recorded bytes 1–32768");
  assert.equal(await previewTop(), 100, "reloading the same first page is not a page change");
  await click(nextBytes);
  await until(() => browser.evaluate(`typeof window.releasePreview === 'function'`));
  assert.equal(await previewTop(), 100);
  assert.equal(await browser.evaluate(`document.querySelector('${restartBytes}').ariaDisabled`), "true");
  await click(restartBytes);
  await browser.evaluate(`window.releasePreview(); window.fetch = window.fixtureFetch; undefined`);
  await shows("Recorded bytes 32769");
  assert.equal(await browser.evaluate(`document.querySelector('${promptRow} pre').textContent`), secondPromptPage);
  assert.equal(await previewTop(), 0);
  await scrollPreview();
  assert.equal(await previewTop(), 100);
  await click(restartBytes);
  await shows("Recorded bytes 1–32768");
  assert.equal(await previewTop(), 0, "restarting from a later page also resets inner scroll");
  await rm(join(runDir, "prompt.md"));
  const failedDownload = await browser.evaluate<string>(`{
    const link = document.querySelector('${promptRow} a.run-download'); link.focus(); link.href;
  }`);
  await browser.key("Enter");
  await until(() => browser.tabs(), tabs => tabs.includes(failedDownload));
  assert.equal(await browser.evaluate(`location.pathname === '/' && !document.querySelector('#pi-run').hidden`), true);
  assert.deepEqual(browser.errors, []);
});

test("child continuations preserve reading and pinning across tabs, and resume a settled backlog", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const config = fauxConfig(dir);
  const host = await openHost(config);
  const startedAt = Date.now();
  let active = true;
  const api = await startApi({ ...host, runs: { ...host.runs,
    inspect: runInspector(dir, config.pi.repo, id => active && id === viewRun ? startedAt : undefined),
  } }, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  await root.commit(tx => tx.appendEntry(root.id, { kind: "test", model: [{
    role: "toolResult", toolName: "pi", toolCallId: "continuations", timestamp: 0, isError: false,
    details: { runId: viewRun }, content: [{ type: "text", text: "Synthetic continuation fixture" }],
  }] }), ctx);
  const runDir = join(dir, "logs", "runs", viewRun);
  const job = join(runDir, "delegates", viewJob);
  await mkdir(job, { recursive: true });
  const first = "child-1.log", second = "child-2.log", third = "child-3.log", fourth = "child-4.log";
  const rows = (label: string, count: number) => jsonLines(...Array.from({ length: count }, (_, i) => proseEvent(`${label} row ${i + 1}.`)));
  const firstPage = rows("First attempt", 45) + jsonLines(startTool("notes", "read", { path: "synthetic-notes.md" }));
  await writeFile(join(job, first), firstPage);
  await writeFile(join(job, "prompt.md"), "Synthetic profile instructions\n".repeat(100));
  await writeFile(join(job, "job.json"), "{partial metadata");
  await writeFile(join(runDir, "events.jsonl"), jsonLine(endTool("delegate-fixture", "delegate", { details: { delegateResult: { id: viewJob } } })));

  const browser = await openBrowser(t);
  await browser.viewport(1100, 580);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  await waitFor(browser, "the synthetic tool result", state => state.messages.some(text => text.includes("Synthetic continuation fixture")));
  const scope = ".run-current:not([hidden])", stream = `${scope} .run-stream:not([hidden])`;
  const click = (selector: string) => browser.evaluate(`{
    const control = document.querySelector(${JSON.stringify(selector)}); control.focus({ preventScroll: true }); control.click();
  }`);
  const visible = () => browser.evaluate<string>(`document.querySelector('#pi-run').innerText`);
  const shows = (phrase: string) => until(visible, value => value.includes(phrase));
  const select = `${scope} select`;
  const choose = (file: string) => browser.evaluate(`{
    const control = document.querySelector('${select}'); control.focus({ preventScroll: true });
    control.value = ${JSON.stringify(file)}; control.dispatchEvent(new Event('change'));
  }`);
  const chosen = () => browser.evaluate<string>(`document.querySelector('${select}').value`);
  const read = () => browser.evaluate<{ top: number; atBottom: boolean; text: string; jump: boolean }>(`{
    const view = document.querySelector('#pi-run-view');
    ({ top: view.scrollTop, atBottom: view.scrollHeight - view.clientHeight - view.scrollTop <= 4,
      text: document.querySelector('${stream}')?.innerText ?? '', jump: !document.querySelector('#pi-run-jump').hidden });
  }`);
  const atLatest = (label: string) => until(read, state => state.text.includes(label) && state.atBottom && !state.jump);
  await click('.toolResult button[data-action="openPane"]');
  await shows("Open delegate log · " + viewJob);
  await shows("job metadata unreadable");
  await click(`${stream} .run-group > summary`);
  await click(`${stream} .run-row > summary`);
  const link = `${stream} .run-tool-links button`;
  assert.equal(await browser.evaluate(`{
    window.initialDelegateLink = document.querySelector('${link}'); window.initialDelegateLink.textContent;
  }`), "Open delegate log · " + viewJob);
  await click(link);
  await atLatest("First attempt row 45.");
  await shows("Job metadata unreadable");
  await click(`${stream} .run-group > summary`);
  await click(`${stream} .run-row > summary`);
  await shows("synthetic-notes.md");
  await browser.evaluate(`{
    const view = document.querySelector('#pi-run-view');
    view.focus({ preventScroll: true }); view.scrollTop = view.scrollHeight;
    const fetch = window.fetch;
    window.fetch = (url, init) => {
      const request = new URL(url, location.origin);
      return request.pathname.endsWith('/preview') && request.searchParams.get('offset') === '${Buffer.byteLength(firstPage)}'
        ? new Promise(resolve => { window.releaseFirstResult = () => { window.fetch = fetch; resolve(fetch(url, init)); }; })
        : fetch(url, init);
    };
  }`);
  await appendFile(join(job, first), jsonLine(endTool("notes", "read", { entries: Array(25).fill("Synthetic result line") })));
  await until(() => browser.evaluate(`typeof window.releaseFirstResult === 'function'`));
  await until(read, state => state.atBottom);
  await browser.evaluate(`window.releaseFirstResult()`);
  await shows("Synthetic result line");
  const afterPreview = await read();
  assert.equal(afterPreview.atBottom, true, "a delayed result preview keeps an unfocused follower at the bottom");
  assert.equal(afterPreview.jump, false);

  const visibleRecord = () => browser.evaluate<{ text: string; offset: number }>(`{
    const top = document.querySelector('#pi-run-view').getBoundingClientRect().top;
    const row = [...document.querySelectorAll('${stream} .run-prose')].find(row => row.getBoundingClientRect().bottom > top);
    ({ text: row.textContent, offset: row.getBoundingClientRect().top - top });
  }`);
  await browser.evaluate(`document.querySelector('#pi-run-view').scrollTop = 250`);
  const position = await until(read, state => state.top === 250 && state.jump);
  const record = await visibleRecord();
  await click("#pi-run-files");
  const raw = `${scope} .run-artifacts details[data-present="true"]`;
  await click(`${raw} > summary`); // Profile instructions (first present artifact).
  await shows("Synthetic profile instructions");
  await browser.evaluate(`document.querySelector('${raw} pre').scrollTop = 100`);
  await writeFile(join(job, "job.json"), JSON.stringify({ id: viewJob, invocation: {
    name: "Synthetic delegate", task: "The recorded delegate task\n".repeat(5),
  }, summary: "The recorded progress summary\n".repeat(5) }));
  await writeFile(join(job, second), rows("Second attempt", 3));
  await shows(second);
  assert.equal(await browser.evaluate(`document.querySelector('${raw} pre').scrollTop`), 100, "a live overview leaves inner scroll alone");
  await click("#pi-run-timeline");
  await shows(`Viewing ${first}. Choose ${second}`);
  const restored = await read();
  assert.equal(restored.text, position.text);
  assert.ok(restored.top > position.top, "the new metadata has moved the log down");
  const returned = await visibleRecord();
  assert.equal(returned.text, record.text, "restore the same visible record despite new metadata above it");
  assert.ok(Math.abs(returned.offset - record.offset) <= 1, "restore the same position in that record, to the nearest pixel");
  assert.equal(await chosen(), "");

  const filesButton = await browser.evaluate<{ x: number; y: number }>(`{
    const view = document.querySelector('#pi-run-view');
    view.querySelector('${stream} pre').focus();
    view.scrollTop = view.scrollHeight;
    const rect = document.querySelector('#pi-run-files').getBoundingClientRect();
    ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
  }`);
  await until(read, state => state.atBottom);
  assert.equal(await browser.evaluate(`document.activeElement.matches('${stream} pre') && getSelection().isCollapsed`), true);
  await browser.mouse("mousePressed", filesButton.x, filesButton.y);
  assert.equal(await browser.evaluate("document.activeElement.id"), "pi-run-files");
  await browser.mouse("mouseReleased", filesButton.x, filesButton.y);
  await writeFile(join(job, third), rows("Third attempt", 70));
  await shows(third);
  await click("#pi-run-timeline");
  await shows(`Viewing ${first}. Choose ${third}`);
  assert.equal((await read()).atBottom, true, "a focus-only pause survives clicking Files, even at the bottom");
  assert.equal(await chosen(), "");
  await click("#pi-run-jump");
  await atLatest("Third attempt row 70.");

  await click(`${scope} .run-browse`);
  await shows("Third attempt row 1.");
  await browser.evaluate(`document.querySelector('#pi-run-view').scrollTop = document.querySelector('#pi-run-view').scrollHeight`);
  await until(read, state => state.atBottom);
  await writeFile(join(job, fourth), rows("Fourth attempt", 3));
  await until(() => browser.evaluate(`!!document.querySelector('${select} option[value="${fourth}"]')`));
  assert.equal(await chosen(), third);
  const pinned = await read();
  assert.match(pinned.text, /Third attempt row 1\./);
  assert.doesNotMatch(pinned.text, /Fourth attempt/);
  await click("#pi-run-files");
  await shows(fourth);
  await click("#pi-run-timeline");
  assert.deepEqual(await read(), pinned, "a pinned log stays visible even while at the bottom and a newer continuation exists");

  await choose("");
  await atLatest("Fourth attempt row 3.");
  await browser.evaluate(`window.cachedChild = document.querySelector('${stream} .run-prose')`);
  await choose(third);
  await shows("Third attempt row 1.");
  await appendFile(join(job, fourth), "x".repeat(600_000) + "\n" + rows("Settled backlog", 183));
  await archivedPiRun(dir, viewRun, { summary: "Synthetic fixture completed." });
  active = false;
  await shows("completed");
  await choose("");
  const latest = await atLatest("Settled backlog row 183.");
  assert.equal((latest.text.match(/Settled backlog row \d+\./g) ?? []).length, 183);
  assert.equal(await browser.evaluate(`window.cachedChild === document.querySelector('${stream} .run-prose')`), true);
  await click("#pi-run-back");
  await until(() => browser.evaluate(`document.querySelector('${link}').textContent === 'Open delegate log · Synthetic delegate'`));
  assert.equal(await browser.evaluate(`document.activeElement === window.initialDelegateLink && window.initialDelegateLink === document.querySelector('${link}')`), true);
  assert.deepEqual(browser.errors, []);
});

test("one historical page seek crosses ignored delegate events within a visible request budget", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const config = fauxConfig(dir);
  const host = await openHost(config);
  const inspect = runInspector(dir, config.pi.repo, () => undefined);
  const cursors: string[] = [];
  const api = await startApi({ ...host, runs: { ...host.runs, inspect(id, action, query) {
    const cursor = query.get("cursor");
    if (action === "inspect" && query.get("log") === "child-1.log" && cursor) cursors.push(cursor);
    return inspect(id, action, query);
  } } }, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  await root.commit(tx => tx.appendEntry(root.id, { kind: "test", model: [{
    role: "toolResult", toolName: "pi", toolCallId: "ignored-windows", timestamp: 0, isError: false,
    details: { runId: viewRun }, content: [{ type: "text", text: "Synthetic historical delegate" }],
  }] }), ctx);
  const runDir = await archivedPiRun(dir, viewRun, { summary: "Synthetic scan fixture" });
  const job = join(runDir, "delegates", viewJob);
  await mkdir(job, { recursive: true });
  const rows = (label: string) => jsonLines(...Array.from({ length: 60 }, (_, i) => proseEvent(`${label} ${i + 1}`)));
  const ignored = jsonLine({ type: "tool_execution_update", partialResult: "x".repeat(1024) }).repeat(256);
  const oversized = jsonLines(
    { type: "tool_execution_update", partialResult: "x".repeat(400_000) },
    { type: "message_update", message: "y".repeat(330_000) },
  );
  await writeFile(join(job, "child-1.log"), rows("First visible page") + ignored.repeat(4) + oversized + rows("Next visible page")
    + ignored.repeat(30) + jsonLine(proseEvent("Final visible record")));
  await writeFile(join(job, viewChild), jsonLine(proseEvent("Newest continuation")));

  const browser = await openBrowser(t);
  await browser.viewport(1100, 580);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  await waitFor(browser, "the historical delegate fixture", state => state.messages.includes("Synthetic historical delegate"));
  const scope = ".run-current:not([hidden])";
  const visible = () => browser.evaluate<string>(`document.querySelector('#pi-run').innerText`);
  const shows = (phrase: string) => until(visible, value => value.includes(phrase));
  const click = (selector: string) => browser.evaluate(`{
    const control = document.querySelector(${JSON.stringify(selector)});
    control.focus({ preventScroll: true }); control.click();
  }`);
  await click('.toolResult button[data-action="openPane"]');
  await shows("Open delegate log");
  await click(`${scope} .run-delegate button`);
  await shows("Newest continuation");
  await browser.evaluate(`{
    const select = document.querySelector('${scope} select');
    select.value = 'child-1.log'; select.dispatchEvent(new Event('change'));
  }`);
  await shows("First visible page 60");
  const advance = `${scope} .run-timeline > button:last-child`;
  const oldBottom = await browser.evaluate(`{
    const view = document.querySelector('#pi-run-view');
    view.focus({ preventScroll: true }); view.scrollTop = view.scrollHeight; view.scrollTop;
  }`);
  // Simulate a browser that doesn't focus buttons on pointer activation.
  await browser.evaluate(`document.querySelector('${advance}').click()`);
  await shows("Next visible page 60");
  assert.ok(cursors.length > 3, "one seek advanced through multiple empty windows");
  assert.equal(await browser.evaluate(`document.querySelector('#pi-run-view').scrollTop`), oldBottom);
  assert.equal(await browser.evaluate(`document.activeElement.id`), "pi-run-view");
  assert.doesNotMatch(await visible(), /Large recorded event|Final visible record/);

  const beforeBudget = cursors.length;
  await click(advance);
  await shows("No recorded events in this scan");
  assert.equal(cursors.length - beforeBudget, 24, "a long gap stops at the advertised window budget");
  await click(advance);
  await shows("Final visible record");
  assert.equal(new Set(cursors).size, cursors.length, "the next seek resumes from the saved scan cursor");
  assert.equal(await browser.evaluate(`document.querySelector('${advance}').hidden`), true, "the seek reached the end");
  await click("#pi-run-jump");
  assert.equal(await browser.evaluate(`document.querySelector('#pi-run-jump').hidden`), true, "Jump to latest works from history");
  assert.equal(await browser.evaluate(`document.querySelector('${scope} select').value`), "child-1.log", "the historical attempt stays pinned");
  assert.deepEqual(browser.errors, []);
});

test("a published sandbox cannot read or navigate to Pi run artifacts", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const faux = fauxPages();
  const host = await openHost(fauxConfig(dir), { models: faux.models });
  let admitted = 0;
  const api = await startApi({ ...host, runs: { ...host.runs, inspect(...args) {
    admitted++;
    return host.runs.inspect(...args);
  } } }, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const archive = await archivedPiRun(dir, viewRun, {}, jsonLine(proseEvent("private synthetic archive")));
  await writeFile(join(archive, "prompt.md"), "private synthetic prompt");
  const prefix = piRunApiPath + viewRun;
  const { page } = await faux.publish(host, "root", { title: "Sandbox archive probe", interactive: true, html: `<!doctype html>
    <a id="download" href="${prefix}/download?file=prompt.md">Attempt download</a>
    <script>
      Promise.all([
        fetch('${prefix}/inspect', { headers: { '${piRunInspectionHeader}': '1' } }).then(() => 'readable', () => 'blocked'),
        fetch('${prefix}/preview?file=prompt.md', { mode: 'no-cors' }).then(r => r.type, () => 'blocked')
      ]).then(result => { window.probe = result; });
    </script>` });
  const browser = await openBrowser(t);
  const requested = await browser.watchRequests();
  const base = `http://127.0.0.1:${api.port}`;
  await browser.navigate(base + pagePath(page.id));
  const probe = await until(() => browser.evaluate<string[]>("window.probe"));
  assert.deepEqual(probe, ["blocked", "opaque"]);
  await browser.evaluate(`document.querySelector('#download').focus()`);
  await browser.key("Enter");
  await until(() => requested.includes(base + prefix + "/download?file=prompt.md"));
  // A user-activated same-host navigation from an opaque sandbox is still not a chat download.
  await sleep(400);
  assert.equal(admitted, 0);
});

test("an upgrade's report appears in the open transcript", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.harness.close(ctx); });
  await say(host, "root", "on main");
  const browser = await openBrowser(t);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  await waitFor(browser, "the main branch", value => value.messages.length === 2);

  const root = (await host.conversation("root"))!;
  await root.commit(tx => tx.appendEntry(root.id, { kind: upgradeEntryKind, data: { text: "Upgrade complete." } }), ctx);
  const after = await waitFor(browser, "the upgrade report", value => value.messages.length === 3);
  assert.deepEqual(after.messages, ["on main", "Faux reply: on main", "Upgrade complete."]);
  assert.deepEqual(browser.errors, []);
});

test("composer Enter starts a new line on touch-first input and sends on desktop", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const browser = await openBrowser(t);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  await waitFor(browser, "the main branch", state => state.current === "Main");

  const input = `document.getElementById('input')`;
  const touchFirst = `matchMedia('(hover: none) and (pointer: coarse)').matches`;
  assert.equal(await browser.evaluate(touchFirst), false);
  await browser.evaluate(`${input}.focus(); ${input}.value = 'first';`);
  await browser.key("Enter", 8); // DevTools uses bit 8 for Shift.
  assert.equal(await browser.evaluate(`${input}.value`), "first\n");

  // Synthetic keydowns exercise modifier and IME flags without changing the draft.
  for (const [init, prevented, submitted] of [
    [{ shiftKey: true, ctrlKey: true, metaKey: true }, false, false],
    [{ altKey: true }, false, false],
    [{ isComposing: true }, false, false],
    [{ keyCode: 229 }, false, false],
    [{ repeat: true }, true, false],
    [{ ctrlKey: true }, true, true],
    [{ metaKey: true }, true, true],
  ]) {
    const result = await browser.evaluate(`(() => {
      const input = ${input};
      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...${JSON.stringify(init)} });
      let submitted = false;
      input.form.requestSubmit = () => { submitted = true; };
      try { input.dispatchEvent(event); } finally { delete input.form.requestSubmit; }
      return [event.defaultPrevented, submitted];
    })()`);
    assert.deepEqual(result, [prevented, submitted], JSON.stringify(init));
  }

  await browser.evaluate(`${input}.value += 'second';`);
  await browser.key("Enter");
  const after = await waitFor(browser, "the sent multiline draft", state => state.messages.length === 2);
  assert.equal(after.messages[0], "first\nsecond");

  // Change the primary input without reloading or resizing the page.
  await browser.emulateTouch();
  assert.equal(await browser.evaluate(touchFirst), true);
  const draftCleared = () => until(() => browser.evaluate(`${input}.value === ''`));
  await draftCleared();
  await browser.evaluate(`
    window.submitEvents = 0;
    ${input}.form.addEventListener('submit', () => { window.submitEvents++; });
    ${input}.value = 'touch first';
    ${input}.focus();
  `);
  await browser.key("Enter");
  assert.deepEqual(await browser.evaluate(`[${input}.value, window.submitEvents]`), ["touch first\n", 0]);
  await browser.evaluate(`${input}.value += 'touch second'; document.getElementById('send').click()`);
  const clicked = await waitFor(browser, "the multiline draft sent by the button", state => state.messages.length === 4);
  assert.equal(clicked.messages[2], "touch first\ntouch second");

  let count = 4;
  for (const [modifier, name] of [[2, "Ctrl"], [4, "Cmd"]] as const) { // DevTools bits for Ctrl and Meta.
    await draftCleared();
    await browser.evaluate(`${input}.value = '${name} shortcut'; ${input}.focus()`);
    await browser.key("Enter", modifier);
    count += 2;
    const sent = await waitFor(browser, `the draft sent by ${name}+Enter`, state => state.messages.length === count);
    assert.equal(sent.messages[count - 2], `${name} shortcut`);
  }
  assert.deepEqual(browser.errors, []);
});

test("the four-button composer stays square, expands in place, and keeps Send and Abort independent", { skip: !chrome, timeout: 60_000 }, async t => {
  const faux = fauxProvider();
  const release = Promise.withResolvers<void>();
  faux.setResponses([fauxAssistantMessage("Draft received"), async (_context, options) => {
    const signal = options?.signal;
    if (signal && !signal.aborted) await Promise.race([release.promise, new Promise<void>(resolve => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    })]);
    return fauxAssistantMessage("This reply should be aborted");
  }]);
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(await fixture(t)), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { release.resolve(); await api.close(); await host.close(); });
  const browser = await openBrowser(t);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  await waitFor(browser, "the main branch", state => state.current === "Main");

  const draft = "First line\nSecond line";
  await browser.evaluate(`
    window.draftBox = document.querySelector('#input');
    draftBox.value = ${JSON.stringify(draft)};
    draftBox.setSelectionRange(2, 7, 'backward');
    draftBox.focus();
    window.submitEvents = 0;
    draftBox.form.addEventListener('submit', () => { window.submitEvents++; });
  `);
  const toggle = "#expand";
  const expanded = () => browser.evaluate(`document.querySelector('#expand').ariaExpanded`);
  const abortDisabled = () => browser.evaluate<boolean>(`document.querySelector('#abort').disabled`);
  const focus = () => browser.evaluate("document.activeElement.id");
  const iconPath = () => browser.evaluate(`document.querySelector('#expand path').getAttribute('d')`);
  const assertActions = (label: string) =>
    assertIconButtons(browser, "#actions button", ["Send", "Abort", "Attach files", label], ["submit", "button", "button", "button"]);
  assert.equal(await browser.evaluate(`document.querySelector('#expand').getAttribute('aria-controls')`), "input");
  assert.equal(await expanded(), "false");
  assert.ok(await abortDisabled());
  await assertActions("Expand message box");
  const expandPath = await iconPath();

  type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };
  const layout = () => browser.evaluate<[Box, Box, Box, Box, Box, Box, Box]>(`['#input', '#send', '#abort', '#attach', '#expand', '#actions', '#transcript']
    .map(selector => document.querySelector(selector).getBoundingClientRect().toJSON())`);
  const fills = () => browser.evaluate(`Array.from(document.querySelectorAll('#actions button'), button => getComputedStyle(button).backgroundColor)`);
  const idleFills = await fills();
  assert.deepEqual((idleFills as string[]).filter((_fill, i) => i !== 1), ["rgb(115, 216, 232)", "rgb(188, 226, 155)", "rgb(181, 164, 227)"]);
  assert.equal(await browser.evaluate(`Array.from(document.querySelectorAll('#actions button')).every(button => {
    const icon = button.querySelector('svg').getBoundingClientRect();
    return icon.width === 22 && icon.height === 22 && getComputedStyle(button).color === 'rgb(22, 37, 29)';
  })`), true, "all four 22px glyphs use Pine, including the idle Stop square");
  for (const [width, height] of [[1280, 720], [390, 780], [320, 540], [320, 400], [568, 320]]) {
    const desktop = width === 1280;
    await browser.viewport(width, height);
    if (!desktop) await browser.emulateTouch();
    const [input, send, abort, attach, resize, cluster] = await layout();
    for (const target of [send, abort, attach, resize]) {
      assert.ok(target.width >= 44 && target.height >= 44, `touch target at ${width}×${height}`);
      assert.ok(target.left >= 0 && target.right <= width && target.top >= 0 && target.bottom <= height);
    }
    assert.equal(cluster.width, cluster.height);
    assert.equal(send.right, abort.left);
    assert.equal(attach.right, resize.left);
    assert.equal(send.bottom, attach.top);
    assert.equal(abort.bottom, resize.top);
    assert.equal(send.left, attach.left);
    assert.equal(abort.right, resize.right);
    assert.equal(input.bottom, cluster.bottom);

    if (desktop) {
      // Native Tab order skips disabled Abort; keyboard activation keeps focus on the toggle.
      await browser.key("Tab");
      assert.equal(await focus(), "send");
      await browser.key("Tab");
      assert.equal(await focus(), "attach");
      assert.equal(await browser.evaluate(`document.querySelector('#attach').matches(':focus-visible')`), true);
      await browser.key("Tab");
      assert.equal(await focus(), "expand");
      assert.equal(await browser.evaluate(`document.querySelector('#expand').matches(':focus-visible')`), true);
      await browser.key("Enter");
    } else {
      await browser.evaluate("draftBox.focus()");
      await touchButton(browser, toggle);
    }
    assert.equal(await focus(), desktop ? "expand" : "input");
    assert.equal(await expanded(), "true");
    assert.notEqual(await iconPath(), expandPath);
    await assertActions("Collapse message box");
    const [larger, sendAfter, abortAfter, attachAfter, resizeAfter, clusterAfter, transcript] = await layout();
    assert.ok(larger.top < input.top && larger.bottom === input.bottom && larger.width === input.width,
      `textarea should grow upward at ${width}×${height}: ${JSON.stringify({ input, larger })}`);
    assert.deepEqual([sendAfter, abortAfter, attachAfter, resizeAfter, clusterAfter], [send, abort, attach, resize, cluster]);
    assert.ok(transcript.height >= (height <= 400 ? 48 : 96), `room to read at ${width}×${height}`);
    assert.ok(await abortDisabled());

    if (desktop) await browser.key("Enter");
    else {
      await browser.evaluate("draftBox.blur()");
      await touchButton(browser, toggle);
      assert.notEqual(await focus(), "input", "toggling with an idle textarea does not focus it");
    }
    assert.equal(await expanded(), "false");
    assert.equal(await iconPath(), expandPath);
    assert.deepEqual((await layout())[0], input);
    assert.deepEqual(await browser.evaluate(`[
      draftBox === document.querySelector('#input'), draftBox.value, draftBox.selectionStart, draftBox.selectionEnd,
      draftBox.selectionDirection, window.submitEvents,
    ]`), [true, draft, 2, 7, "backward", 0]);
  }
  await assertActions("Expand message box");

  await browser.viewport(390, 780);
  await touchButton(browser, "#send");
  const sent = await waitFor(browser, "one sent draft and its Faux reply", state => state.messages.length === 2);
  assert.deepEqual(sent.messages, [draft, "Draft received"]);
  assert.equal(faux.state.callCount, 1);
  assert.equal(await browser.evaluate("window.submitEvents"), 1);

  const run = await host.submit((await host.conversation("root"))!, { type: "input", content: "Stop this run" });
  await until(() => faux.state.callCount === 2);
  await until(async () => !(await abortDisabled()));
  assert.equal((await fills() as string[])[1], "rgb(227, 165, 184)");
  assert.notEqual((idleFills as string[])[1], "rgb(227, 165, 184)");
  await touchButton(browser, toggle);
  assert.equal(await expanded(), "true");
  assert.equal(await abortDisabled(), false);
  await touchButton(browser, "#abort");
  await until(abortDisabled);
  assert.equal((await run.wait(ctx)).status, "unanswered");
  assert.equal(await expanded(), "true");
  assert.deepEqual(browser.errors, []);
});

test("the attachment picker keeps drafts and retries on their own branch; user cards survive reload", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const csv = join(dir, "sample-inventory.csv");
  const discarded = join(dir, "remove-me.txt");
  const notes = join(dir, "inventory-notes.txt");
  await writeFile(csv, "item,quantity\napples,4\npears,7\n");
  await writeFile(discarded, "Not part of the message.\n");
  await writeFile(notes, "Quantities in this sample are illustrative.\n");
  const models = createModels();
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("I found two rows in the sample: 4 apples and 7 pears."), fauxAssistantMessage("I received the notes.")]);
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(dir), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const project = await host.newBranch("Inventory review");
  const reference = await host.newBranch("Reference");
  const base = `http://127.0.0.1:${api.port}/`;
  const url = `${base}#${project.id}`;
  const browser = await openBrowser(t);
  await browser.viewport(1152, 680);
  await browser.navigate(url);
  await waitFor(browser, "the inventory branch", state => state.current === project.title);
  const pick = (...files: string[]) => browser.chooseFiles(() => activate(browser, "#attach"), files);
  const draftText = (text: string) => browser.evaluate(`{
    const input = document.querySelector('#input');
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input'));
  }`);
  const draftFiles = () => browser.evaluate<string[]>(`[...document.querySelectorAll('#draft-files li span')].map(node => node.textContent)`);
  const draftLength = () => browser.evaluate<number>(`document.querySelector('#input').value.length`);
  const go = async (id: number, title: string) => {
    await browser.evaluate(`document.querySelector('li[data-branch="${id}"] .branch-item').click()`);
    await waitFor(browser, title, state => state.current === title);
  };
  await browser.evaluate(`(() => {
    const fetchNormally = window.fetch;
    window.fetch = async (url, options) => {
      const response = await fetchNormally(url, options);
      if (options?.headers?.['x-aipatty-filename'] === 'sample-inventory.csv') {
        await new Promise(resolve => { window.releaseUpload = resolve; });
      }
      if (String(url).endsWith('/messages') && JSON.parse(options.body).attachments?.length) {
        await new Promise(resolve => { window.releaseSend = resolve; });
        throw new TypeError('Synthetic lost send acknowledgement');
      }
      return response;
    };
  })()`);
  await draftText("Please check the sample inventory.");
  await pick(csv, discarded);
  await until(draftFiles, files => files.some(label => label.includes("remove-me.txt") && !label.includes("Uploading")));
  assert.equal(await browser.evaluate("document.querySelector('#send').disabled"), true);
  await activate(browser, '#draft-files button[title="Remove remove-me.txt"]');
  await until(() => readdir(join(dir, "uploads", ".tmp")), files => files.length === 1);
  await go(reference.id, reference.title);
  assert.deepEqual(await draftFiles(), []);
  assert.equal(await draftLength(), 0, "text about an attachment does not follow the branch switch");
  await until(() => browser.evaluate("typeof window.releaseUpload === 'function'"));
  await browser.evaluate("window.releaseUpload()");
  await go(project.id, project.title);
  await until(draftFiles, files => files.length === 1 && files[0] === "sample-inventory.csv · 31 B");
  assert.equal(await browser.evaluate("document.querySelector('#input').value"), "Please check the sample inventory.");
  await activate(browser, "#send");
  await until(() => browser.evaluate("typeof window.releaseSend === 'function'"));
  await waitFor(browser, "the accepted user message", state => state.messages.some(body => body.includes("Please check")));
  await go(reference.id, reference.title);
  await draftText("Draft on a different branch");
  await browser.evaluate("window.releaseSend()");
  assert.deepEqual(await draftFiles(), []);
  assert.equal(await browser.evaluate("document.querySelector('#input').value"), "Draft on a different branch");
  assert.equal(await browser.evaluate("document.querySelectorAll('#entries .sent-files:not([hidden])').length"), 0);
  await go(project.id, project.title);
  await until(() => browser.evaluate("document.querySelector('#draft-status').textContent.includes('lost send acknowledgement')"));
  await browser.navigate("about:blank");
  await browser.navigate(url);
  await until(draftFiles, files => files.length === 1);
  const sentFiles = () => browser.evaluate<string[]>(`[...document.querySelectorAll('#entries .user .sent-files button')].map(node => node.textContent)`);
  assert.deepEqual(await until(sentFiles, files => files.length === 1), ["sample-inventory.csv · 31 B"]);
  await activate(browser, "#send");
  await until(draftFiles, files => files.length === 0);
  assert.equal(faux.state.callCount, 1, "the retry after a lost response did not start another user turn");
  assert.deepEqual(await sentFiles(), ["sample-inventory.csv · 31 B"]);
  assert.equal(await draftLength(), 0);
  const downloads = join(dir, "downloads");
  await browser.allowDownloads(downloads);
  await activate(browser, '.sent-files button[title="Download sample-inventory.csv"]');
  assert.equal(await until(() => readFile(join(downloads, "sample-inventory.csv"), "utf8").catch(() => "")), await readFile(csv, "utf8"));
  assert.equal(await browser.evaluate("location.href"), url);

  await pick(notes);
  await until(draftFiles, files => files.length === 1 && !files[0].includes("Uploading"));
  // Optional PR evidence; captures only fixture content and never uses a real conversation.
  if (process.env.ATTACHMENT_SCREENSHOTS) {
    await draftText("Notes for the next pass.");
    await browser.evaluate("document.fonts.ready.then(() => document.activeElement.blur())");
    await browser.screenshot(join(process.env.ATTACHMENT_SCREENSHOTS, "chat-attachments-desktop.png"));
    await browser.viewport(390, 720);
    await browser.emulateTouch();
    await browser.screenshot(join(process.env.ATTACHMENT_SCREENSHOTS, "chat-attachments-phone.png"));
    await draftText("");
  }
  await browser.viewport(568, 320);
  await browser.emulateTouch();
  await touchButton(browser, "#send");
  await until(sentFiles, files => files.length === 2);
  await waitFor(browser, "the file-only reply", state => state.messages.includes("I received the notes."));
  assert.deepEqual(await browser.evaluate(`Array.from(document.querySelectorAll('#entries .user')).map(node => [
    node.querySelector('.card-body').textContent, node.querySelector('.sent-files button')?.title,
  ])`), [["Please check the sample inventory.\n", "Download sample-inventory.csv"], ["", "Download inventory-notes.txt"]]);
  assert.equal(await browser.evaluate("document.querySelectorAll('#entries .assistant .sent-files:not([hidden])').length"), 0);

  await browser.viewport(1152, 680);
  const main = (await host.conversation("root"))!.id;
  await go(main, "Main");
  await browser.evaluate(`{
    const original = Storage.prototype.setItem;
    window.restoreStorage = () => { Storage.prototype.setItem = original; };
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith('aipatty.attachment-draft.')) throw new DOMException('fixture quota', 'QuotaExceededError');
      return original.call(this, key, value);
    };
  }`);
  await pick(notes);
  await until(() => browser.evaluate("document.querySelector('#draft-status').textContent.includes('could not save the draft')"));
  await browser.evaluate("window.restoreStorage()");
  await draftText("Main's attached draft.");
  assert.equal(await browser.evaluate("document.querySelector('#draft-status').hidden"), true);
  await go(reference.id, reference.title);
  await draftText("Copy my unsent text from Reference.");
  await browser.evaluate(`{
    const original = window.fetch;
    window.fetch = async (...args) => {
      if (String(args[0]).endsWith('/archive')) await new Promise(resolve => { window.releaseArchive = resolve; });
      return original(...args);
    };
    window.confirm = () => true;
    document.querySelector('#archive').click();
  }`);
  await until(() => browser.evaluate("typeof window.releaseArchive === 'function'"));
  await go(main, "Main");
  await browser.evaluate("window.releaseArchive()");
  await until(() => browser.evaluate("document.querySelector('#notice').textContent.includes('Copy my unsent text from Reference.')"));
  assert.equal(await browser.evaluate("document.querySelector('#input').value"), "Main's attached draft.");
  assert.match((await draftFiles())[0], /inventory-notes.txt/);

  await browser.evaluate(`sessionStorage.setItem('aipatty.attachment-draft.${main}', '{broken')`);
  await browser.navigate("about:blank");
  await browser.navigate(`${base}#${main}`);
  await until(() => browser.evaluate("document.querySelector('#draft-status').textContent.includes('could not restore')"));
  assert.equal(await browser.evaluate("document.querySelector('#send').disabled"), false, "an unreadable saved draft doesn't block chat");
  assert.deepEqual(browser.errors, []);
});

test("chat schedules at once and branch overflow manages schedules while busy on desktop and phone", { skip: !chrome, timeout: 60_000 }, async t => {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const content = "Review the autumn garden plan.\nList three next steps for the <sample> beds.";
  const once = "Check the seed inventory before ordering more.";
  const recurringAsk = "Every weekday at 9 a.m. New York time, review the autumn garden plan and list three next steps for the sample beds.";
  const oneShotAsk = "On November 5, 2030 at 4 p.m. New York time, check the seed inventory before ordering more.";
  const busyAsk = "Summarize our garden notes so far.";
  const zone = "America/New_York";
  const call = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  const respond: FauxResponseFactory = async ({ messages }) => {
    const last = messages.at(-1)!;
    const text = messageText(last);
    if (last.role === "user") {
      if (text === recurringAsk) return call("schedule_prompt", { content, time: { kind: "recurring", pattern: "weekdays", time: "09:00", zone } });
      if (text === oneShotAsk) return call("schedule_prompt", { content: once, time: { kind: "local", local: "2030-11-05T16:00", zone } });
      if (text === busyAsk) { entered.resolve(); await finish.promise; }
      return fauxAssistantMessage("Here are your next steps for the sample garden.");
    }
    if (last.role === "toolResult") {
      assert.equal(last.isError, false, text);
      const receipt = JSON.parse(text);
      if (last.toolName === "schedule_prompt") return fauxAssistantMessage(`Scheduled #${receipt.id}. Next run: ${receipt.nextRun}.`);
    }
    return fauxAssistantMessage("Fixture complete.");
  };
  faux.setResponses(Array.from({ length: 20 }, () => respond));
  let now = Date.parse("2030-11-01T18:00:00Z");
  const host = await openHost(fauxConfig(await fixture(t)), { models, now: () => now, scheduleClockCheckMs: 25 });
  const api = await startApi(host, health, 0);
  t.after(async () => { finish.resolve(); await api.close(); await host.close(); });
  const garden = await host.newBranch("Garden planning");
  const reference = await host.newBranch("Reference notes");
  const branch = (await host.conversation(String(garden.id)))!;
  const browser = await openBrowser(t);
  await browser.viewport(1120, 920);
  await browser.locale("en_US");
  await browser.timezone(zone);
  const url = `http://127.0.0.1:${api.port}/#${garden.id}`;
  await browser.navigate(url);
  await waitFor(browser, garden.title, state => state.current === garden.title);
  const input = `document.querySelector('#input')`;
  const draft = (value: string) => browser.evaluate(`${input}.value = ${JSON.stringify(value)}; ${input}.dispatchEvent(new Event('input'))`);
  const send = async (text: string) => { await draft(text); await activate(browser, "#send"); };
  const composer = () => browser.evaluate<string[]>(`[...document.querySelectorAll('#composer button')].map(button => button.id).sort()`);
  const focus = () => browser.evaluate<string>(`document.activeElement.id`);
  const screenshot = async (name: string) => {
    if (process.env.SCHEDULE_SCREENSHOTS) {
      await browser.evaluate("document.fonts.ready.then(() => document.activeElement.blur())");
      await browser.screenshot(join(process.env.SCHEDULE_SCREENSHOTS, name));
    }
  };
  assert.deepEqual(await composer(), ["abort", "attach", "expand", "send"]);
  await send(recurringAsk);
  const [{ id: seriesId, dueAt }] = await until(() => host.listSchedules(branch).then(result => result.jobs), jobs => jobs.length === 1);
  await waitFor(browser, "the armed series", state => state.messages.some(text =>
    text.includes(`Scheduled #${seriesId}. Next run: 2030-11-04 09:00 UTC-05:00 (America/New_York).`)));
  assert.equal(dueAt, Date.parse("2030-11-04T14:00:00Z"));
  await branch.waitForIdle(ctx);
  await screenshot("scheduled-prompt-chat.png");
  await send(oneShotAsk);
  const [, oneShot] = await until(() => host.listSchedules(branch).then(result => result.jobs), jobs => jobs.length === 2);
  await waitFor(browser, "the armed one-shot", state => state.messages.some(text => text.includes(`Scheduled #${oneShot.id}.`)));
  assert.equal(oneShot.dueAt, Date.parse("2030-11-05T21:00:00Z"));

  // Keyboard-only disclosure and dialog, including focus return and branch-scoped reads.
  await browser.evaluate("document.querySelector('#branch-more').focus()");
  await browser.key("Enter");
  assert.equal(await focus(), "schedules");
  assert.equal(await browser.evaluate(`document.querySelector('#branch-more').ariaExpanded`), "true");
  await browser.key("Escape");
  assert.equal(await focus(), "branch-more");
  await browser.key("Enter");
  await browser.key("Enter");
  assert.equal(await focus(), "schedules-close");
  const jobs = () => browser.evaluate<string>(`document.querySelector('#schedule-jobs').textContent`);
  assert.match(await until(jobs, text => text.includes(once)), /Next: Nov 4, 2030, 9:00 AM GMT-5/);
  assert.equal(await browser.evaluate(`document.querySelector('#schedule-jobs sample')`), null);
  await browser.key("Escape");
  assert.equal(await focus(), "branch-more");
  await activate(browser, `li[data-branch="${reference.id}"] .branch-item`);
  await waitFor(browser, reference.title, state => state.current === reference.title);
  await activate(browser, "#branch-more");
  await activate(browser, "#schedules");
  await until(() => browser.evaluate(`document.querySelector('#schedules-status').textContent.includes('No scheduled prompts')`));
  assert.equal(await jobs(), "");
  await browser.key("Escape");
  await activate(browser, `li[data-branch="${garden.id}"] .branch-item`);
  await waitFor(browser, garden.title, state => state.current === garden.title);

  // Simulate a wall-time jump without firing or re-arming Durable's ordinary timer.
  now = dueAt + 5_000;
  const card = () => browser.evaluate<{ label: string; body: string; markup: number }>(`(() => {
    const node = Array.from(document.querySelectorAll('#entries .user')).find(card => card.querySelector('.role').textContent === 'Scheduled prompt');
    return node && { label: node.querySelector('.role').textContent, body: node.querySelector('.card-body').textContent.trim(), markup: node.querySelectorAll('sample').length };
  })()`);
  assert.deepEqual(await until(card), { label: "Scheduled prompt", body: content, markup: 0 });
  await branch.waitForIdle(ctx);
  await browser.viewport(390, 660);
  await browser.emulateTouch();
  assert.deepEqual(await composer(), ["abort", "attach", "expand", "send"]);
  await send(busyAsk);
  await entered.promise;
  await draft("Unsent garden note");
  await activate(browser, "#branch-more");
  await activate(browser, "#schedules");
  await until(jobs, text => text.includes("Submitted to chat") && text.includes(once));
  assert.match(await jobs(), /Weekdays \(Mon–Fri\) at 09:00 \(America\/New_York\).*Pending · #\d+.*Next: Nov 5, 2030.*GMT-5.*Last: Nov 4, 2030/s);
  assert.match(await browser.evaluate<string>(`document.querySelector('#schedules-branch').textContent`), new RegExp(`Branch #${garden.id} · Garden planning`));
  assert.equal(await browser.evaluate(`document.querySelector('#schedules-dialog').getBoundingClientRect().right <= innerWidth`), true);
  await screenshot("scheduled-prompt-upcoming.png");
  const modelCalls = faux.state.callCount;
  await activate(browser, `[data-key="cancel-${seriesId}"]`);
  await until(jobs, text => text.includes(`Cancelled · #${seriesId}`));
  assert.equal(faux.state.callCount, modelCalls);
  assert.equal((await host.branch(branch)).busy, true);
  assert.equal((await host.listSchedules(branch)).jobs.find(job => job.id === seriesId)?.last?.status, "submitted");
  await activate(browser, "#schedules-close");
  assert.equal(await browser.evaluate(`${input}.value`), "Unsent garden note");
  finish.resolve();
  await branch.waitForIdle(ctx);
  await browser.navigate("about:blank");
  await browser.navigate(url);
  assert.deepEqual(await until(card), { label: "Scheduled prompt", body: content, markup: 0 });
  await browser.evaluate(`window.prompt = () => 'autumn garden plan'; document.querySelector('#search').click()`);
  await until(() => browser.evaluate<string>(`document.querySelector('#notice').textContent`),
    text => /Scheduled prompt:\s+Review the autumn garden plan\./.test(text));

  // Project a failed series into the dialog; the schedule integration tests cover actual dispatch faults.
  const series = (await host.listSchedules(branch)).jobs.find(job => job.id === seriesId)!;
  t.mock.method(host, "listSchedules", async () => ({ jobs: [{ ...series, status: "failed" }] }));
  await activate(browser, "#branch-more");
  await activate(browser, "#schedules");
  await until(jobs, text => text.includes(`Failed · not posted · #${seriesId}`)
    && text.includes(`No future runs. Check the server log for task #${seriesId}, then schedule it again in chat if needed.`));
  assert.deepEqual(browser.errors, []);
});

test("schedule sidebar routes and manages other branches, with real saves and drafts on desktop and phone", { skip: !chrome, timeout: 60_000 }, async t => {
  const now = Date.parse("2030-11-01T18:00:00Z");
  const zone = "America/New_York";
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("Your garden and workshop notes are ready."), async () => {
    entered.resolve();
    await finish.promise;
    return fauxAssistantMessage("Checked the autumn notes.");
  }]);
  const host = await openHost(fauxConfig(await fixture(t)), { models, now: () => now });
  const api = await startApi(host, health, 0);
  t.after(async () => { finish.resolve(); await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const initial = await host.submit(root, { type: "input", content: "Keep the garden and workshop plans in separate conversations." });
  await initial.wait(ctx);
  const garden = await host.fork(root, { title: "Garden planning" });
  await host.newBranch("Reference notes");
  const branch = (await host.conversation(String(garden.id)))!;
  const busy = "Summarize the autumn notes.";
  await host.submit(branch, { type: "input", content: busy });
  await entered.promise;
  const task = scheduling(async () => { throw new Error("Only the fixture task shape is used"); }, () => { throw new Error(); }).task;
  const oneAt = Date.parse("2030-11-03T05:30:00Z");
  const onePrompt = "Check seeds.\nCheck pots.";
  const one = await branch.commit(tx => createScheduleTask(tx, task, branch.id, { key: "seeds", content: onePrompt, dueAt: oneAt, zone }), ctx);
  const series = await branch.commit(tx => createScheduleTask(tx, task, branch.id, {
    key: "beds", content: "Review the autumn garden plan.\nList three next steps for the sample beds.",
    dueAt: Date.parse("2030-11-04T14:00:00Z"), zone, recurrence: { pattern: "weekdays", time: "09:00", zone, startDate: "2030-11-04" },
  }), ctx);
  await root.commit(tx => createScheduleTask(tx, task, root.id, {
    key: "workshop", content: "Review the sample workshop plan.", dueAt: Date.parse("2030-11-05T16:00:00Z"), zone,
  }), ctx);

  const browser = await openBrowser(t);
  await browser.viewport(1120, 920);
  await browser.locale("en_US");
  await browser.timezone(zone);
  const atOrigin = `http://127.0.0.1:${api.port}`;
  const stopSeeding = await browser.onNewDocument(`if (location.origin === ${JSON.stringify(atOrigin)}) {
    sessionStorage.setItem('aipatty.attachment-draft.${garden.id}', JSON.stringify({ files: [], text: 'Saved garden draft', keepText: true }));
  }`);
  await browser.navigate(`${atOrigin}/#${root.id}`);
  await stopSeeding();
  await waitFor(browser, "the root branch", state => state.hash === `#${root.id}` && state.messages.includes("Your garden and workshop notes are ready."));
  const select = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
  const value = (selector: string) => browser.evaluate<string>(`${select(selector)}.value`);
  const change = (selector: string, text: string, event = "change") => browser.evaluate(
    `${select(selector)}.value = ${JSON.stringify(text)}; ${select(selector)}.dispatchEvent(new Event(${JSON.stringify(event)}))`);
  const text = (selector: string) => browser.evaluate<string>(`${select(selector)}?.textContent`);
  const screenshot = async (name: string) => {
    if (process.env.SCHEDULE_SCREENSHOTS) {
      await browser.evaluate("document.fonts.ready");
      await browser.screenshot(join(process.env.SCHEDULE_SCREENSHOTS, name));
    }
  };
  const svg = "document.querySelector('.branch-edges path').getAttribute('d')";
  const edge = await until(() => browser.evaluate<string | undefined>(svg.replace(".getAttribute", "?.getAttribute")));
  const side = "#schedule-branches";
  const manage = `${side} li:first-child button`;
  const gardenLink = `${side} a[href='#${garden.id}']`;
  const rootLink = `${side} a[href='#${root.id}']`;
  assert.equal(await browser.evaluate(`${select("#branches-tab")}.ariaSelected`), "true");
  assert.equal(await text("#schedules-tab"), "Schedules");
  await change("#input", "Unsent workshop note", "input");
  await browser.evaluate(`${select("#branches-tab")}.focus()`);
  await browser.key("ArrowLeft");
  await until(() => text(side), result => result.includes("2 pending · Next"));
  await browser.key("ArrowLeft");
  assert.equal(await browser.evaluate(svg), edge, "showing the tree again preserves its SVG geometry");
  await browser.key("ArrowLeft");
  assert.deepEqual(await browser.evaluate(`[...document.querySelectorAll('${side} a')].map(a => a.getAttribute('href'))`), [`#${garden.id}`, `#${root.id}`]);
  await screenshot("scheduled-prompt-sidebar.png");
  const calls = faux.state.callCount;
  await activate(browser, manage);
  await until(() => text("#schedule-jobs"), result => result.includes("Check pots."));
  assert.equal(await browser.evaluate("location.hash"), `#${root.id}`);
  assert.equal(await value("#input"), "Unsent workshop note");
  assert.match(await text("#schedules-branch"), new RegExp(`Branch #${garden.id} · Garden planning`));
  const editOnce = `[data-key="edit-${one}"]`;
  await activate(browser, editOnce);
  assert.equal(await browser.evaluate("document.activeElement.id"), "schedule-edit-prompt");
  assert.equal(await value("#schedule-edit-local"), "2030-11-03T01:30");
  assert.equal(await value("#schedule-edit-zone"), zone);
  assert.equal(await value("#schedule-edit-prompt"), onePrompt);
  const { edit } = (await host.listSchedules(branch)).jobs.find(job => job.id === one)!;
  await host.editSchedule(branch, one, { revision: edit!.revision, content: "Updated from another tab." });
  await change("#schedule-edit-prompt", "My unsaved edit.");
  await activate(browser, "#schedule-edit-save");
  await until(() => text("#schedule-edit-status"), result => result.includes("Your changes are still here"));
  assert.equal(await value("#schedule-edit-prompt"), "My unsaved edit.");
  await browser.evaluate("window.confirm = () => false");
  await browser.key("Escape");
  assert.equal(await browser.evaluate(`${select("#schedule-editor")}.open`), true);
  await browser.evaluate("window.confirm = () => true");
  await browser.key("Escape");
  assert.equal(await browser.evaluate(`${select("#schedule-editor")}.open`), false);
  await until(() => text("#schedule-jobs"), result => result.includes("Updated from another tab."));
  await activate(browser, editOnce);
  assert.equal(await value("#schedule-edit-prompt"), "Updated from another tab.");
  const savedPrompt = "Check the seed inventory before ordering more.\nCount the spare trays too.";
  await change("#schedule-edit-prompt", savedPrompt);
  await activate(browser, "#schedule-edit-save");
  await until(() => text("#schedules-status"), result => result.includes(`Schedule #${one} saved`));
  const saved = (await host.listSchedules(branch)).jobs.find(job => job.id === one);
  assert.deepEqual([saved?.content, saved?.dueAt], [savedPrompt, oneAt], "a prompt-only edit keeps the instant, here in a repeated hour");
  await until(() => text("#schedule-jobs"), result => result.includes("Count the spare trays too."));

  await activate(browser, `[data-key="edit-${series}"]`);
  assert.match(await text("#schedule-editor-branch"), /Garden planning/);
  assert.equal(await value("#schedule-edit-pattern"), "weekdays");
  await change("#schedule-edit-pattern", "once");
  assert.equal(await browser.evaluate(`${select("#schedule-edit-start")}.willValidate`), false, "a hidden date must not block a one-time save");
  await change("#schedule-edit-pattern", "weekly");
  assert.equal(await browser.evaluate(`${select("#schedule-edit-start")}.willValidate`), true);
  await change("#schedule-edit-weekday", "Monday");
  await change("#schedule-edit-clock", "10:00");
  await screenshot("scheduled-prompt-editor.png");
  await activate(browser, "#schedule-edit-save");
  await until(() => text("#schedules-status"), result => result.includes(`Schedule #${series} saved`));
  const revised = (await host.listSchedules(branch)).jobs.find(job => job.id === series)!;
  assert.equal(revised.dueAt, Date.parse("2030-11-04T15:00:00Z"));
  const focusedEdit = () => browser.evaluate<string>("document.activeElement.dataset.key");
  assert.equal(await focusedEdit(), `edit-${series}`);
  await host.editSchedule(branch, series, { revision: revised.edit!.revision, content: "Check the plan after the weekend." });
  await until(() => text("#schedule-jobs"), result => result.includes("Check the plan after the weekend."), 15_000);
  assert.equal(await focusedEdit(), `edit-${series}`, "polling keeps focus on the Manage dialog's edit action");
  assert.equal(faux.state.callCount, calls);
  assert.equal((await host.branch(branch)).busy, true);
  await activate(browser, "#schedules-close");
  assert.equal(await browser.evaluate(`document.activeElement === ${select(manage)}`), true);
  await activate(browser, gardenLink);
  await waitFor(browser, garden.title, state => state.hash === `#${garden.id}` && state.current === garden.title && state.messages.includes(busy));
  assert.equal(await value("#input"), "Saved garden draft");
  await change("#input", "Unsent garden note", "input");

  await browser.viewport(390, 660);
  await browser.emulateTouch();
  await touchButton(browser, "#menu");
  assert.equal(await browser.evaluate(`${select("#schedules-tab")}.ariaSelected`), "true");
  await touchButton(browser, rootLink);
  await waitFor(browser, "Main", state => state.hash === `#${root.id}` && state.current === "Main");
  assert.equal(await browser.evaluate(`${select("#menu")}.ariaExpanded`), "false");
  assert.equal(await value("#input"), "Unsent workshop note");
  await touchButton(browser, "#menu");
  await activate(browser, manage);
  await until(() => text("#schedule-jobs"), result => result.includes("Check the seed inventory"));
  await activate(browser, editOnce);
  assert.equal(await browser.evaluate(`${select("#schedule-editor")}.getBoundingClientRect().right <= innerWidth`), true);
  await change("#schedule-edit-pattern", "daily");
  await change("#schedule-edit-start", "2030-11-03");
  await change("#schedule-edit-clock", "08:00");
  await activate(browser, "#schedule-edit-save");
  await until(() => text("#schedules-status"), result => result.includes(`Schedule #${one} saved`));
  assert.equal((await host.listSchedules(branch)).jobs.find(job => job.id === one)?.recurrence?.pattern, "daily");
  await activate(browser, `[data-key="cancel-${series}"]`);
  await until(() => text("#schedule-jobs"), result => result.includes(`Cancelled · #${series}`));
  await activate(browser, "#schedules-close");
  assert.equal(await browser.evaluate(`${select("#menu")}.ariaExpanded`), "true");
  await until(() => text(side), result => !result.includes("2 pending"));
  await activate(browser, gardenLink);
  await waitFor(browser, garden.title, state => state.hash === `#${garden.id}` && state.current === garden.title);
  assert.equal(await browser.evaluate(`${select("#menu")}.ariaExpanded`), "false");
  assert.equal(await value("#input"), "Unsent garden note");
  assert.equal(faux.state.callCount, calls);
  assert.deepEqual(browser.errors, []);
});

test("schedule UI shows message progress and edits triggers and ends on a phone", { skip: !chrome, timeout: 60_000 }, async t => {
  const zone = "America/New_York";
  const cutoff = Date.parse("2030-11-03T05:30:00Z"); // The first 1:30, before the fall clock change.
  let now = Date.parse("2030-11-01T18:00:00Z");
  const host = await openHost(fauxConfig(await fixture(t)), { now: () => now, scheduleClockCheckMs: 25 });
  const editSchedule = host.editSchedule;
  const patches: Parameters<AgentHost["editSchedule"]>[2][] = [];
  const api = await startApi({ ...host, editSchedule(branch, id, patch) {
    patches.push(patch);
    return editSchedule(branch, id, patch);
  } }, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const notes = await host.newBranch("Sample notes");
  const other = (await host.conversation(String(notes.id)))!;
  const task = scheduling(async () => { throw new Error("Only the fixture task shape is used"); }, () => { throw new Error(); }).task;
  const countJob = await root.commit(tx => createScheduleTask(tx, task, root.id, {
    key: "audit", content: "Review the sample ledger.", zone, messages: { kind: "every", count: 4 },
    end: { deadline: { at: cutoff, zone }, deliveries: 3 },
  }), ctx);
  await root.commit(tx => createScheduleTask(tx, task, root.id, {
    key: "agenda", content: "Review the calendar.", zone: "UTC", dueAt: Date.parse("2030-11-04T09:00:00Z"),
  }), ctx);
  const countOnly = await other.commit(tx => createScheduleTask(tx, task, other.id, {
    key: "notes", content: "Review the sample notes.", zone, messages: { kind: "every", count: 10 }, end: { deadline: { at: cutoff, zone } },
  }), ctx);

  const browser = await openBrowser(t);
  await browser.viewport(390, 660);
  await browser.emulateTouch();
  const $ = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
  const text = (selector: string) => browser.evaluate<string>(`${$(selector)}?.innerText ?? ''`);
  const focus = () => browser.evaluate<string>("document.activeElement.id");
  const field = (id: string) => $("#schedule-edit-" + id);
  const set = (name: string, value: string) => browser.evaluate(`${field(name)}.value = ${JSON.stringify(value)};
    ${field(name)}.dispatchEvent(new Event('change'));`);
  const manage = (id: number) => `[data-key="manage-${id}"]`;
  const row = (id: number) => `#schedule-jobs li:has([data-key="edit-${id}"])`;
  const jobs = () => host.listSchedules(root).then(({ jobs }) => jobs.find(job => job.id === countJob)!);
  const save = async (expected: Omit<Parameters<AgentHost["editSchedule"]>[2], "revision">) => {
    const revision = (await jobs()).edit!.revision;
    const before = patches.length;
    await touchButton(browser, "#schedule-edit-save");
    await until(() => browser.evaluate<boolean>(`!${$("#schedule-editor")}.open`));
    assert.deepEqual(patches.slice(before), [{ revision, ...expected }]);
  };

  await say(host, String(root.id), "Add one fictional line to the ledger.");
  await browser.navigate(`http://127.0.0.1:${api.port}/#${root.id}`);
  await waitFor(browser, "Main", state => state.current === "Main");
  await touchButton(browser, "#menu");
  await activate(browser, "#schedules-tab");
  const summary = (id: number) => `#schedule-branches li:has(${manage(id)})`;
  assert.match(await until(() => text(summary(root.id))), /2 pending · 1 by message count · Next:/);
  assert.match(await text(summary(notes.id)), /1 pending · 1 by message count/);
  assert.equal(await browser.evaluate(`${$(summary(notes.id) + " time")}`), null);
  await touchButton(browser, manage(root.id));
  assert.match(await until(() => text(row(countJob))), /Every 4 messages[\s\S]*2 messages remaining/);
  assert.equal(await browser.evaluate(`${$(row(countJob) + " .schedule-row-heading time")}`), null);

  await say(host, String(root.id), "Add a second fictional line."); // The fourth committed message completes the count.
  await until(() => text(row(countJob)), value => value.includes("Count reached · waiting for branch activity"));
  await say(host, String(root.id), "Add a third fictional line."); // A later model request places the waiting prompt.
  await say(host, String(root.id), "Add a fourth fictional line."); // The next count is reached without placing it yet.
  const waiting = await until(jobs, job => job.delivered === 1 && job.messages?.waiting === true);
  assert.equal(waiting.last?.placedAt, now);
  assert.match(await until(() => text(row(countJob)), value => value.includes("Delivered: 1 of 3")), /Last: .+ · Submitted to chat/);
  const edit = `[data-key="edit-${countJob}"]`;
  await touchButton(browser, edit);
  assert.equal(await focus(), "schedule-edit-prompt");
  assert.equal(await browser.evaluate(`${field("local")}.willValidate`), false);
  assert.equal(await browser.evaluate(`${field("message-count")}.willValidate`), true);
  assert.equal(await browser.evaluate(`${$("#schedule-editor")}.getBoundingClientRect().right <= innerWidth`), true);
  assert.match(await text("#schedule-editor-next"), /waiting for branch activity/);
  assert.match(await text("#schedule-edit-count-help"), /restarts counting from zero and drops any occurrence waiting to post/);
  await set("prompt", "Review the fictional ledger again.");
  await save({ content: "Review the fictional ledger again." });
  await touchButton(browser, edit);
  await set("zone", "UTC");
  await save({ messages: { kind: "every", count: 4, zone: "UTC" } });
  assert.deepEqual((await jobs()).messages, { kind: "every", count: 4, remaining: 0, waiting: true });
  assert.equal((await jobs()).end?.deadline?.at, cutoff);

  await touchButton(browser, edit);
  await browser.key("Tab");
  assert.equal(await focus(), "schedule-edit-message-kind");
  await browser.key("Tab");
  assert.equal(await focus(), "schedule-edit-message-count");
  await browser.evaluate(`${field("message-count")}.select()`);
  await browser.type("6");
  await save({ messages: { kind: "every", count: 6 } });
  assert.deepEqual((await jobs()).messages, { kind: "every", count: 6, remaining: 6, waiting: false });
  await touchButton(browser, edit);
  assert.match(await text("#schedule-edit-current-deadline"), /01:30 UTC-04:00 \(America\/New_York\)/);
  await set("deliveries", "2");
  await save({ end: { deadline: "2030-11-03T01:30", deliveries: 2 } });
  assert.equal((await jobs()).end?.deadline?.at, cutoff, "editing only the limit preserves the resolved deadline");
  assert.equal((await jobs()).delivered, 1);
  await touchButton(browser, edit);
  await touchButton(browser, "#schedule-edit-clear-deadline");
  assert.equal(await focus(), "schedule-edit-deadline");
  await save({ end: { deliveries: 2 } });
  assert.equal((await jobs()).end?.deadline, undefined);

  await touchButton(browser, edit);
  await set("message-kind", "after");
  assert.match(await text("#schedule-edit-remove-end"), /removes its end conditions/);
  await browser.evaluate("window.confirm = () => false");
  const before = patches.length;
  await activate(browser, "#schedule-edit-save");
  assert.equal(patches.length, before);
  assert.equal(await browser.evaluate(`${$("#schedule-editor")}.open`), true);
  await browser.evaluate("window.confirm = () => true");
  await save({ messages: { kind: "after", count: 6 }, end: null });
  assert.equal((await jobs()).end, undefined);
  assert.match(await text(row(countJob)), /After 6 messages/);
  await activate(browser, "#schedules-close");

  await touchButton(browser, manage(notes.id));
  await until(() => text(row(countOnly)), value => value.includes("10 messages remaining"));
  now = cutoff;
  assert.match(await until(() => text("#schedule-jobs"), value => value.includes("Disabled · deadline reached")), /Review the sample notes/);
  assert.equal(await browser.evaluate(`${$(row(countOnly))}`), null, "a disabled schedule is not editable");
  assert.deepEqual(browser.errors, []);
});

test("browser branch mentions: keyboard selection pins an ID and an unconfirmed send survives reload", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const attempts: OperatorRoute[] = [];
  const api = await startApi({ ...host, routeOperator(source, value) {
    attempts.push(value);
    return host.routeOperator(source, value);
  } }, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const browser = await openBrowser(t);
  await browser.viewport(980, 660);
  const source = await host.newBranch("Release notes");
  const title = 'Review PR #135 "雪"';
  const first = await host.newBranch(title, "Quick pass");
  const picked = await host.newBranch(title, 'Final pass <b> · 日本語');
  const base = `http://127.0.0.1:${api.port}`;
  const url = (branch: number, query = "") => `${base}/${query}#${branch}`;
  const input = "document.querySelector('#input')";
  const visible = "!document.querySelector('#mention-picker').hidden";
  const label = () => browser.evaluate<string>("document.querySelector('#mention-route').textContent");
  const value = () => browser.evaluate<string>(`${input}.value`);
  const active = () => browser.evaluate<string | null>(`${input}.getAttribute('aria-activedescendant')`);
  const setDraft = async (text: string) => {
    await browser.evaluate(`${input}.focus(); ${input}.select()`);
    await browser.type(text);
    assert.equal(await value(), text);
  };
  await browser.navigate(url(source.id));
  await waitFor(browser, source.title, shown => shown.title === source.title);
  await setDraft("@");
  await until(() => browser.evaluate<boolean>(visible));
  assert.equal(await browser.evaluate(`${input}.getAttribute('aria-controls')`), "mention-picker");
  await browser.key("Enter");
  assert.equal(await value(), "@");
  assert.equal(attempts.length, 0);
  await browser.key("Escape");
  await until(() => browser.evaluate<boolean>(`!(${visible})`));
  assert.equal(await active(), null);
  await browser.key("Tab");
  assert.equal(await browser.evaluate("document.activeElement.id"), "send", "ordinary focus traversal after Escape");

  await setDraft(`@${String(first.id)[0]}`);
  const point = await browser.evaluate<{ x: number; y: number }>(`(() => {
    const row = document.querySelector('#mention-branch-${first.id}');
    const box = row.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  await browser.mouse("mousePressed", point.x, point.y);
  await browser.mouse("mouseReleased", point.x, point.y);
  assert.equal(await value(), `@${first.id} `, "clicking an ID suggestion accepts that specific branch");
  await setDraft("@Review PR");
  const rows = () => browser.evaluate<string[]>("[...document.querySelectorAll('#mention-picker [role=option]')].map(row => row.textContent)");
  assert.deepEqual(await rows(), [title + `#${first.id}Quick pass`, title + `#${picked.id}Final pass <b> · 日本語`]);
  assert.equal(await browser.evaluate("document.querySelector('#mention-picker b')"), null);
  assert.equal(await active(), `mention-branch-${first.id}`);
  await browser.key("ArrowDown");
  assert.equal(await active(), `mention-branch-${picked.id}`);
  await browser.key("ArrowUp");
  assert.equal(await active(), `mention-branch-${first.id}`);
  await browser.key("ArrowDown");
  if (process.env.MENTION_SCREENSHOTS) await browser.screenshot(join(process.env.MENTION_SCREENSHOTS, "branch-mention-picker.png"));
  await browser.key("Tab");
  assert.equal(await browser.evaluate("document.activeElement.id"), "input");
  assert.equal(await value(), `@${picked.id} `);
  assert.equal(await label(), `Send to ${title} · #${picked.id}`);
  const text = "Can you check the final diff?";
  await browser.type(text);
  assert.equal(await browser.evaluate<boolean>(visible), false, "the message body isn't a query");
  if (process.env.MENTION_SCREENSHOTS) await browser.screenshot(join(process.env.MENTION_SCREENSHOTS, "branch-mention-selected.png"));
  await browser.navigate(url(first.id));
  await waitFor(browser, "the other branch", state => state.hash === `#${first.id}` && state.title === title);
  assert.equal(await value(), "", "the mention draft does not change source when switching branches");
  await host.rename((await host.conversation(String(picked.id)))!, "Final review (renamed)");
  const newDuplicate = await host.newBranch(title);
  await browser.navigate(url(source.id, "?recover-selected"));
  await until(label, text => text === `Send to Final review (renamed) · #${picked.id}`);
  assert.equal(await value(), `@${picked.id} ${text}`);
  await browser.evaluate(`{
    const fetchReal = window.fetch;
    window.fetch = async (...args) => {
      const response = await fetchReal(...args);
      if (String(args[0]).endsWith('/route-message') && response.status === 202) throw new TypeError('fixture: lost receipt');
      return response;
    };
  }`);
  await activate(browser, "#send");
  await until(() => browser.evaluate<boolean>("document.querySelector('#draft-status').textContent.includes('No send confirmation')"));
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].destination, picked.id);
  const outgoing = `#entries a.source-branch[href="#${picked.id}"]`;
  await until(() => browser.evaluate<boolean>(`document.querySelector(${JSON.stringify(outgoing)})?.textContent.includes('not a completion')`));
  await browser.navigate(url(source.id, "?recover-retry"));
  await until(label, text => text === `Retry send to Final review (renamed) · #${picked.id}`);
  assert.equal(await browser.evaluate(`${input}.readOnly`), true);
  assert.equal(await value(), `@${picked.id} ${text}`);
  await activate(browser, "#send");
  await until(value, text => text === "");
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.deepEqual((await browser.evaluate<Shown>(shown)).messages, [text], "only a passive source receipt");
  await activate(browser, outgoing);
  const target = await waitFor(browser, "the routed message", state => state.title === "Final review (renamed)" && state.messages.includes(text));
  assert.equal(target.messages.filter(message => message === text).length, 1);
  const origin = `#entries a.source-branch[href="#${source.id}"]`;
  assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(origin)}).textContent`), `User · via branch ${source.id}`);
  for (const id of [first.id, newDuplicate.id]) {
    const other = (await host.conversation(String(id)))!;
    assert.deepEqual((await other.entries({}, 10, undefined, ctx)).items, []);
  }
  assert.deepEqual(browser.errors, []);
});

test("phone branch mentions: touch, exact quoted titles, explicit failures, and attachment drafts", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const host = await openHost(fauxConfig(dir));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const title = 'Tea "雪" \\ notes';
  const tea = await host.newBranch(title, "Steeping reviewer");
  const duplicate = await host.newBranch(title);
  const single = await host.newBranch("Sampler");
  const browser = await openBrowser(t);
  await browser.viewport(392, 736);
  await browser.emulateTouch();
  const base = `http://127.0.0.1:${api.port}`;
  const input = "document.querySelector('#input')";
  const draft = (text: string) => browser.evaluate(`${input}.focus(); ${input}.value = ${JSON.stringify(text)}; ${input}.setSelectionRange(${text.length}, ${text.length}); ${input}.dispatchEvent(new Event('input'))`);
  const value = () => browser.evaluate<string>(`${input}.value`);
  const label = () => browser.evaluate<string>("document.querySelector('#mention-route').textContent");
  const send = () => touchButton(browser, "#send");
  const issue = (pattern: RegExp) => until(() => browser.evaluate<string>("document.querySelector('#draft-status').textContent"), text => pattern.test(text));
  const received = async (id: number) => (await (await host.conversation(String(id)))!.entries({}, 50, undefined, ctx)).items
    .filter(entry => entry.kind === operatorRouteEntryKind).map(entry => entry.data);
  await browser.navigate(base);
  await waitFor(browser, "Main", state => state.hash === `#${root.id}`);
  await draft(`@${tea.id}`);
  assert.equal(await browser.evaluate("document.querySelector('#mention-picker').hidden"), false);
  await browser.key("Enter");
  assert.equal(await value(), `@${tea.id}\n`, "phone Return still inserts the address/body separator with the picker open");
  for (const [address, problem] of [[`@${JSON.stringify(title)} Question for the reviewer`, /ambiguous/],
    ["@Unknown Missing branch", /No exact branch address/], ["@Steeping Must not route by role", /No exact branch address/],
    [`@${tea.id}@ Malformed, not an email`, /No exact branch address/], [`@${tea.id}`, /Write a message/]] as const) {
    await draft(address);
    await send();
    await issue(problem);
    assert.equal(await value(), address);
  }
  assert.deepEqual(await received(tea.id), []);
  assert.deepEqual(await received(duplicate.id), []);
  assert.deepEqual((await root.entries({}, 10, undefined, ctx)).items, [], "no malformed address runs the source model");

  const file = join(dir, "synthetic-tea-notes.txt");
  await writeFile(file, "Synthetic test attachment\n");
  await browser.evaluate(`{
    const fetchReal = window.fetch;
    window.fetch = (url, options) => {
      if (String(url).endsWith('/attachments') && options?.method === 'POST') {
        window.fetch = fetchReal;
        return Promise.resolve(Response.json({ error: 'fixture upload failure' }, { status: 503 }));
      }
      return fetchReal(url, options);
    };
  }`);
  await browser.chooseFiles(() => touchButton(browser, "#attach"), [file]);
  await issue(/synthetic-tea-notes.txt: fixture upload failure/);
  await draft(`@${tea.id} Still editing the address`);
  assert.match(await browser.evaluate<string>("document.querySelector('#draft-status').textContent"), /fixture upload failure/);
  await browser.chooseFiles(() => touchButton(browser, "#attach"), [file]);
  await until(() => browser.evaluate<boolean>("document.querySelector('#draft-files').textContent.includes('synthetic-tea-notes.txt') && !document.querySelector('#send').disabled"));
  await draft("@Tea");
  await touchButton(browser, `#mention-branch-${tea.id}`);
  assert.equal(await value(), `@${tea.id} `);
  await browser.type("Please review the steeping notes.");
  await send();
  await issue(/text-only.*Remove attachments/);
  assert.equal(await value(), `@${tea.id} Please review the steeping notes.`);
  assert.deepEqual(await received(tea.id), []);
  await browser.navigate(`${base}/?reload-files#${root.id}`);
  await until(label, text => text.includes('text-only'));
  assert.match(await browser.evaluate<string>("document.querySelector('#draft-files').textContent"), /synthetic-tea-notes.txt/);
  assert.equal(await value(), `@${tea.id} Please review the steeping notes.`);
  await touchButton(browser, '#draft-files button[title="Remove synthetic-tea-notes.txt"]');
  await send();
  await until(value, text => text === "");
  assert.deepEqual(await until(() => received(tea.id), entries => entries.length === 1),
    [{ sourceBranch: root.id, body: "Please review the steeping notes." }]);
  assert.deepEqual(await received(duplicate.id), []);

  const archived = (await host.conversation(String(duplicate.id)))!;
  await host.archive(archived);
  await draft(`@${duplicate.id} This cannot be sent.`);
  await send();
  await issue(/archived/);
  assert.equal(await value(), `@${duplicate.id} This cannot be sent.`);
  await browser.navigate(`${base}/?reload-title#${root.id}`);
  await until(label, text => text.includes("missing or archived"));
  await root.configure({ model: { provider: "missing", modelId: "offline" } }, ctx);
  await draft("Could not send this locally.");
  await send();
  await issue(/model.*unavailable/i);
  const quotedBody = `@${single.id} stays literal after the quoted address and newline.`;
  await draft(`@${JSON.stringify(title)}\n${quotedBody}`);
  assert.equal(await label(), `Send to ${title} · #${tea.id}`);
  await send();
  await until(value, text => text === "");
  assert.equal(await browser.evaluate("document.querySelector('#draft-status').hidden"), true,
    "a successful route no longer shows the earlier local send error");
  const delivered = await until(() => received(tea.id), entries => entries.length === 2);
  assert.deepEqual(delivered[0], { sourceBranch: root.id, body: quotedBody });
  assert.deepEqual(await received(single.id), [], "the body does not send to a second target");
  await host.setModel({ provider: "faux", modelId: "faux-1" }, root);
  await draft("@Sampler One-token exact title.");
  await send();
  await until(value, text => text === "");
  assert.deepEqual(await until(() => received(single.id), entries => entries.length === 1),
    [{ sourceBranch: root.id, body: "One-token exact title." }]);

  for (const [text, body] of [[`See @${tea.id} in these notes.`, `See @${tea.id} in these notes.`],
    ["@someone@example.org is an email-like handle.", "@someone@example.org is an email-like handle."],
    [`\\@${tea.id} literally`, `@${tea.id} literally`], [`"@${tea.id} quoted"`, `"@${tea.id} quoted"`]]) {
    await draft(text);
    assert.equal(await browser.evaluate("document.querySelector('#mention-picker').hidden"), true);
    await send();
    await until(value, current => current === "");
    await waitFor(browser, "a local message", state => state.messages.includes(body));
  }
  for (const [i, text] of ["@Sampler Legacy attachment", "\\@Sampler Legacy escape"].entries()) {
    await browser.chooseFiles(() => touchButton(browser, "#attach"), [file]);
    await until(() => browser.evaluate<boolean>("!document.querySelector('#draft-files').hidden && !document.querySelector('#send').disabled"));
    // Simulate upgrading after the old composer saved its raw attachment request and lost the receipt.
    assert.equal(await browser.evaluate(`(async () => {
      const key = 'aipatty.attachment-draft.${root.id}';
      const saved = JSON.parse(sessionStorage.getItem(key));
      const text = ${JSON.stringify(text)};
      const retry = { content: text, requestId: 'legacy-fixture-${i}', attachments: saved.files.map(file => file.id) };
      sessionStorage.setItem(key, JSON.stringify({ ...saved, text, retry }));
      const response = await fetch('/api/conversations/${root.id}/messages', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(retry) });
      return response.status;
    })()`), 202);
    const count = () => browser.evaluate<number>("document.querySelectorAll('#entries .sent-files button').length");
    await until(count, n => n === i + 1);
    await browser.navigate(`${base}/?legacy-retry-${i}#${root.id}`);
    await until(value, current => current === text);
    await send();
    await until(value, current => current === "");
    assert.equal(await count(), i + 1, "recovery replays the old plain attachment send instead of reinterpreting the text");
  }
  const sourceEntries = (await root.entries({}, 100, undefined, ctx)).items;
  assert.equal(sourceEntries.filter(entry => entry.kind === operatorRouteReceiptKind).length, 3);
  assert.deepEqual(await received(duplicate.id), []);
  assert.deepEqual(browser.errors, []);
});

test("Send by the name localhost admits once, preserves a new draft, and shows a failed run", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(realConfig(await fixture(t)));
  await host.setModel({ provider: "openai", modelId: "gpt-6.1-sol" }); // available model, no login in this fixture
  const gate = Promise.withResolvers<void>();
  const requestIds: (string | undefined)[] = [];
  const api = await startApi({ ...host, async submit(branch, draft, context) {
    requestIds.push(draft.requestId);
    await gate.promise;
    return host.submit(branch, draft, context);
  } }, health, 0);
  t.after(async () => { gate.resolve(); await api.close(); await host.harness.close(ctx); });
  const browser = await openBrowser(t);
  await browser.navigate(`http://localhost:${api.port}/`);
  await waitFor(browser, "the main branch", state => state.current === "Main");
  await browser.evaluate(`
    document.querySelector('#input').value = 'first';
    document.querySelector('#composer').requestSubmit();
    document.querySelector('#composer').requestSubmit();
    document.querySelector('#input').value = 'new draft';
    document.querySelector('#input').dispatchEvent(new Event('input'));
  `);
  await until(() => requestIds.length > 0);
  assert.equal(await browser.evaluate("document.querySelector('#send').disabled"), true);
  gate.resolve();
  await until(() => browser.evaluate("!document.querySelector('#send').disabled && !!document.querySelector('#live .runFailure')"));
  assert.match(await browser.evaluate<string>("document.querySelector('#live .runFailure').textContent"), /model_error: Provider is not configured: openai/);
  assert.equal(requestIds.length, 1);
  assert.ok(requestIds[0]);
  assert.equal(await browser.evaluate("document.querySelector('#input').value"), "new draft");
  assert.deepEqual(browser.errors, []);
});

test("an older page is requested once and cannot overwrite a different branch", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.harness.close(ctx); });
  const root = (await host.conversation("root"))!;
  const side = await host.fork(root, { title: "Side" });
  await say(host, String(side.id), "only on side");
  await root.commit(async tx => {
    for (let i = 0; i < 51; i++) await tx.appendEntry(root.id, {
      kind: "test", model: [{ role: "user", content: `main ${i}`, timestamp: i }],
    });
  }, ctx);
  const browser = await openBrowser(t);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  await waitFor(browser, "50 newest entries", state => state.messages.length === 50);
  // Hold the already-read HTTP page until after the other branch's WebSocket snapshot arrives.
  await browser.evaluate(`
    window.olderRequests = 0;
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      if (!String(args[0]).includes('?before=')) return originalFetch(...args);
      window.olderRequests++;
      const page = await (await originalFetch(...args)).json();
      await new Promise(resolve => { window.releasePage = resolve; });
      return { ok: true, json: async () => page };
    };
    document.querySelector('#older').click(); document.querySelector('#older').click();
  `);
  await until(() => browser.evaluate("typeof window.releasePage === 'function'"));
  assert.equal(await browser.evaluate("window.olderRequests"), 1);
  await browser.evaluate(`document.querySelector('li[data-branch="${side.id}"] button').click()`);
  await waitFor(browser, "the side branch", state => state.current === "Side" && state.messages.length === 2);
  await browser.evaluate("window.releasePage(); new Promise(resolve => setTimeout(resolve, 0))");
  const state = await browser.evaluate<Shown>(shown);
  assert.deepEqual(state.messages, ["only on side", "Faux reply: only on side"]);
  assert.equal(await browser.evaluate("document.querySelector('#older').hidden"), true);
  assert.deepEqual(browser.errors, []);
});

test("a click on another branch lands while the current branch is streaming", { skip: chrome ? false : "no Chrome found; set CHROME_PATH", timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.harness.close(ctx); });
  const root = (await host.conversation("root"))!;
  await say(host, "root", "on main");
  const side = await host.fork(root, { title: "Side" });
  await say(host, String(side.id), "only on side");

  const browser = await openBrowser(t);
  await browser.navigate(`http://127.0.0.1:${api.port}/`);
  await waitFor(browser, "the main branch", value => value.messages.length === 2);

  // A long answer streams for a few seconds, a frame at a time.
  await host.submit(root, { type: "input", content: "x".repeat(1500) });
  const streamed = () => browser.evaluate<number>(`document.querySelector("#live .entry")?.textContent.length ?? 0`);
  await until(streamed, length => length > 0);

  // Press on the other branch, let stream frames arrive, then release: a person's click spans several frames.
  const point = await browser.evaluate<{ x: number; y: number }>(`(() => {
    window.kept = document.querySelector("#entries .entry");
    window.sideButton = [...document.querySelectorAll("#branch-list .branch-item")]
      .find(button => button.querySelector(".branch-name").textContent === "Side");
    window.branchMutations = 0;
    new MutationObserver(records => { window.branchMutations += records.length; })
      .observe(document.querySelector('.branch-forest'), { subtree: true, childList: true, attributes: true, characterData: true });
    const box = window.sideButton.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  await browser.mouse("mousePressed", point.x, point.y);
  const pressedAt = await streamed();
  await until(streamed, length => length > pressedAt + 30);
  assert.equal(await browser.evaluate("window.kept.isConnected"), true, "a stream frame does not rebuild the transcript");
  assert.deepEqual(await browser.evaluate("[window.sideButton.isConnected, window.branchMutations]"), [true, 0],
    "streaming frames leave the sidebar DOM and its diagram alone");
  await browser.mouse("mouseReleased", point.x, point.y);
  const onSide = await waitFor(browser, "the side branch after a click during streaming", value => value.title === "Side");
  assert.equal(onSide.current, "Side");
  assert.deepEqual(browser.errors, []);
  await host.abort(root);
});

const click = (selector: string) => `document.querySelector(${JSON.stringify(selector)}).click()`;

async function activate(browser: Awaited<ReturnType<typeof openBrowser>>, selector: string) {
  const button = `document.querySelector(${JSON.stringify(selector)})`;
  await browser.evaluate(`${button}.focus()`);
  assert.equal(await browser.evaluate(`document.activeElement === ${button}`), true);
  await browser.key("Enter");
}

async function touchButton(browser: Awaited<ReturnType<typeof openBrowser>>, selector: string) {
  const { x, y, hit } = await browser.evaluate<{ x: number; y: number; hit: boolean }>(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    button.scrollIntoView({ block: "center" });
    const { left, top, width, height } = button.getBoundingClientRect();
    const x = left + width / 2, y = top + height / 2;
    return { x, y, hit: button.contains(document.elementFromPoint(x, y)) };
  })()`);
  assert.ok(hit, `${selector} has an unobstructed touch target`);
  await browser.touch(x, y);
}

async function assertIconButtons(browser: Awaited<ReturnType<typeof openBrowser>>, selector: string, names: string[], types?: string[]) {
  const buttons = await browser.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}), button => [
    button.type, button.ariaLabel, button.title, button.textContent, button.querySelectorAll('svg').length,
    !!button.querySelector('svg[aria-hidden="true"][focusable="false"] path[d]'),
  ])`);
  assert.deepEqual(buttons, names.map((name, i) => [types?.[i] ?? "button", name, name, "", 1, true]));
}

async function compose(browser: Awaited<ReturnType<typeof openBrowser>>, content: string) {
  await until(() => browser.evaluate<boolean>("!document.querySelector('#send').disabled"));
  await browser.evaluate(`document.querySelector('#input').value = ${JSON.stringify(content)}; document.querySelector('#composer').requestSubmit()`);
}

test("Pages previews and direct views are sandboxed; the library saves, moves and deletes links without running them", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const web = join(dir, "formatter.ts");
  await writeFile(web, `export const steps = [{ name: 'format', card: () => ({ format: 'page-preview', style: 'format-probe' }) }];`);
  const faux = fauxPages();
  const host = await openHost(fauxConfig(dir), { models: faux.models, apps: [fixtureApp("formatter", { web: pathToFileURL(web) })] });
  let api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  const root = (await host.conversation("root"))!;
  await host.harness.commit(async tx => {
    // Force an older page that a reconnect's initial transcript window will drop.
    for (let i = 0; i < 55; i++) {
      await tx.appendEntry(root.id, { kind: "test", model: [fauxAssistantMessage(`Earlier Pages history ${i}`)] });
    }
  }, ctx);
  const safeBranch = await host.newBranch("Empty sandbox probe");
  const fixtureSite = await pagesBrowserFixture(t, safeBranch.id);
  const title = "Static <em>as text</em>";
  const branded = (mode: "static" | "interactive") => fixtureSite.html(mode).replace("<h1>", `
    <link rel="stylesheet" href="${brandStylePath}">
    <header class="masthead"><a class="product-name" href="#content">aipatty</a></header>
    <p id="content">Reading surface</p><h1>`);
  const { page: staticPage } = await faux.publish(host, "root", { title, html: branded("static") });
  const { page: jsPage } = await faux.publish(host, "root", { title: "Interactive", html: branded("interactive"), interactive: true });
  const htmlPath = pagePath(staticPage.id);
  const jsPath = pagePath(jsPage.id);
  await host.appCommand(root, { connect: true, args: ["formatter"] });
  await host.harness.commit(async tx => {
    const result = (toolName: string, details: JsonObject, text: string, isError = false) => ({
      role: "toolResult" as const, toolName, details, toolCallId: text, isError, timestamp: 0,
      content: [{ type: "text" as const, text }],
    });
    await tx.appendEntry(root.id, { kind: "test", model: [
      fauxAssistantMessage(`<iframe src="${jsPath}"></iframe> ${JSON.stringify(jsPage)}`),
      result("formatter_probe", { ...jsPage, mode: "static", [publishedPagesField]: [jsPage] }, "Other tool has valid-looking page details"),
      result(publishPageTool, jsPage, "Failed publish with valid-looking details", true),
      result(publishPageTool, { title, src: jsPath }, "Publish with invalid details"),
    ] });
  }, ctx);

  const browser = await openBrowser(t);
  const requested = await browser.watchRequests();
  const wait = (expression: string) => until(() => browser.evaluate<boolean>(expression));
  const tap = (selector: string) => browser.evaluate(click(selector));
  const preview = '[data-format="page-preview"]';
  const staticFrame = `${preview} iframe[src="${htmlPath}"]`;
  const jsFrame = `${preview} iframe[src="${jsPath}"]`;
  const noScripts = () => assert.ok(!fixtureSite.requests.some(path => path.endsWith("-script.svg")));
  const intact = async () => assert.ok((await host.branches()).branches.some(branch => branch.id === safeBranch.id));
  const checkReport = (embedded: boolean, index: number) => assert.deepEqual(fixtureSite.reports[index], {
    origin: "null", embedded, parentBlocked: embedded ? true : null, cookiesBlocked: true, workerBlocked: true,
    apiBlocked: true, noCorsReadBlocked: true, wsBlocked: true, external: "Fixture data",
  });
  const brand = `(() => {
    if (document.readyState !== 'complete') return null;
    const body = getComputedStyle(document.body);
    const header = getComputedStyle(document.querySelector('.masthead'));
    const link = getComputedStyle(document.querySelector('.product-name'));
    const fonts = [...document.fonts].map(face => [face.weight, face.status]);
    // A nested frame can be complete before its first layout asks for the fonts. Wait for their actual states.
    if (fonts.some(([, status]) => status === 'unloaded' || status === 'loading')) return null;
    return [self.origin, body.backgroundColor, header.backgroundColor, link.color, body.fontFamily, body.fontWeight,
      link.fontWeight, fonts];
  })()`;
  const expectedBrand = ["null", "rgb(242, 246, 241)", "rgb(22, 37, 29)", "rgb(184, 237, 138)",
    '"Source Code Pro", ui-monospace, Consolas, monospace', "400", "600", [["400", "loaded"], ["600", "loaded"]]];

  const stopSeeding = await browser.onNewDocument(`window.originalFetch = fetch;
    window.fetch = (url, ...args) => url !== '${pagesLibraryApi}' ? originalFetch(url, ...args)
      : new Promise(resolve => { window.releaseMetadata = () => resolve(originalFetch(url, ...args)); });`);
  const atBottom = `(() => { const box = document.querySelector('#transcript');
    return box.scrollHeight - box.scrollTop - box.clientHeight < 40; })()`;
  await browser.navigate(base);
  await stopSeeding();
  await wait(`typeof window.releaseMetadata === 'function'`);
  assert.equal(await browser.evaluate(atBottom), true);
  await browser.evaluate(`window.fetch = originalFetch; window.releaseMetadata(); undefined`);
  await wait(`document.querySelector('${staticFrame}') !== null && document.querySelector('${preview} button') !== null
    && document.querySelector('.format-probe') !== null`);
  assert.equal(await browser.evaluate(atBottom), true, "expanding a preview preserves the bottom of the transcript");
  await browser.evaluate(`document.querySelector('${staticFrame}').scrollIntoView()`);
  await until(() => fixtureSite.requests.includes("/static-render.svg"));
  assert.deepEqual(await browser.waitForFrameValue(base + htmlPath, brand), expectedBrand);
  assert.deepEqual(await browser.evaluate(`[
    document.querySelector('${staticFrame}').getAttribute('sandbox'),
    document.querySelector('${staticFrame}').contentDocument === null,
    document.querySelector('header a[href="/pages"]').textContent,
    ...[...document.querySelectorAll('${preview} a')].map(a => [a.textContent, a.getAttribute('href')]),
  ]`), ["", true, "Pages", ["Open full page", htmlPath], ["Open full page", jsPath]]);
  assert.equal(await browser.evaluate(`document.querySelectorAll('iframe').length`), 1);
  assert.equal(await browser.evaluate(`document.querySelectorAll('${preview}').length`), 2);
  assert.equal(await browser.evaluate(`document.querySelector('.format-probe .card-body').textContent`), "Other tool has valid-looking page details");
  assert.ok(!requested.includes(base + jsPath), "the interactive document is not requested before consent");
  assert.ok(!fixtureSite.requests.includes("/interactive-render.svg"));
  noScripts();

  await tap(`${preview} button`);
  await until(() => fixtureSite.reports.length === 1).catch(error => {
    throw new Error(`No inline probe report: ${JSON.stringify({ fixture: fixtureSite.requests, requested, errors: browser.errors })}`, { cause: error });
  });
  checkReport(true, 0);
  assert.deepEqual(await browser.waitForFrameValue(base + jsPath, brand), expectedBrand);
  await intact();
  assert.equal(await browser.evaluate(`document.querySelector('${jsFrame}').getAttribute('sandbox')`), "allow-scripts");
  await browser.evaluate(`window.keptPage = document.querySelector('${jsFrame}')`);
  const updatedHeading = "Updated interactive fixture";
  await faux.publish(host, "root", { pageId: jsPage.id, html: branded("interactive").replace("Published interactive fixture", updatedHeading) });
  await wait(`document.querySelector('#entries .entry:last-child .card-body')?.textContent.trim() === 'Faux Pages turn finished.'
    && !!document.querySelector('${preview} button')`);
  assert.equal(await browser.evaluate(`window.keptPage === document.querySelector('${jsFrame}')`), true);
  assert.equal(requested.filter(url => url === base + jsPath).length, 1, "editing doesn't reload a running frame or auto-run the new preview");
  await browser.evaluate(`window.originalFetch = fetch;
    window.fetch = (url, ...args) => url === '${pagesLibraryApi}' ? Promise.resolve(new Response(null, { status: 503 })) : originalFetch(url, ...args);
    window.dispatchEvent(new Event('focus'))`);
  await wait(`document.querySelector('#entries').textContent.includes('Could not check page availability.')`);
  assert.equal(await browser.evaluate(`window.keptPage === document.querySelector('${jsFrame}')`), true);
  await browser.evaluate(`window.fetch = originalFetch; window.dispatchEvent(new Event('focus'))`);
  await wait(`!document.querySelector('#entries').textContent.includes('Could not check page availability.')`);

  const earlier = `document.querySelector('#entries').textContent.includes('Earlier Pages history 0')`;
  assert.equal(await browser.evaluate(earlier), false);
  await tap("#older");
  await wait(earlier);
  await browser.evaluate("window.keptBrowsingContext = window.keptPage.contentWindow");
  const port = api.port;
  await api.close();
  api = await startApi(host, health, port);
  await wait(`!(${earlier})`);
  assert.equal(await browser.evaluate(`window.keptBrowsingContext === document.querySelector('${jsFrame}').contentWindow`), true,
    "trimming older history preserves the running browsing context, not just the iframe node");

  // These are top-level navigations: there is no iframe attribute supplying the isolation.
  await browser.navigate(base + htmlPath);
  assert.deepEqual(await until(() => browser.evaluate(brand)), expectedBrand);
  assert.deepEqual(await browser.evaluate(`[self.origin, document.querySelector('h1').textContent,
    document.querySelector('#api-image').naturalWidth]`), ["null", "Published static fixture", 0]);
  await tap("#probe-form");
  assert.ok(!fixtureSite.requests.includes("/static-script.svg"));
  await browser.navigate(base + jsPath);
  assert.deepEqual(await until(() => browser.evaluate(brand)), expectedBrand);
  assert.equal(await browser.evaluate("document.querySelector('h1').textContent"), updatedHeading);
  await until(() => fixtureSite.reports.length === 2);
  checkReport(false, 1);
  await intact();

  const longTitle = "W".repeat(100);
  const { page: longPage } = await faux.publish(host, String(safeBranch.id), { title: longTitle, html: "<p>Long title</p>" });
  const longPath = pagePath(longPage.id);
  const pageRequests = () => requested.filter(url => url.startsWith(base) && pagePathPattern.test(url.slice(base.length))).length;
  const beforeLibrary = pageRequests();
  const row = (page: PageDetails) => `.page-list li[data-page="${page.id}"]`;
  const action = (page: PageDetails, which: string) => `${row(page)} button[data-action="${which}"]`;
  const status = "document.querySelector('#status[role=status]').textContent";
  const focusedLink = "document.activeElement.getAttribute('href')";
  const order = (saved: string[], fresh: string[]) => until(() => browser.evaluate<string[][]>(`Array.from(
    document.querySelectorAll('main .page-list'), list => Array.from(list.querySelectorAll('a'), a => a.getAttribute('href')))`),
  links => JSON.stringify(links) === JSON.stringify([saved, fresh]));
  const checkBounds = async (...groups: PageDetails[][]) => {
    const disabled = await browser.evaluate(`Array.from(document.querySelectorAll('.page-list button:disabled'),
      button => [button.closest('li').dataset.page, button.dataset.action])`);
    assert.deepEqual(disabled, groups.flatMap(group => [[group[0].id, "up"], [group.at(-1)!.id, "down"]]));
  };

  await browser.viewport(1040, 680);
  // Exercise the flat metadata an already-open library can see after a rollback.
  const stopLegacy = await browser.onNewDocument(`const get = window.fetch;
    window.fetch = async (url, ...args) => url === '${pagesLibraryApi}'
      ? Response.json({ sections: [{ id: 1, name: 'Unsorted', pages: ${JSON.stringify([staticPage, jsPage, longPage])} }] })
      : get(url, ...args);`);
  await browser.navigate(base + pagesPath);
  await stopLegacy();
  await assertBranding(browser, "Pages", "Pages · aipatty");
  await order([], [htmlPath, jsPath, longPath]);
  assert.deepEqual(await browser.evaluate(`[
    document.querySelector('header a[href="/"]').textContent,
    Array.from(document.querySelectorAll('main section h2'), heading => heading.textContent),
    document.querySelectorAll('main ul').length,
    document.querySelectorAll('main form, main select, iframe, .page-list a[target]').length,
    [...document.querySelectorAll('.page-list a')].map(a => a.textContent),
    [...document.querySelectorAll('.page-mode')].map(mode => mode.innerText),
  ]`), ["Back to chat", ["Saved", "New"], 2, 0, [title, "Interactive", longTitle], ["Static HTML", "JavaScript", "Static HTML"]]);
  assert.match(await browser.evaluate<string>("document.querySelector('#saved .empty:not([hidden])').textContent"), /floppy-disk/);
  await assertIconButtons(browser, ".page-list button", [title, "Interactive", longTitle].flatMap(name => [
    `Save ${name}`, `Move ${name} up`, `Move ${name} down`, `Delete ${name}`,
  ]));
  await checkBounds([staticPage, longPage]);
  const compact = await browser.evaluate(`Array.from(document.querySelectorAll('.page-list li')).slice(0, 2).every(row => {
    const { height } = row.getBoundingClientRect();
    const title = row.querySelector('a'), link = title.getBoundingClientRect();
    const buttons = Array.from(row.querySelectorAll('button'), button => button.getBoundingClientRect());
    return height >= 39 && height <= 40 && getComputedStyle(title).textDecorationLine === 'underline'
      && buttons.every(({ left, top, bottom, width }) => left >= link.right && top >= link.top && bottom <= link.bottom && width <= 40);
  })`);
  assert.equal(compact, true, "short desktop rows keep underlined titles and all actions on one line");

  const focusedUp = `document.activeElement === document.querySelector(${JSON.stringify(action(longPage, "up"))})`;
  // Reload with the real API, then reorder New without changing a page's URL.
  await browser.navigate(base + pagesPath);
  await order([], [htmlPath, jsPath, longPath]);
  await activate(browser, action(longPage, "up"));
  await order([], [htmlPath, longPath, jsPath]);
  await checkBounds([staticPage, jsPage]);
  assert.equal(await browser.evaluate(status), "Moved page up.");
  assert.equal(await browser.evaluate(focusedUp), true);
  await activate(browser, action(staticPage, "down"));
  await order([], [longPath, htmlPath, jsPath]);
  await activate(browser, action(jsPage, "up"));
  await order([], [longPath, jsPath, htmlPath]);

  await browser.viewport(320, 650);
  await browser.emulateTouch();
  await browser.navigate(`${base + pagesPath}/`);
  await order([], [longPath, jsPath, htmlPath]);
  await checkBounds([longPage, staticPage]);
  const narrow = await browser.evaluate<{ clientWidth: number; scrollWidth: number; lines: number; smallOrClipped: string[] }>(
    `document.fonts.ready.then(() => {
      const { clientWidth, scrollWidth } = document.documentElement;
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('.page-list a'));
      const smallOrClipped = Array.from(document.querySelectorAll('.page-list :is(a, button)')).filter(el => {
        const { width, height, left, right } = el.getBoundingClientRect();
        return width < 44 || height < 44 || left < 0 || right > clientWidth;
      }).map(el => el.ariaLabel ?? el.textContent);
      return { clientWidth, scrollWidth, lines: range.getClientRects().length, smallOrClipped };
    })`);
  // clientWidth excludes a classic vertical scrollbar (unlike innerWidth).
  assert.equal(narrow.scrollWidth, narrow.clientWidth, "no horizontal scroll at 320px");
  assert.ok(narrow.lines > 1, "the long unbroken title wraps");
  assert.deepEqual(narrow.smallOrClipped, [], "the title link and all four controls fit with 44px touch targets");

  const save = action(staticPage, "save");
  await browser.evaluate(`window.originalFetch = fetch;
    window.fetch = (...args) => new Promise(resolve => { window.sendSave = ok => resolve(ok
      ? originalFetch(...args) : Response.json({ error: 'Could not save page.' }, { status: 503 })); });`);
  await activate(browser, save);
  await wait("typeof window.sendSave === 'function'");
  assert.deepEqual(await browser.evaluate(`[document.activeElement === document.querySelector(${JSON.stringify(save)}), ${status},
    [...document.querySelectorAll('.page-list button:enabled')].every(button => button.ariaDisabled === 'true')]`),
  [true, "Saving…", true], "pending actions keep focus without accepting another click");
  await browser.evaluate("window.sendSave(false)");
  await wait(`${status} === 'Could not save page.'`);
  await order([], [longPath, jsPath, htmlPath]);
  await browser.evaluate("window.fetch = originalFetch");
  await activate(browser, save);
  await order([htmlPath], [longPath, jsPath]);
  assert.equal(await browser.evaluate(status), "Page moved to Saved.");
  assert.equal(await browser.evaluate(focusedLink), htmlPath, "Save focuses the moved page's title");
  await checkBounds([staticPage], [longPage, jsPage]);

  const { page: arrival } = await faux.publish(host, String(safeBranch.id), { title: "New arrival", html: "<p>New</p>" });
  const arrivalPath = pagePath(arrival.id);
  await browser.navigate(base + pagesPath);
  await order([htmlPath], [longPath, jsPath, arrivalPath]);
  await touchButton(browser, action(longPage, "save"));
  await order([htmlPath, longPath], [jsPath, arrivalPath]);
  await checkBounds([staticPage, longPage], [jsPage, arrival]);
  assert.equal(await browser.evaluate("document.querySelectorAll('#saved [data-action=save]').length"), 0);

  await browser.viewport(1040, 680);
  await browser.emulateTouch(false);
  await activate(browser, action(longPage, "up"));
  await order([longPath, htmlPath], [jsPath, arrivalPath]);
  await checkBounds([longPage, staticPage], [jsPage, arrival]);
  const [x, y] = await browser.evaluate<[number, number]>(`(() => {
    window.confirm = () => { throw new Error('Pages deletion must not ask for confirmation'); };
    window.deleteRequests = 0;
    const originalFetch = fetch;
    window.fetch = (url, options) => {
      if (options?.method === 'DELETE') window.deleteRequests++;
      return originalFetch(url, options);
    };
    document.addEventListener('click', event => {
      if (event.detail === 2) window.repeatTarget = event.target.closest('button[data-action="trash"]')?.closest('li').dataset.page;
    });
    const { left, top, width, height } = document.querySelector(${JSON.stringify(action(jsPage, "trash"))}).getBoundingClientRect();
    return [left + width / 2, top + height / 2];
  })()`);
  await browser.mouse("mousePressed", x, y);
  await browser.mouse("mouseReleased", x, y);
  await order([longPath, htmlPath], [arrivalPath]);
  assert.match(await browser.evaluate<string>(status), /Page deleted/);
  assert.equal(await browser.evaluate(focusedLink), arrivalPath, "focus moves to a nearby title in New after deletion");
  await browser.mouse("mousePressed", x, y, 2);
  await browser.mouse("mouseReleased", x, y, 2);
  assert.deepEqual(await browser.evaluate("[window.repeatTarget, window.deleteRequests]"), [arrival.id, 1],
    "the second click of the same gesture must not delete the row that moved under the pointer");
  assert.equal((await fetch(base + jsPath)).status, 404);
  await browser.navigate(base + pagesPath);
  await order([longPath, htmlPath], [arrivalPath]);
  await activate(browser, action(longPage, "trash"));
  await order([htmlPath], [arrivalPath]);
  assert.equal(await browser.evaluate(focusedLink), htmlPath, "focus moves to a nearby title in Saved after deletion");
  assert.equal((await fetch(base + longPath)).status, 404);
  assert.equal(pageRequests(), beforeLibrary, "the trusted library requests no published HTML");

  await browser.navigate(base);
  await wait(`document.querySelector('#entries').textContent.includes('Page no longer available.') && !!document.querySelector('${staticFrame}')`);
  assert.equal(await browser.evaluate(`document.querySelector('${jsFrame}') === null && !document.querySelector('${preview} button')`), true);
  assert.equal(fixtureSite.reports.length, 2);
  await intact();
});

test("a saved codemode batch previews only its successful Pages and runs each interactive page on demand", { skip: !chrome, timeout: 60_000 }, async t => {
  const faux = fauxPages();
  const host = await openHost(fauxConfig(await fixture(t)), { models: faux.models });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  const fixtureSite = await pagesBrowserFixture(t, (await host.newBranch("Empty script probe")).id);
  const publish = (title: string, interactive: boolean) => `tools.publish_page(${JSON.stringify({
    title, interactive, html: fixtureSite.html(interactive ? "interactive" : "static"),
  })})`;
  const browser = await openBrowser(t);
  const requested = await browser.watchRequests();
  const wait = (expression: string) => until(() => browser.evaluate<boolean>(expression));
  const preview = '[data-format="page-preview"]';
  const previews = `document.querySelectorAll(${JSON.stringify(preview)})`;
  await browser.navigate(base);
  const { result } = await faux.runCode(host, "root", `
    const first = await ${publish("First script page", true)};
    await ${publish("Static script page", false)};
    await ${publish("Another script page", true)};
    const pageId = first.slice(-33, -1);
    await tools.publish_page({ pageId, title: "Renamed script page" });
    try { await tools.publish_page({ pageId, interactive: false, title: "Rejected edit" }); } catch (error) { console.log(String(error)); }
    console.log("Unrelated script output");
    throw new Error("Fixture failed after publishing");
  `);
  assert.ok(result?.role === "toolResult" && result.isError, result && messageText(result));
  const [first, staticPage, other] = (result.details as { [publishedPagesField]: PageDetails[] })[publishedPagesField];
  const [firstPath, staticPath, otherPath] = [first, staticPage, other].map(page => pagePath(page.id));
  const frame = (path: string) => `iframe[src="${path}"]`;
  await wait(`${previews}.length === 3 && [...${previews}].every(group => group.querySelector('a'))`);
  assert.deepEqual(await browser.evaluate(`Array.from(${previews}, group => [group.querySelector('strong').textContent,
    group.querySelector('a').getAttribute('href'), group.querySelector('button')?.textContent || null,
    group.querySelector('iframe')?.getAttribute('sandbox') ?? null])`), [
    ["Renamed script page · JavaScript", firstPath, "Run inline", null],
    ["Static script page · Static HTML", staticPath, null, ""],
    ["Another script page · JavaScript", otherPath, "Run inline", null],
  ]);
  const output = await browser.evaluate<string>("document.querySelector('.tool-error .page-preview-output').textContent");
  assert.match(output, /Cannot change.*execution mode.*Unrelated script output.*Fixture failed after publishing/s);
  assert.ok(output.includes("publish_page (error)"), "keep the codemode error and child diagnostics");
  await browser.evaluate(`document.querySelector(${JSON.stringify(frame(staticPath))}).scrollIntoView()`);
  await until(() => fixtureSite.requests.includes("/static-render.svg"));
  assert.ok(!fixtureSite.requests.some(path => path.endsWith("-script.svg")));
  assert.ok(!requested.includes(base + firstPath) && !requested.includes(base + otherPath));

  await browser.evaluate(`${previews}[0].querySelector('button').click()`);
  await until(() => fixtureSite.reports.length === 1);
  assert.equal(await browser.evaluate(`window.kept = document.querySelector(${JSON.stringify(frame(firstPath))}).contentWindow;
    document.querySelector(${JSON.stringify(frame(firstPath))}).getAttribute('sandbox')`), "allow-scripts");
  assert.ok(!requested.includes(base + otherPath), "the other interactive preview still needs its own click");

  const fakeLink = `[Fake preview](${firstPath})`;
  await faux.runCode(host, "root", `console.log(${JSON.stringify(fakeLink)}); return ${JSON.stringify({
    [publishedPagesField]: [{ ...first, mode: "static" }],
  })};`);
  const lastResult = `[...document.querySelectorAll('.toolResult .card-body')].at(-1)`;
  await wait(`${lastResult}.textContent.includes('Fake preview')`);
  assert.deepEqual(await browser.evaluate(`[${previews}.length, ${lastResult}.childElementCount,
    window.kept === document.querySelector(${JSON.stringify(frame(firstPath))}).contentWindow]`), [3, 0, true]);
  const checks = requested.filter(url => url === base + pagesLibraryApi).length;
  await browser.evaluate("window.dispatchEvent(new Event('focus'))");
  await until(() => requested.filter(url => url === base + pagesLibraryApi).length > checks);
  assert.equal(requested.filter(url => url === base + firstPath).length, 1, "redraws and checks do not rerun inline JS");

  await browser.navigate("about:blank");
  await browser.navigate(base);
  await wait(`${previews}.length === 3 && [...${previews}].filter(group => group.querySelector('button')).length === 2`);
  assert.equal(await browser.evaluate(`document.querySelectorAll('iframe').length`), 1, "a reload restores previews, not JS consent");
  assert.equal(fixtureSite.reports.length, 1);
  await browser.evaluate(`${previews}[2].querySelector('a').click()`, true);
  await until(async () => (await browser.tabs()).includes(base + otherPath));
  await until(() => fixtureSite.reports.length === 2);
  assert.equal((fixtureSite.reports[1] as { embedded: boolean }).embedded, false);
  assert.deepEqual(browser.errors, []);
});

test("app load and step failures fall back without leaking async results to another branch", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const web = join(dir, "late.ts");
  await writeFile(web, `
    // A gate for this test only. Switch branches while import is still pending.
    await new Promise<void>(resolve => { globalThis.releaseFixture = resolve; });
    export const steps = [
      { name: "header", surround({ branch }: { branch: number }) { return { style: "must-not-apply", header: [{ label: "Fixture " + branch }] }; } },
      { name: "broken", surround() { throw new Error("test step crashed"); } },
    ];
  `);
  const host = await openHost(fauxConfig(dir), { apps: [fixtureApp("late", { web: pathToFileURL(web) }),
    fixtureApp("missing", { web: pathToFileURL(join(dir, "missing.ts")) })] });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const side = await host.fork(root, { title: "App side" });
  const base = `http://127.0.0.1:${api.port}`;
  const browser = await openBrowser(t);
  await browser.navigate(`${base}/#${side.id}`);
  await waitFor(browser, "the side branch", value => value.title === "App side");
  await compose(browser, "/connect missing");
  await compose(browser, "/connect late");
  await until(() => browser.evaluate<boolean>("typeof globalThis.releaseFixture === 'function'"));
  await browser.evaluate(click(`[data-branch='${root.id}'] button`));
  await waitFor(browser, "the root", value => value.title === "Main");
  await browser.evaluate("globalThis.releaseFixture()");
  await say(host, "root", "**Normal chat after the import**");
  await waitFor(browser, "the ordinary response", value => value.messages.some(text => text.includes("Faux reply")));
  assert.deepEqual(await browser.evaluate("[document.querySelector('#card-header').hidden, document.querySelector('#card-notice').hidden, document.body.className]"), [true, true, ""]);
  await browser.evaluate(click(`[data-branch='${side.id}'] button`));
  const diagnostic = () => browser.evaluate<string>("document.querySelector('#card-notice').textContent");
  const problems = await until(diagnostic, text => text.includes("late/broken") && text.includes("missing"));
  assert.match(problems, /Could not load cards for app missing/);
  assert.match(problems, /test step crashed/);
  assert.deepEqual(await browser.evaluate("[document.querySelector('#card-header').textContent, document.body.className]"), [`Fixture ${side.id}`, ""]);
  await compose(browser, "/disconnect missing");
  await compose(browser, "/disconnect late");
  await until(() => browser.evaluate<boolean>("document.querySelector('#card-header').hidden && document.querySelector('#card-notice').hidden"));
  assert.deepEqual(browser.errors, []);
});

test("Accounts on a phone imports, learns from selected rows, and charts a later statement", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const side = await host.newBranch("Example finance");
  const base = `http://127.0.0.1:${api.port}`;
  const browser = await openBrowser(t);
  await browser.viewport(375, 780);
  const requests = await browser.watchRequests();
  const evaluate = browser.evaluate;
  const wait = async (expression: string) => {
    try { await until(() => evaluate<boolean>(expression)); }
    catch (error) {
      throw new Error(`Accounts page did not reach ${expression}: ${await evaluate("location.pathname + ': ' + (document.getElementById('startup')?.innerText ?? document.title)")}; ${browser.errors.join("; ")}`, { cause: error });
    }
  };
  const tap = (selector: string) => evaluate(click(selector));
  const hasText = (selector: string, text: string) => wait(`document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`);
  const set = (id: string, value: string) => evaluate(`{
    const input = document.getElementById(${JSON.stringify(id)});
    input.value = ${JSON.stringify(value)};
    for (const kind of ['input', 'change']) input.dispatchEvent(new Event(kind, { bubbles: true }));
  }`);
  const upload = async (csv: string) => {
    await evaluate(`{
      const files = new DataTransfer();
      files.items.add(new File([${JSON.stringify(csv)}], 'example.csv', { type: 'text/csv' }));
      const field = document.getElementById('import-file');
      field.files = files.files;
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }`);
    await tap("#preview-import");
    await wait("!document.getElementById('import-preview').hidden");
  };
  const noScroll = async () => assert.equal(await evaluate("document.documentElement.scrollWidth === document.documentElement.clientWidth"), true);
  const header = "date,details,payment_type,amount,transaction_id\r\n";
  await browser.navigate(`${base}/#${side.id}`);
  await waitFor(browser, "the example finance branch", state => state.title === "Example finance");
  await compose(browser, "/connect accounts");
  await wait(`document.querySelector('#card-header a[href="/apps/accounts/?branch=${side.id}"]') !== null`);
  await tap("#card-header a");
  await wait("document.getElementById('no-accounts')?.hidden === false");
  await assertBranding(browser, "Accounts", "Accounts · aipatty");
  assert.equal(await evaluate("document.getElementById('chat-link').getAttribute('href')"), `/#${side.id}`);

  await tap("#no-accounts a");
  await set("import-account", "Example checking");
  await set("import-currency", "GBP");
  await upload("\uFEFF" + header + '2026-01-04,"<b>Example & Market</b>, Till 2",Card,-1.10,m1\r\n' +
    '2026-01-05T18:00,"<b>Example & Market</b>,\r\n\t till 2",Card,-2.30,m2\r\n');
  await hasText("#preview-summary", "2 new (0 automatic)");
  assert.equal(await evaluate("document.querySelector('#preview-rows b') === null"), true, "statement text stays literal");
  await noScroll();
  await tap("#commit-import");
  await hasText("#import-status", "Imported 2 transactions");
  await tap("#import-status a");
  await hasText("#ledger-status", "2 need review");
  await tap(".ledger-card button");
  await hasText("#edit-original", "2026-01-05T18:00");
  await wait("!document.getElementById('edit-fields').hidden");
  assert.equal(await evaluate("document.querySelector('#edit-merchant').value"), "<b>Example & Market</b>, till 2");
  await hasText("#edit-original .bank-details", ",\r\n\t till 2");
  assert.equal(await evaluate("document.querySelectorAll('#edit-fields input:checked').length"), 0, "the suggestion selects neither a rule nor backfill");
  await set("edit-kind", "expense");
  await set("edit-category", "Household");
  await set("edit-subcategory", "Other");
  await set("edit-merchant", "Example Market");
  await tap("#match-heading");
  await tap("#match-rows input");
  await tap("#save-rule");
  await hasText("#edit-effect", "1 other selected rows");
  await tap("#edit-fields button[type=submit]");
  await hasText("#notice", "1 other rows updated. Rule saved and enabled.");
  await hasText("#ledger-status", "0 need review");
  await set("ledger-queue", "all");
  await tap("#ledger-form button");
  await hasText(".ledger-card:nth-child(1)", "Category: Household · Operator-approved");
  await hasText(".ledger-card:nth-child(2)", "Subcategory: Other · Automatic");
  await tap(".ledger-card button");
  await wait("!document.getElementById('edit-fields').hidden");
  assert.equal(await evaluate("document.querySelector('#edit-merchant').value"), "Example Market", "opening an approved row preserves the saved merchant");
  await tap("#cancel-edit");
  await set("ledger-to", "2026-01-04");
  await tap("#ledger-form button");
  await wait("document.querySelectorAll('.ledger-card').length === 1");
  await tap(".accounts-header a[href='#rules']");
  await hasText(".rule-card", "Active · Example checking · GBP · money out");

  await tap(".accounts-header a[href='#import']");
  const pharmacy = "Example pharmacy " + "x".repeat(62);
  await upload(header + '2026-01-07,"<b>EXAMPLE & MARKET</b>, till 2",Card,-3.20,m3\r\n' +
    `2026-01-05,"  Example pharmacy\n  ${"x".repeat(62)}🧪 Tail  ",Card,-5.00,h1\r\n`);
  await hasText("#preview-summary", "2 new (1 automatic)");
  await tap("#commit-import");
  await hasText("#import-status", "Imported 2 transactions");
  await tap("#import-status a");
  await hasText("#ledger-status", "1 need review");
  assert.deepEqual(await evaluate("['ledger-account','ledger-currency','ledger-to'].map(id => document.getElementById(id).value)"), ["Example checking", "GBP", ""]);
  await tap(".ledger-card button");
  await hasText("#edit-original .bank-details", "🧪 Tail  ");
  await wait("!document.getElementById('edit-fields').hidden");
  assert.equal(await evaluate("document.querySelector('#edit-merchant').value"), pharmacy, "discard the code point crossing 80 UTF-16 units");
  await set("edit-kind", "expense");
  await set("edit-category", "Health");
  await set("edit-subcategory", "Other");
  await tap("#edit-fields button[type=submit]");
  await hasText("#ledger-status", "0 need review");

  await tap(".accounts-header a[href='#dashboard']");
  await hasText("#totals", "11.60 GBP");
  await hasText(".block-svg rect title", "Household · 6.60 GBP");
  await hasText(".block-legend button", "Household");
  await tap(".block-legend button");
  await hasText(".block-legend button", "Other");
  await tap(".block-legend button");
  await hasText(".block-legend", "Example Market");
  await wait("document.querySelectorAll('#trend-chart .trend-svg circle').length === 2");
  await set("scope-from", "2026-01-04");
  await set("scope-to", "2026-01-07");
  await tap("#scope-form button");
  await set("trend-period", "week");
  await set("trend-dimension", "subcategory");
  await tap("#trend-form button");
  await wait("document.querySelectorAll('#trend-chart polyline').length === 2");
  await hasText("#trend-chart", "Health / Other");
  await hasText("#trend-chart", "Household / Other");
  await hasText("#trend-chart", "2025-12-29");
  await tap("#series-controls input:checked");
  await wait("document.querySelectorAll('#trend-chart polyline').length === 1");
  await set("trend-category", "Household");
  await set("trend-subcategory", "Other");
  await set("trend-merchant", "EXAMPLE MARKET");
  await tap("#trend-form button");
  await hasText("#trend-chart .period-detail", "5.50 GBP");
  await noScroll();
  await browser.viewport(1280, 900);
  await noScroll();
  await tap("#review-summary a");
  await wait("location.hash === '#ledger'");
  assert.deepEqual(await evaluate("['ledger-currency','ledger-account','ledger-from','ledger-to'].map(id => document.getElementById(id).value)"), ["GBP", "", "2026-01-04", "2026-01-07"]);

  await tap(".accounts-header a[href='#import']");
  await set("import-account", "Example second account");
  await upload(header + "2026-01-08,Example cafe,Card,-2.20,c1\r\n");
  await evaluate(`{
    const fetchActual = window.fetch.bind(window);
    window.fetch = (url, ...args) => url === '/apps/accounts/api/setup'
      ? Promise.resolve(new Response('{"error":"Synthetic refresh failure"}', { status: 503 }))
      : fetchActual(url, ...args);
  }`);
  await tap("#commit-import");
  await hasText("#import-status", "Imported 1 transactions");
  await hasText("#notice", "Reload Accounts");
  assert.equal(await evaluate("document.querySelector('#import-status a') === null"), true, "a failed refresh does not offer an incorrectly scoped review link");
  assert.ok(requests.filter(url => /^https?:/.test(url)).every(url => url.startsWith(base + "/")), "Accounts needs only the existing private listener");
  assert.ok(requests.every(url => !url.includes("/api/import/pdf")), "CSV-only previews do not touch PDF disclosure or extraction");

  // Reset asks once, then empties the ledger and returns the overview to its first-run state.
  await browser.navigate(`${base}/apps/accounts/#dashboard`);
  await wait("document.getElementById('reports')?.hidden === false");
  await tap("#reset-ledger");
  await wait("document.getElementById('reset-dialog').open");
  await noScroll();
  await tap("#cancel-reset");
  await wait("!document.getElementById('reset-dialog').open");
  assert.notDeepEqual((await (await fetch(base + "/apps/accounts/api/ledger")).json()).rows, [], "cancelling deletes nothing");
  await tap("#reset-ledger");
  await tap("#confirm-reset");
  await wait("!document.getElementById('reset-dialog').open");
  assert.match(await evaluate<string>("document.getElementById('notice').textContent + ' | ' + document.getElementById('reset-status').textContent"),
    /^Deleted \d+ transactions and all accounts and rules\. Proposals cleared\. \| /);
  await wait("document.getElementById('no-accounts').hidden === false && document.getElementById('reports').hidden");
  assert.deepEqual((await (await fetch(base + "/apps/accounts/api/ledger")).json()).rows, []);
  assert.deepEqual((await (await fetch(base + "/apps/accounts/api/setup")).json()).accounts, []);
  assert.deepEqual(browser.errors, []);
});

test("Accounts reviews individual labels on mobile, separately from a mixed rule batch", { skip: !chrome, timeout: 60_000 }, async t => {
  const models = createModels(), faux = fauxProvider();
  models.setProvider(faux.provider);
  const dir = await fixture(t);
  const host = await openHost(fauxConfig(dir), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}`;
  const accounts = `${base}/apps/accounts/`;
  const request = async (path: string, method = "GET", body?: object) => {
    const response = await fetch(`${accounts}api/${path}`, { method,
      ...(body && { headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const file = { account: "Example account", currency: "GBP", csv: "date,details,amount\n" +
    "2026-01-12,Fixture statement text,-4.25\n2026-01-13,<b>Second statement text</b>,3.10" };
  const { token } = await request("import/preview", "POST", file);
  await request("import/commit", "POST", { ...file, token });
  const edit = await request("transactions/1");
  await request("transactions/1", "PUT", { token: edit.token, kind: "expense", category: "Household", subcategory: "Other", merchant: "<b>Old example</b>" });

  const side = await host.newBranch("Synthetic proposal example");
  const branch = (await host.conversation(String(side.id)))!;
  const connected = await fetch(`${base}/api/conversations/${side.id}/messages`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "/connect accounts" }),
  });
  assert.equal(connected.status, 202);
  const turn = async (name: string, args: JsonObject, id: string) => {
    const reply = name.startsWith("accounts_propose_") ? "Open [Accounts](/apps/accounts/) and select **Proposals**." : "Done.";
    faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" }), fauxAssistantMessage(reply)]);
    const submission = await host.submit(branch, { type: "input", content: "Synthetic Accounts chat request" });
    assert.equal((await submission.wait(ctx)).status, "done");
    const result = (await branch.entries({}, 30, undefined, ctx)).items.flatMap(entry => entry.model ?? [])
      .find(message => message.role === "toolResult" && message.toolCallId === id);
    assert.ok(result?.role === "toolResult" && !result.isError);
    return JSON.parse(messageText(result));
  };
  const targets: [string, number][] = accountsSqlAvailable
    ? (await turn("accounts_query_sql", { sql: `${proposalIdSelect.replace(" AS id FROM", " AS id, t.revision FROM")} AND t.id IN (1, 2) ORDER BY t.id LIMIT 2` }, "demo-sql")).rows
    : [1, 2].map(rowId => [fixtureProposalId(join(dir, "apps", "accounts", "accounts.sqlite"), rowId), rowId === 1 ? 1 : 0]);
  const exampleIds = targets.map(([id]) => id);
  const changes = [{ id: exampleIds[0], kind: "transfer", category: null, subcategory: null, merchant: "<em>New example</em>" }];
  const first = await turn("accounts_propose_classification", { changes: [{ id: exampleIds[1], kind: "income", category: "Income", subcategory: "Other" }] }, "demo-first");
  await turn("accounts_propose_classification", { changes, includeClassified: true }, "demo-second");
  const browser = await openBrowser(t);
  await browser.viewport(375, 780);
  const requests = await browser.watchRequests();
  await browser.navigate(`${base}/#${side.id}`);
  const link = await until(() => browser.evaluate<string | undefined>(`document.querySelector('a[href="/apps/accounts/"][target="_blank"]')?.getAttribute('href')`));
  assert.equal(link, first.review, "the fallback app root is a clickable link in chat");
  await activate(browser, `#card-header a[href="/apps/accounts/?branch=${side.id}"]`);
  await until(() => browser.evaluate<boolean>("location.pathname === '/apps/accounts/' && document.querySelector('#startup')?.hidden"));
  assert.equal(await browser.evaluate("document.querySelector('#chat-link').getAttribute('href')"), `/#${side.id}`);
  await activate(browser, ".accounts-header nav a[href='#proposals']");
  const { evaluate, hasText, wait } = accountsEditorControls(browser);
  const label = (id: number) => `#label-rows [data-row-id="${id}"]`;
  const decision = (id: number, action: "Approve" | "Reject") => `${label(id)} button[aria-label="${action} label for transaction #${id}"]`;
  await hasText("approve-all-labels", "Approve all (2)");
  await hasText("label-counts", "2 pending · 0 approved · 0 rejected");
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#label-rows li'), row => row.dataset.rowId)"), ["2", "1"]);
  await activate(browser, `${label(1)} summary`);
  await hasText("label-rows", "Merchant: <b>Old example</b>");
  const reviewLabels = await evaluate<string>(`document.querySelector(${JSON.stringify(label(1))}).innerText`);
  for (const expected of ["Money out", "Example account · 2026-01-12", "Fixture statement text", "Current labels", "Provenance: Operator-approved",
    "Category: Household", "Subcategory: Other", "Proposed: Transfer / card repayment", "Merchant: <em>New example</em>", "Changes existing labels"]) {
    assert.ok(reviewLabels.includes(expected), expected);
  }
  assert.equal(await evaluate("document.querySelector('#label-rows b, #label-rows em') === null"), true);
  assert.equal(await evaluate("document.documentElement.scrollWidth === document.documentElement.clientWidth"), true);
  const beforeCorrection = (await request("transactions/1")).row;
  assert.equal(beforeCorrection.merchant, "<b>Old example</b>");
  const amended = await turn("accounts_propose_classification", { updatePending: true,
    changes: [{ id: targets[0][0], revision: targets[0][1], merchant: "<em>Corrected example</em>" }] }, "demo-correction");
  assert.deepEqual(amended, { status: "private_label_queue", review: "/apps/accounts/", tab: "Proposals", updated: 1, skipped: 0 });
  await activate(browser, decision(1, "Reject"));
  await hasText("label-status", "No changes were made. Refresh the label queue.");
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(decision(1, "Approve"))}).disabled`), true);
  assert.deepEqual((await request("transactions/1")).row, beforeCorrection);
  await activate(browser, "#refresh-labels");
  await hasText("label-rows", "Merchant: <em>Corrected example</em>");
  await hasText("label-counts", "2 pending · 0 approved · 0 rejected");
  assert.deepEqual((await request("transactions/1")).row, beforeCorrection, "refresh does not retry the decision");
  const untouched = (await request("transactions/2")).row;
  // Simulate a rapid second tap on a surviving row even if the browser reports detail=1.
  await evaluate(`{
    const list = document.getElementById('label-rows');
    new MutationObserver((_, watcher) => {
      if (list.children.length !== 1) return;
      watcher.disconnect();
      list.querySelector('button').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    }).observe(list, { childList: true });
  }`);
  await activate(browser, decision(1, "Approve"));
  await hasText("label-counts", "1 pending · 1 approved · 0 rejected");
  await hasText("label-status", "Transaction label approved");
  await hasText("label-rows", "<b>Second statement text</b>");
  await hasText("label-rows", "Money in");
  assert.equal(await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(`${label(2)} h4`)})`), true);
  await browser.key("Enter");
  assert.deepEqual((await request("transactions/2")).row, untouched);
  await browser.navigate("about:blank");
  await browser.navigate(`${accounts}#proposals`); // New document, same durable queue.
  await hasText("label-counts", "1 pending · 1 approved · 0 rejected");
  await hasText("label-rows", "<b>Second statement text</b>");
  await browser.emulateTouch();
  await touchButton(browser, decision(2, "Reject"));
  await hasText("label-counts", "0 pending · 1 approved · 1 rejected");
  await hasText("label-status", "No pending label suggestions");
  assert.deepEqual((await request("transactions/2")).row, untouched);
  const { row } = await request("transactions/1");
  assert.deepEqual([row.details, row.kind, row.category, row.subcategory, row.merchant, row.provenance, row.revision],
    ["Fixture statement text", "transfer", null, null, "<em>Corrected example</em>", "approved", 2]);
  async function importFixture(csvRows: string[]) {
    const fixture = { ...file, csv: `date,details,amount,transaction_id\n${csvRows.join("\n")}` };
    const { token } = await request("import/preview", "POST", fixture);
    await request("import/commit", "POST", { ...fixture, token });
  }
  await importFixture([
    "2026-02-01,<b>Fixture Market</b>,-5,market-anchor", "2026-02-01,Fixture Cafe 1,-7,cafe-anchor",
    "2026-02-01,Fixture Payroll,10,payroll-anchor", "2026-02-02,<b>Fixture Market</b>,-6,market-protected",
    ...Array.from({ length: 26 }, (_, i) => `2001-02-01,Fixture Cafe ${i + 10},-7,cafe-${i}`),
    "2026-02-03,Fixture recovery row,-2,recovery-example",
  ]);
  const protectedRow = await request("transactions/6");
  await request("transactions/6", "PUT", { token: protectedRow.token, kind: "unassigned" });
  const ids: string[] = accountsSqlAvailable
    ? (await turn("accounts_query_sql", { sql: `${proposalIdSelect} AND t.id BETWEEN 3 AND 5 ORDER BY t.id LIMIT 3` }, "rule-ids")).rows.flat()
    : [3, 4, 5].map(rowId => fixtureProposalId(join(dir, "apps", "accounts", "accounts.sqlite"), rowId));
  const fields = { kind: "expense", category: "Household", subcategory: "Groceries", merchant: "<em>Fixture Market</em>" };
  const rules: JsonObject[] = [
    { exampleId: ids[0], matchMode: "exact", classification: fields, applyExisting: true, saveForFuture: false },
    { exampleId: ids[1], matchMode: "regex", pattern: "^Fixture Cafe [0-9]+$", classification: { ...fields, merchant: "Fixture Cafe" },
      applyExisting: true, saveForFuture: true },
    { exampleId: ids[2], matchMode: "exact", classification: { kind: "income", category: "Income", subcategory: "Salary & wages", merchant: null },
      applyExisting: false, saveForFuture: true },
  ];
  assert.deepEqual(await turn("accounts_propose_rules", { rules }, "rule-proposal"), {
    status: "pending_private_approval", review: "/apps/accounts/", tab: "Proposals", expiresInSeconds: 600,
  });
  const { proposal } = await request("proposals");
  const invalidOrigin = await fetch(`${accounts}api/proposals`, { method: "POST", headers: {
    Origin: "https://outside.example", "Content-Type": "application/json",
  }, body: JSON.stringify({ token: proposal.token, action: "approve" }) });
  assert.equal(invalidOrigin.status, 403);
  assert.deepEqual((await request("rules?matchModes=all")).rows, []);
  assert.equal((await request("transactions/3")).row.kind, "unassigned");

  const recoveryId = fixtureProposalId(join(dir, "apps", "accounts", "accounts.sqlite"), 33);
  await turn("accounts_propose_classification", { changes: [{ id: recoveryId, kind: "transfer" }] }, "recovery-label");
  await activate(browser, "#refresh-labels");
  await hasText("approve-all-labels", "Approve all (1)");
  // The actual private POST commits, but its reply never reaches the decision handler.
  await evaluate(`{
    const realFetch = window.fetch.bind(window);
    window.fetch = async (path, options) => {
      const response = await realFetch(path, options);
      if (path.endsWith('/api/classification-proposals') && options.method === 'POST' && response.ok) {
        window.fetch = realFetch;
        await response.json();
        throw new TypeError('Synthetic lost label reply');
      }
      return response;
    };
  }`);
  await activate(browser, "#approve-all-labels");
  await hasText("label-status", "refresh to see whether your changes were saved");
  assert.equal(await evaluate("document.getElementById('approve-all-labels').disabled"), true);
  assert.equal((await request("transactions/33")).row.revision, 1);
  assert.equal((await request("proposals")).proposal.token, proposal.token, "a bulk label decision never acts on the pending rule batch");
  assert.deepEqual((await request("rules?matchModes=all")).rows, []);
  await activate(browser, "#refresh-labels");
  await hasText("label-counts", "0 pending · 2 approved · 1 rejected");
  assert.equal((await request("transactions/33")).row.revision, 1, "recovery does not repeat the write");

  await turn("accounts_propose_classification", { changes: [
    { id: ids[0], ...fields }, { id: ids[2], kind: "income", merchant: "Example payroll" },
  ] }, "rule-lane-labels");
  await activate(browser, "#refresh-labels");
  await hasText("label-rows", "<b>Fixture Market</b>");
  await hasText("label-counts", "2 pending · 2 approved · 1 rejected · 0 outdated");
  await activate(browser, "#refresh-proposal");
  await hasText("proposal-rows", "Existing rows to classify as Automatic: 28 · New active rules to save: 2");
  const review = await evaluate<string>("document.getElementById('proposal-rows').innerText");
  for (const expected of ["Example account · GBP · money out", "Exact match on normalized details", "<b>fixture market</b>",
    "Category: Household", "Subcategory: Groceries", "Merchant: <em>Fixture Market</em>", "<b>Fixture Market</b>",
    "Skips 1 operator-approved", "Do not save a future rule.", "Regex on original details", "^Fixture Cafe [0-9]+$",
    "View 5 of 27 matching rows to be changed", "Save and enable for future imports.", "money in", "This example will not change.",
    "Existing rows: not requested; 0 changes from this rule.", "oldest matching active regex"]) assert.ok(review.includes(expected), expected);
  await activate(browser, ".proposal-card:first-of-type summary");
  assert.equal(await evaluate("document.querySelector('details[open] li .bank-details').textContent"), "<b>Fixture Market</b>");
  assert.equal(await evaluate("document.querySelector('#proposal-rows b, #proposal-rows em') === null"), true);
  assert.equal(await evaluate("document.documentElement.scrollWidth === document.documentElement.clientWidth"), true);

  await importFixture(["2000-01-01,Fixture Cafe 99,-5,off-sample"]);
  await activate(browser, "#approve-proposal");
  await hasText("proposal-status", "This rule proposal is stale. No changes were made.");
  assert.deepEqual((await request("rules?matchModes=all")).rows, []);
  await turn("accounts_propose_rules", { rules }, "updated-rule-proposal");
  await activate(browser, "#refresh-proposal");
  await hasText("proposal-rows", "Existing rows to classify as Automatic: 29 · New active rules to save: 2");
  await activate(browser, "#approve-proposal");
  await hasText("proposal-status", "Rule batch approved");
  await hasText("label-rows", "Fixture Payroll");
  await hasText("label-counts", "1 pending · 2 approved · 1 rejected · 1 outdated");
  assert.equal(await evaluate("document.querySelector('#approve-proposal').textContent"), "Approve entire rule batch");
  const actual = (await request("ledger")).rows;
  assert.equal(actual.filter((row: { provenance: string }) => row.provenance === "automatic").length, 29);
  assert.equal(actual.find((row: { sourceId: string }) => row.sourceId === "payroll-anchor").kind, "unassigned");
  assert.equal((await request("rules?matchModes=all")).rows.length, 2);

  // A manual save in another client after the tab rendered the item invalidates even a Reject.
  const changed = await request("transactions/5");
  await request("transactions/5", "PUT", { token: changed.token, kind: "unassigned" });
  await activate(browser, decision(5, "Reject"));
  await hasText("label-status", "This label suggestion is outdated. No changes were made.");
  assert.equal(await evaluate("document.querySelectorAll('#label-rows button:enabled').length"), 0);
  await activate(browser, "#refresh-labels");
  await hasText("label-counts", "0 pending · 2 approved · 1 rejected · 2 outdated");
  await hasText("label-scope", "Outdated suggestions are skipped");
  await wait("document.querySelector('#label-scroll').hidden && document.querySelector('#approve-all-labels').disabled");
  assert.ok(requests.filter(url => url.includes("/api/proposals")).every(url => url === `${accounts}api/proposals`));
  assert.ok(requests.filter(url => url.includes("/api/classification-proposals")).every(url =>
    ["", "?view=list"].some(query => url === `${accounts}api/classification-proposals${query}`)));
  assert.deepEqual(browser.errors, []);
});

test("Accounts shows the entire 1,000-label list and touch Approve all requires a fresh review after another client edits", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t), accountsDir = join(dir, "apps", "accounts");
  await mkdir(accountsDir, { recursive: true });
  const description = `<b>${"SyntheticLongDescription".repeat(35)}</b>`;
  const store = openAccountsStore(accountsDir);
  try {
    importLedgerRows(store, Array.from({ length: 1_000 }, (_, i) =>
      `2026-03-11,${i === 998 ? description : `Fixture row ${i + 1}`},Card,-1.25,large-fixture-${i}`));
    const prefix = fixtureProposalId(store.path, 1).slice(0, -1);
    store.queueClassification({ changes: Array.from({ length: 1_000 }, (_, i) => ({ id: prefix + (i + 1), kind: "transfer", merchant: "Example merchant" })) });
  } finally { store.close(); }
  const host = await openHost(fauxConfig(dir));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const origin = `http://127.0.0.1:${api.port}`, accounts = `${origin}/apps/accounts/`;
  const getRow = async (id: number) => (await (await fetch(`${accounts}api/transactions/${id}`)).json()).row;
  const browser = await openBrowser(t);
  const { evaluate, hasText, wait } = accountsEditorControls(browser);
  const requests = await browser.watchRequests();
  await browser.viewport(1_280, 800);
  await browser.navigate(`${accounts}#proposals`);
  await hasText("approve-all-labels", "Approve all (1,000)");
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#label-rows > li'), row => Number(row.dataset.rowId))`),
    Array.from({ length: 1_000 }, (_, i) => i + 1));
  assert.equal(await evaluate(`{
    const list = document.getElementById('label-scroll');
    list.scrollHeight > 1_000 && list.clientHeight < 800;
  }`), true);
  const labelGets = () => requests.filter(url => url === `${accounts}api/classification-proposals?view=list`).length;
  assert.equal(labelGets(), 1, "one bounded GET, not one request per row");
  await activate(browser, "#skip-to-rule-proposals");
  assert.equal(await evaluate("document.activeElement.id"), "rule-proposal-heading");
  await browser.key("Tab");
  assert.equal(await evaluate("document.activeElement.id"), "refresh-proposal");
  for (const [width, height] of [[1_280, 800], [568, 320], [320, 720]]) {
    await browser.viewport(width, height);
    assert.equal(await evaluate("document.documentElement.scrollWidth === document.documentElement.clientWidth"), true);
  }
  await browser.emulateTouch();
  await activate(browser, '[data-row-id="999"] summary');
  await hasText("label-rows", description);
  assert.equal(await evaluate("document.documentElement.scrollWidth === document.documentElement.clientWidth"), true);
  await touchButton(browser, 'button[aria-label="Reject label for transaction #998"]');
  await hasText("label-counts", "999 pending · 0 approved · 1 rejected");
  assert.equal(labelGets(), 1, "an isolated row decision does not download the remaining 999 rows again");
  assert.equal(await evaluate(`document.querySelector('[data-row-id="999"] details').open &&
    document.getElementById('label-scroll').scrollTop > 1_000`), true, "a row decision preserves expanded details and place in the list");
  assert.equal((await getRow(998)).revision, 0);

  const editUrl = `${accounts}api/transactions/11`;
  const { token } = await (await fetch(editUrl)).json();
  const edited = await fetch(editUrl, { method: "PUT", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token, kind: "unassigned" }) });
  assert.equal(edited.status, 200);
  // Deliberate second tap (the first pointer grace window was for rejecting #998).
  await sleep(520);
  await touchButton(browser, "#approve-all-labels");
  await hasText("label-status", "The reviewed label list is no longer current. No changes were made");
  assert.equal(await evaluate("document.getElementById('approve-all-labels').disabled"), true);
  assert.equal((await getRow(1)).revision, 0);
  await activate(browser, "#refresh-labels");
  await hasText("approve-all-labels", "Approve all (998)");
  await wait("!document.getElementById('approve-all-labels').disabled");
  assert.equal((await getRow(999)).revision, 0, "refresh does not retry automatically");
  await sleep(520);
  await touchButton(browser, "#approve-all-labels");
  await hasText("label-status", "Approved 998 transaction labels. No pending label suggestions.");
  await hasText("label-counts", "0 pending · 998 approved · 1 rejected · 1 outdated");
  assert.equal(await evaluate("document.getElementById('label-scroll').hidden && document.activeElement.id === 'refresh-labels'"), true);
  const approved = await getRow(999);
  assert.deepEqual([approved.details, approved.kind, approved.revision, approved.provenance], [description, "transfer", 1, "approved"]);
  assert.equal((await getRow(11)).kind, "unassigned");
  assert.equal((await getRow(998)).revision, 0);
  assert.deepEqual(browser.errors, []);
});

function accountsEditorControls({ evaluate }: Awaited<ReturnType<typeof openBrowser>>) {
  const wait = (source: string) => until(() => evaluate<boolean>(source));
  const tap = (selector: string) => evaluate(click(selector));
  const hasText = (id: string, text: string) => wait(`document.getElementById(${JSON.stringify(id)}).textContent.includes(${JSON.stringify(text)})`);
  const set = (id: string, value: string) => evaluate(`{
    const input = document.getElementById(${JSON.stringify(id)});
    input.value = ${JSON.stringify(value)};
    for (const kind of ['input', 'change']) input.dispatchEvent(new Event(kind, { bubbles: true }));
  }`);
  return { evaluate, wait, tap, hasText, set };
}

test("Accounts regex editor validates and previews explicitly, then edits a paused rule without changing its example", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}/apps/accounts/`;
  async function post(path: string, body: object) {
    const response = await fetch(base + "api/" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  }
  const input = { account: "Example current", currency: "GBP", csv: "date,details,amount,transaction_id\n" +
    "2026-02-02,AMAZON MKTPLACE EXAMPLE123,-3,seed\n2026-02-01,AMAZON MKTPLACE EXAMPLE456,-2,past\n" };
  const { token } = await post("import/preview", input);
  await post("import/commit", { ...input, token });
  const browser = await openBrowser(t);
  await browser.viewport(375, 780);
  const { evaluate, wait, tap, hasText, set } = accountsEditorControls(browser);
  await browser.navigate(base + "#ledger");
  await wait("document.querySelectorAll('.ledger-card').length === 2");
  await tap(".ledger-card:first-child button");
  await hasText("edit-original", "EXAMPLE123");
  assert.equal(await evaluate("document.getElementById('match-mode').value"), "exact");
  await set("edit-kind", "expense");
  await set("edit-category", "Household");
  await set("edit-subcategory", "Other");
  await set("edit-merchant", "Example merchant");
  await set("match-mode", "regex");
  await set("rule-pattern", "(a+)+");
  await tap("#preview-matches");
  await hasText("edit-status", "Groups");
  assert.equal(await evaluate("document.getElementById('save-edit').disabled"), true);
  await set("rule-pattern", "^AMAZON MKTPLACE EXAMPLE[0-9]+$");
  await tap("#preview-matches");
  await hasText("match-rows", "EXAMPLE456");
  assert.equal(await evaluate("document.getElementById('backfill-all-label').hidden"), true);
  await tap("#match-rows input");
  await tap("#save-rule");
  await set("rule-pattern", "^AMAZON MKTPLACE EXAMPLE\\d+$");
  assert.equal(await evaluate("document.querySelectorAll('#match-rows input').length"), 0);
  assert.equal(await evaluate("document.querySelector('#save-rule').checked"), false, "changing the matcher requires fresh approval to enable it");
  await tap("#preview-matches");
  await hasText("edit-status", "Nothing has been saved");
  assert.equal(await evaluate("document.querySelector('#match-rows input').checked"), false);
  const ledger = async () => (await (await fetch(base + "api/ledger")).json()).rows;
  assert.deepEqual((await ledger()).map((row: { provenance: string }) => row.provenance), ["review", "review"]);
  await tap("#match-rows input");
  await tap("#save-rule");
  await tap("#save-edit");
  await hasText("notice", "1 other rows updated. Rule saved and enabled.");
  await tap(".accounts-header a[href='#rules']");
  await hasText("rules-rows", "Regex on original details");
  await tap(".rule-card button:first-child");
  await hasText("rules-rows", "Paused");
  await tap(".rule-card button:nth-child(2)");
  await hasText("edit-rule", "Editing the paused rule");
  assert.equal(await evaluate("document.getElementById('rule-pattern').value"), "^AMAZON MKTPLACE EXAMPLE\\d+$");
  await set("edit-merchant", "Updated rule only");
  await tap("#preview-matches");
  await hasText("edit-status", "Nothing has been saved");
  await tap("#save-edit");
  await hasText("rules-rows", "Updated rule only");
  await hasText("rules-rows", "Paused");
  assert.deepEqual((await ledger()).map((row: { merchant: string }) => row.merchant), ["Example merchant", "Example merchant"]);
  assert.deepEqual((await (await fetch(base + "api/rules")).json()).rows, [], "older open tabs do not receive regex rule IDs");
  const { rows: [{ id }] } = await (await fetch(base + "api/rules?matchModes=all")).json();
  await tap(".rule-card button:nth-child(2)");
  await hasText("edit-rule", "Editing the paused rule");
  assert.equal((await fetch(base + `api/regex-rules/${id}`, { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paused: false }) })).status, 200);
  await tap("#preview-matches");
  await hasText("edit-status", "Close and reopen the editor");
  assert.equal(await evaluate("document.getElementById('save-edit').disabled"), true, "refreshing past matches cannot overwrite a newer rule state");
  assert.equal(await evaluate("document.documentElement.scrollWidth === document.documentElement.clientWidth"), true);
  assert.deepEqual(browser.errors, []);
});

test("Accounts review applies all exact or regex Unassigned matches beyond the filtered ledger and sample", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const base = `http://127.0.0.1:${api.port}/apps/accounts/`;
  async function request(path: string, body?: object, method = body ? "POST" : "GET") {
    const response = await fetch(base + "api/" + path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, path);
    return response.json();
  }
  const header = "date,details,amount,transaction_id\n";
  const fixtures = [
    { account: "Example exact", details: "Fixture Market", pattern: null },
    { account: "Example regex", details: "Fixture Gym 123", pattern: "^Fixture Gym [0-9]+$" },
  ];
  for (const { account, details, pattern } of fixtures) {
    const csv = header + `2026-02-02,${details},-1,seed\n` + Array.from({ length: 44 }, (_, i) =>
      `2026-02-01,${pattern ? `Fixture Gym ${i}` : details},-1,past-${i}\n`).join("");
    const input = { account, currency: "GBP", csv };
    const { token } = await request("import/preview", input);
    await request("import/commit", { ...input, token });
  }
  const browser = await openBrowser(t);
  await browser.viewport(375, 780);
  const { evaluate, wait, tap, hasText, set } = accountsEditorControls(browser);
  const rows = async (account: string) => {
    const query = "ledger?account=" + encodeURIComponent(account);
    const page = await request(query);
    return [...page.rows, ...(await request(query + "&offset=" + page.next)).rows];
  };
  await browser.navigate(base + "#ledger");
  await wait("document.getElementById('startup').hidden");
  for (const { account, details, pattern } of fixtures) {
    const before = await rows(account);
    assert.equal(before.length, 45);
    await set("ledger-account", account);
    await set("ledger-from", "2026-02-02");
    await tap("#ledger-form button");
    await wait(`document.querySelectorAll('.ledger-card').length === 1 && document.getElementById('ledger-rows').textContent.includes(${JSON.stringify(details)})`);
    await tap(".ledger-card button");
    await wait("!document.getElementById('edit-fields').hidden");
    assert.deepEqual(await evaluate(`[
      document.getElementById('apply-existing-label').innerText.trim(),
      document.getElementById('apply-existing-label').nextElementSibling.id,
      document.getElementById('backfill-all-label').getClientRects().length,
      document.getElementById('apply-existing').checked,
      document.getElementById('save-rule').checked
    ]`), ["Apply this to all existing transactions", "save-rule-label", 0, false, false]);
    await hasText("apply-existing-help", "this account and money direction, across all dates, filters and pages");
    await set("edit-kind", "expense");
    await set("edit-category", "Household");
    if (pattern) {
      await set("match-mode", "regex");
      await set("rule-pattern", pattern);
      assert.equal(await evaluate("document.getElementById('apply-existing').disabled"), true);
      await tap("#preview-matches");
      await hasText("edit-status", "Nothing has been saved");
    } else {
      await tap("#match-heading");
    }
    await hasText("match-summary", "44 other matching Unassigned transactions");
    await hasText("match-summary", "25 can be selected individually");
    assert.equal(await evaluate("document.querySelectorAll('#match-rows input').length"), 25);
    await tap("#match-rows input");
    await tap("#apply-existing-label");
    assert.deepEqual(await evaluate(`[
      document.querySelectorAll('#match-rows input:checked').length,
      document.querySelectorAll('#match-rows input:enabled').length,
      document.getElementById('save-rule').checked,
      document.getElementById('save-edit').disabled
    ]`), [0, 0, false, true], "bulk clears individual selections and requires a complete classification");
    await hasText("edit-effect", "Choose both a category and a subcategory");
    await set("edit-subcategory", "Other");
    await hasText("edit-effect", "44 other matching Unassigned transactions will get this classification");
    assert.deepEqual(await rows(account), before, "opening, previewing, and selecting bulk leave both ledger pages unchanged");
    assert.deepEqual((await request("rules?matchModes=all")).rows, []);

    if (pattern) {
      await tap("#save-rule");
      assert.equal(await evaluate("document.getElementById('apply-existing').checked"), true);
    } else {
      // An approval outside both the ledger filter and the 25-row sample invalidates the preview.
      const oldest = `transactions/${before.find(row => row.sourceId === "past-0").id}`;
      await request(oldest, { token: (await request(oldest)).token, kind: "unassigned" }, "PUT");
      const afterApproval = await rows(account);
      await tap("#save-edit");
      await hasText("edit-status", "This edit preview has changed");
      assert.deepEqual(await rows(account), afterApproval);
      await tap("#preview-matches");
      await hasText("match-summary", "43 other matching Unassigned transactions");
      await tap("#apply-existing");
      await hasText("edit-effect", "43 other matching Unassigned transactions will get this classification");
    }
    await tap("#save-edit");
    await hasText("notice", pattern ? "44 other rows updated. Rule saved and enabled." : "43 other rows updated.");
    const after = await rows(account);
    assert.equal(after.filter(row => row.provenance === "automatic" && row.category === "Household").length, pattern ? 44 : 43);
    if (!pattern) assert.equal(after.find(row => row.sourceId === "past-0").kind, "unassigned");
    assert.equal((await request("import/preview", { account, currency: "GBP", csv: header + `2026-03-01,${details},-1,future\n` })).automatic,
      pattern ? 1 : 0, "the checkbox only affects imports if the separate future option was selected");
  }
  assert.deepEqual(browser.errors, []);
});

test("Accounts PDF on a phone discloses the model and shows every candidate before confirmation", { skip: !chrome || !hasPoppler, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-accounts" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage(complete("GBP", splitRows))]);
  const host = await openHost(fauxConfig(dir), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const { id } = await host.newBranch("Example PDF branch");
  const branch = (await host.conversation(String(id)))!;
  await host.appCommand(branch, { connect: true, args: ["accounts"] });
  await host.setModel({ provider: "faux", modelId: "faux-accounts" }, branch);
  const pdf = join(dir, "synthetic.pdf");
  await writeFile(pdf, splitPdf());
  const base = `http://127.0.0.1:${api.port}/apps/accounts/`;
  const ledger = async () => (await (await fetch(base + "api/ledger")).json()).rows.length;
  const browser = await openBrowser(t);
  await browser.viewport(375, 780);
  const evaluate = browser.evaluate;
  const tap = (selector: string) => evaluate<void>(click(selector));
  const wait = (expression: string) => until(() => evaluate<boolean>(expression));
  await browser.navigate(`${base}?branch=${id}#import`);
  await wait("document.getElementById('import').hidden === false");
  await evaluate(`{
    document.getElementById('import-account').value = 'Example checking';
    document.getElementById('import-currency').value = 'GBP';
    const actual = window.fetch.bind(window);
    let firstDisclosure = true;
    window.fetch = (url, options) => {
      if (firstDisclosure && url.startsWith('/apps/accounts/api/import/pdf?') && options.method === 'GET') {
        firstDisclosure = false;
        return Promise.resolve(new Response('{"error":"Synthetic disclosure failure"}', { status: 503 }));
      }
      return actual(url, options);
    };
  }`);
  await browser.chooseFiles(() => activate(browser, "#import-file"), [pdf]);
  await wait("document.getElementById('pdf-model-status').textContent.includes('Synthetic disclosure failure')");
  await tap("#preview-import");
  await wait("document.getElementById('pdf-consent-text').textContent.includes('Page images and text will be sent to faux/faux-accounts')");
  await wait("document.getElementById('import-status').textContent.includes('Accept the disclosed model')");
  assert.equal(faux.state.callCount, 0);
  await tap("#pdf-consent");
  await evaluate("document.getElementById('import-account').dispatchEvent(new Event('input'))");
  assert.equal(await evaluate("document.getElementById('pdf-consent').checked"), false, "a changed selection needs fresh consent");
  await tap("#pdf-consent");
  await tap("#preview-import");
  await wait("!document.getElementById('import-preview').hidden");
  assert.equal(faux.state.callCount, 1);
  assert.equal(await ledger(), 0);
  assert.equal(await evaluate("document.getElementById('pdf-consent').checked"), false, "the consent was consumed");
  assert.equal(await evaluate("document.querySelectorAll('#pdf-rows li').length"), splitRows.length);
  assert.match(await evaluate<string>("document.querySelector('#pdf-rows li:last-child').textContent"), /Example last page row/);
  assert.match(await evaluate<string>("document.querySelector('#pdf-rows li:nth-child(2)').textContent"), /Example Store, "main"\nBranch <b>fixture<\/b>/);
  assert.equal(await evaluate("document.querySelector('#pdf-rows b') === null"), true);
  assert.equal(await evaluate("document.documentElement.scrollWidth === document.documentElement.clientWidth"), true);
  assert.equal(await evaluate("document.getElementById('commit-import').disabled"), true);
  await tap("#accept-pdf");
  await tap("#commit-import");
  await wait(`document.getElementById('import-status').textContent.includes('Imported ${splitRows.length} transactions')`);
  assert.equal(await ledger(), splitRows.length);
  await browser.chooseFiles(() => activate(browser, "#import-file"), [pdf]);
  await wait("!document.getElementById('pdf-consent-label').hidden");
  await evaluate(`{
    const account = document.getElementById('import-account');
    account.value = 'example   CHECKING';
    account.dispatchEvent(new Event('input'));
    const currency = document.getElementById('import-currency');
    currency.value = 'EUR';
    currency.dispatchEvent(new Event('change'));
  }`);
  await tap("#pdf-consent");
  await tap("#preview-import");
  await wait("document.getElementById('import-status').textContent.includes('That account already uses GBP')");
  assert.equal(faux.state.callCount, 1, "a known currency mismatch is rejected before another model call");
  assert.deepEqual(browser.errors, []);
});

test("Accounts mixes PDFs and CSV in one confirmation, cancelling stale work and stopping on a model switch", { skip: !chrome || !hasPoppler, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-accounts" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(dir), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const { id } = await host.newBranch("Synthetic batch");
  const branch = (await host.conversation(String(id)))!;
  await host.appCommand(branch, { connect: true, args: ["accounts"] });
  await host.setModel({ provider: "faux", modelId: "faux-accounts" }, branch);
  const pdf1 = join(dir, "01-synthetic.pdf"), csv = join(dir, "02-<b>synthetic.csv"), pdf2 = join(dir, "03-synthetic.pdf");
  const bad = join(dir, "invalid.csv");
  const extraRows = [["2026-02-10", "Cash", "Example separate statement row", "0", "2.00"]];
  await writeFile(pdf1, splitPdf());
  await writeFile(csv, "date,details,amount,transaction_id\n2026-02-09,Example last page row,-5.00,csv-id");
  await writeFile(pdf2, syntheticPdf([textPage("Example separate statement row (GBP)", "2026-02-10   Cash   -2.00")]));
  await writeFile(bad, "date,details,amount\n2026-02-01,Synthetic invalid amount,-1.2345");
  const largeCsvs = Array.from({ length: 5 }, (_, i) => join(dir, `padded-${i}.csv`));
  await Promise.all(largeCsvs.map(file => writeFile(file,
    "date,details,amount,ignored\n2026-02-01,Synthetic padded row,1," + " ".repeat(450 * 1024))));
  const base = `http://127.0.0.1:${api.port}/apps/accounts/`;
  const ledger = async () => (await (await fetch(base + "api/ledger")).json()).rows.length;
  const browser = await openBrowser(t);
  await browser.viewport(375, 780);
  const evaluate = browser.evaluate;
  const tap = (selector: string) => evaluate<void>(click(selector));
  const wait = (expression: string) => until(() => evaluate<boolean>(expression));
  const choose = (files: string[]) => browser.chooseFiles(() => activate(browser, "#import-file"), files);
  const disclosure = (model: string) => wait(`document.querySelector('#pdf-consent-text').textContent.includes('faux/${model} for 2 selected PDFs')`);
  const observed: string[][] = [];
  // The two PDFs are extracted at the same time, so answer by what each request contains, not by arrival order.
  const responds: FauxResponseFactory = ({ messages }, _options, _ctx, model) => {
    const text = messages.filter(message => message.role === "user").map(message => contentText(message.content)).join("");
    observed.push([model.id, text]);
    return fauxAssistantMessage(complete("GBP", text.includes("Example separate statement row") ? extraRows : splitRows));
  };
  const holdFirstPdf = async () => {
    faux.setResponses([responds, responds]);
    await evaluate("window.holdReplyTo = 'pdf'");
    await tap("#pdf-consent");
    await tap("#preview-import");
    await wait("typeof window.releaseReply === 'function'");
  };
  await browser.navigate(`${base}?branch=${id}#import`);
  await wait("!document.getElementById('import').hidden");
  await evaluate(`{
    document.querySelector('#import-account').value = 'Example mixed';
    document.querySelector('#import-currency').value = 'GBP';
    const actual = window.fetch.bind(window);
    window.pdfPosts = [];
    window.batchCommits = 0;
    window.fetch = async (url, options) => {
      if (options?.method !== 'POST') return actual(url, options);
      const endpoint = url.includes('/api/import/pdf?') ? 'pdf' : url.split('/').at(-1);
      if (endpoint === 'pdf') window.pdfPosts.push([options.body.name, new Headers(options.headers).get('x-accounts-pdf-consent')]);
      if (endpoint === 'commit') window.batchCommits++;
      if (window.holdReplyTo !== endpoint) return actual(url, options);
      window.holdReplyTo = null;
      const reply = await actual(url, options);
      window.heldAborted = options.signal.aborted;
      options.signal.addEventListener('abort', () => { window.heldAborted = true; }, { once: true });
      await new Promise(resolve => { window.releaseReply = resolve; });
      window.releaseReply = null;
      return reply;
    };
  }`);
  const mixed = [pdf1, csv, pdf2];
  await choose([pdf1, ...largeCsvs]);
  await wait("document.querySelector('#pdf-consent-text').textContent.includes('1 selected PDF')");
  await tap("#pdf-consent");
  await tap("#preview-import");
  await wait("document.querySelector('#import-status').textContent.includes('exceeds 2 MiB of combined CSV text')");
  assert.equal(await evaluate("window.pdfPosts.length"), 0, "preflight CSV size before sending any PDF");
  await choose(mixed);
  await disclosure("faux-accounts");
  await tap("#preview-import");
  await wait("document.querySelector('#import-status').textContent.includes('Accept the disclosed model')");
  assert.equal(await evaluate("window.pdfPosts.length"), 0);
  await holdFirstPdf();
  assert.equal(await evaluate("window.pdfPosts.length"), 2, "the second PDF is uploaded while the first is still pending");
  await wait("document.querySelector('#import-status').textContent.includes('1 of 2 done')");
  await evaluate("document.querySelector('#import-form').dispatchEvent(new Event('submit', { cancelable: true }))");
  await choose([csv, bad]);
  assert.equal(await evaluate("window.heldAborted && !document.querySelector('#pdf-consent').checked"), true);
  await evaluate("window.releaseReply()");
  await tap("#preview-import");
  await wait("document.querySelector('#preview-rows section:nth-child(2)')?.textContent.includes('invalid.csv')");
  assert.match(await evaluate<string>("document.querySelector('#preview-rows section:nth-child(2)').textContent"), /at most 2 fractional digits/);
  assert.match(await evaluate<string>("document.querySelector('#preview-summary').textContent"), /1 invalid/);
  assert.match(await evaluate<string>("document.querySelector('#preview-errors').innerText"), /Batch preview validation failed\. No files were imported/);
  assert.equal(await evaluate("document.querySelector('#commit-import').hidden"), true);
  assert.equal(faux.state.callCount, 2, "neither the cancelled preview nor the CSV-only selection starts another PDF");
  assert.equal(await ledger(), 0);

  await choose([csv]);
  await evaluate("window.holdReplyTo = 'preview'");
  await tap("#preview-import");
  await wait("typeof window.releaseReply === 'function'");
  await choose(mixed);
  assert.equal(await evaluate("window.heldAborted"), true, "a changed selection aborts the batch preview POST too");
  await evaluate("window.releaseReply()");
  await disclosure("faux-accounts");
  assert.equal(await evaluate("document.querySelector('#import-preview').hidden"), true, "a late preview cannot resurrect the stale selection");
  await tap("#pdf-consent");
  await host.setModel({ provider: "faux", modelId: "faux-1" }, branch);
  await tap("#preview-import");
  await wait("/File [13]: 0[13]-synthetic\\.pdf — PDF model lookup — the selected PDF model changed/.test(document.querySelector('#import-status').textContent)");
  await disclosure("faux-1");
  assert.equal(await evaluate("document.querySelector('#import-preview').hidden && !document.querySelector('#pdf-consent').checked"), true);
  assert.equal(faux.state.callCount, 2, "no PDF was sent to the newly selected model without fresh consent");

  faux.setResponses([responds, responds]);
  await tap("#pdf-consent");
  await tap("#preview-import");
  await wait("!document.querySelector('#import-preview').hidden");
  assert.deepEqual(observed.map(([model]) => model), ["faux-accounts", "faux-accounts", "faux-1", "faux-1"]);
  const lastTwo = observed.slice(2).map(([, text]) => text).sort((a, b) => Number(a.includes("separate")) - Number(b.includes("separate")));
  assert.match(lastTwo[0], /Example last page row/);
  assert.match(lastTwo[1], /Example separate statement row/);
  const posts = await evaluate<string[][]>("window.pdfPosts");
  assert.deepEqual(posts.slice(-2).map(([file]) => file), ["01-synthetic.pdf", "03-synthetic.pdf"]);
  assert.equal(posts.at(-1)![1], posts.at(-2)![1], "both PDFs used the same disclosed consent pin");
  assert.equal(await evaluate("document.querySelectorAll('#pdf-rows li').length"), splitRows.length + extraRows.length);
  assert.equal(await evaluate("document.querySelectorAll('#preview-rows section').length"), 3);
  assert.equal(await evaluate("document.querySelector('#preview-rows h4 b') === null && document.querySelector('#preview-rows section:nth-child(2) h4').textContent.includes('<b>synthetic.csv')"), true);
  assert.match(await evaluate<string>("document.querySelector('#preview-rows section:nth-child(2)').textContent"), /Possible overlaps · showing 1 of 1/);
  assert.equal(await ledger(), 0);
  await tap("#accept-overlap");
  assert.equal(await evaluate("document.querySelector('#commit-import').disabled"), true);
  await tap("#accept-pdf");
  assert.equal(await evaluate("document.querySelector('#commit-import').textContent"), "Confirm all");
  await evaluate("{ const button = document.querySelector('#commit-import'); button.click(); button.dispatchEvent(new MouseEvent('click')); }");
  const added = splitRows.length + extraRows.length + 1;
  await wait(`document.querySelector('#import-status').textContent.includes('Imported ${added} transactions')`);
  assert.equal(await evaluate("window.batchCommits"), 1);
  assert.equal(await ledger(), added);
  assert.deepEqual(browser.errors, []);
});

test("Accounts shows measured PDF errors separately from browser timeouts and batch preview failures", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const host = await openHost(fauxConfig(dir));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const pdf = join(dir, "synthetic.pdf");
  await writeFile(pdf, splitPdf());
  const base = `http://127.0.0.1:${api.port}/apps/accounts/`;
  const browser = await openBrowser(t);
  const { evaluate } = browser;
  const wait = (expression: string) => until(() => evaluate<boolean>(expression));
  await browser.navigate(base + "#import");
  await wait("!document.getElementById('import').hidden");
  await evaluate(`{
    document.getElementById('import-account').value = 'Example';
    document.getElementById('import-currency').value = 'GBP';
    const fetchActual = window.fetch.bind(window), timeoutActual = AbortSignal.timeout.bind(AbortSignal);
    window.pdfTimeouts = [];
    AbortSignal.timeout = ms => {
      if (ms > 20_000) {
        window.pdfTimeouts.push(ms);
        if (window.outcome === 'browser') return AbortSignal.abort(new DOMException('Private diagnostic marker', 'TimeoutError'));
      }
      return timeoutActual(ms);
    };
    window.fetch = async (url, options) => {
      if (options?.method === 'POST' && url.includes('/api/import/pdf?')) {
        options.signal.throwIfAborted();
        if (window.outcome === 'network') throw new TypeError('Private diagnostic marker');
        if (window.outcome === 'proxy') return new Response('<p>Private diagnostic marker</p>', { status: 504 });
        if (window.outcome === 'server') return Response.json({ error: 'Waiting for PDF model response — the 5-minute per-PDF deadline expired.' }, { status: 504 });
        return Response.json({ csv: 'date,details,amount\\n2026-02-01,Fixture,1', rows: [] });
      }
      if (options?.method === 'POST' && url.endsWith('/api/import/batch/preview')) {
        return Response.json({ error: 'Example batch limit.' }, { status: 413 });
      }
      return fetchActual(url, options);
    };
  }`);
  await browser.chooseFiles(() => activate(browser, "#import-file"), [pdf]);
  const status = "document.getElementById('import-status').textContent";
  for (const [outcome, message] of [
    ["server", "File 1: synthetic.pdf — Waiting for PDF model response"],
    ["browser", "File 1: synthetic.pdf — The browser timed out without an HTTP response"],
    ["network", "File 1: synthetic.pdf — The browser received no HTTP response"],
    ["proxy", "File 1: synthetic.pdf — The browser could not read an Accounts response (HTTP 504)"],
    ["batch", "Batch preview — Example batch limit."],
  ]) {
    await wait("!document.getElementById('pdf-consent-label').hidden && !document.getElementById('preview-import').disabled");
    await evaluate(`window.outcome = ${JSON.stringify(outcome)}; document.getElementById('pdf-consent').click(); document.getElementById('preview-import').click();`);
    await wait(`${status}.startsWith(${JSON.stringify(message)})`);
    const text = await evaluate<string>(status);
    assert.match(text, /No files were imported\.$/);
    assert.doesNotMatch(text, /Private diagnostic marker/);
    assert.equal(await evaluate("document.getElementById('import-preview').hidden"), true);
  }
  assert.deepEqual(await evaluate("window.pdfTimeouts"), Array(5).fill(305_000));
  assert.deepEqual((await (await fetch(base + "api/ledger")).json()).rows, []);
  assert.deepEqual(browser.errors, []);
});

test("Gym phone logging and a Faux coaching turn share the same actual workouts", { skip: !chrome, timeout: 60_000 }, async t => {
  const dir = await fixture(t);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openHost(fauxConfig(dir), { models });
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const root = (await host.conversation("root"))!;
  const side = await host.fork(root, { title: "Training" });
  const base = `http://127.0.0.1:${api.port}`;
  const gym = `/apps/gym/?branch=${side.id}`;
  const browser = await openBrowser(t, ["--window-size=390,800"]);
  await browser.viewport(390, 780);
  await browser.emulateTouch();
  const wait = (expression: string) => until(() => browser.evaluate<boolean>(expression));
  const tap = (selector: string) => browser.evaluate(click(selector));
  const backToCoach = async () => {
    await tap("#chat-link");
    // Clicking Back navigates to a different document; wait for its markup before reading the chat view.
    await wait("document.getElementById('title') !== null");
    await waitFor(browser, "back in Training", value => value.title === "Training");
  };
  const set = (values: Record<string, string>) => browser.evaluate(`for (const [id, value] of Object.entries(${JSON.stringify(values)})) {
    const field = document.getElementById(id);
    field.value = value;
    field.dispatchEvent(new Event(id === 'exercise' ? 'change' : 'input', { bubbles: true }));
  }`);
  const values = (...ids: string[]) => browser.evaluate<string[]>(`${JSON.stringify(ids)}.map(id => document.getElementById(id).value)`);
  const names = () => browser.evaluate<string[]>("[...document.querySelectorAll('#exercise option:enabled')].map(option => option.textContent)");
  const newExercise = async (name: string) => {
    await tap("#add-exercise");
    await set({ "new-exercise-name": name });
    await tap("#confirm-exercise");
    await wait("!document.querySelector('#new-exercise').open");
  };
  const status = (text: string) => wait(`document.querySelector('#status').textContent.includes(${JSON.stringify(text)})`);
  const matching = (selector: string, property = "textContent") => browser.evaluate<string[]>(
    `[...document.querySelectorAll(${JSON.stringify(selector)})].map(el => el[${JSON.stringify(property)}])`);
  const groupedRows = (selector: string) => browser.evaluate<[string | null, string][]>(
    `[...document.querySelectorAll(${JSON.stringify(selector + " > li")})].map(row => [
      row.querySelector('${selector === "#draft-sets" ? "h3" : "h4"}.gym-exercise-heading')?.textContent ?? null,
      row.querySelector('.gym-measurement').textContent
    ])`);
  const draftRows = () => groupedRows("#draft-sets");
  const checkSetList = async (selector: string, expectedGaps: number[]) => {
    const { markerless, gaps, trailing } = await browser.evaluate<{ markerless: boolean; gaps: number[]; trailing: number }>(`(() => {
      const list = document.querySelector(${JSON.stringify(selector)});
      const rows = [...list.children];
      const bounds = list.getBoundingClientRect();
      const boxes = rows.map(row => row.getBoundingClientRect());
      return {
        markerless: list.getAttribute('role') === 'list' && rows.every(row => {
          const style = getComputedStyle(row);
          return row.tagName === 'LI' && style.display === 'list-item' && style.listStyleType === 'none';
        }),
        gaps: rows.map((row, i) => (boxes[i].top - (i ? boxes[i - 1].bottom : bounds.top)) / parseFloat(getComputedStyle(row).lineHeight)),
        trailing: bounds.bottom - boxes.at(-1).bottom,
      };
    })()`);
    assert.ok(markerless, `${selector} retains list semantics without markers`);
    assert.equal(gaps[0], 0, `${selector} starts flush`);
    assert.equal(trailing, 0, `${selector} ends flush`);
    assert.equal(gaps.length, expectedGaps.length + 1);
    for (const [i, gap] of expectedGaps.entries()) {
      assert.ok(Math.abs(gaps[i + 1] - gap) < 0.02, `${selector} gap after row ${i + 1}: expected ${gap} lines, got ${gaps[i + 1]}`);
    }
  };
  const checkInlineActions = async (row: string, textSelector: string) => {
    assert.equal(await browser.evaluate(`(() => {
      const row = document.querySelector(${JSON.stringify(row)});
      const text = row.querySelector(${JSON.stringify(textSelector)}).getBoundingClientRect();
      const buttons = [...row.querySelectorAll('button')].map(button => button.getBoundingClientRect());
      return buttons.every((box, i) => box.left >= (i ? buttons[i - 1].right : text.right)
        && box.top === buttons[0].top && text.top < box.bottom && text.bottom > box.top
        && box.width >= 44 && box.height >= 44);
    })()`), true, `${row} keeps all controls beside its text with room to tap`);
  };
  const assertNoHorizontalScroll = async (message: string) => {
    // Unlike innerWidth, clientWidth excludes any space used by a vertical scrollbar.
    const [contentWidth, viewportWidth] = await browser.evaluate<[number, number]>(
      "[document.documentElement.scrollWidth, document.documentElement.clientWidth]");
    assert.equal(contentWidth, viewportWidth, message);
  };
  const overview = async () => (await fetch(`${base}/apps/gym/api/overview`)).json() as Promise<{
    workouts: { id: string; date: string; sets: { exercise: string; duration: number; durationUnit: string; load: number | null; loadUnit: string | null }[] }[];
    suggestion: { note: string } | null;
  }>;

  const heading = async (text: string) => assert.deepEqual(await matching("#workout-heading"), [text]);
  assert.match(await (await fetch(base + gym)).text(), /<h2 id="workout-heading">Workouts<\/h2>/);
  await browser.navigate(`${base}/#${side.id}`);
  await waitFor(browser, "Training", value => value.title === "Training");
  await compose(browser, "/connect gym");
  await wait(`document.querySelector('#card-header a')?.getAttribute('href') === '${gym}'`);
  assert.match((await waitFor(browser, "connect notice", value => value.messages.some(text => text.includes("Connected this branch")))).messages.join(), /Connected this branch to Gym/);
  await tap("#card-header a");
  await wait("document.querySelector('#workout-editor')?.disabled === false");
  await assertBranding(browser, "Gym", "Gym · aipatty");
  await heading("Workouts");
  assert.equal(await browser.evaluate("document.querySelector('#chat-link').getAttribute('href')"), `/#${side.id}`);
  assert.equal(await browser.evaluate(`document.querySelector('#workout-date').value === new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)`), true);
  await assertNoHorizontalScroll("phone does not scroll horizontally");
  assert.deepEqual(await names(), []);
  assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('#duration-unit option')].map(option => option.value)"), ["reps", "m", "sec", "min"]);
  await tap("#add-exercise");
  await set({ "new-exercise-name": "   " });
  await tap("#confirm-exercise");
  assert.equal(await browser.evaluate("document.querySelector('#new-exercise').open"), true, "blank names are rejected");
  await set({ "new-exercise-name": "Cancelled" });
  await tap("#cancel-exercise");
  assert.deepEqual(await names(), []);
  assert.equal(await browser.evaluate("localStorage.getItem('gym-draft')"), null);

  await newExercise("  Squat  ");
  assert.deepEqual(await names(), ["Squat"], "a confirmed name is selectable before any set is logged");
  await set({ duration: "5.5", load: "60" });
  assert.deepEqual(await values("duration-unit", "load-unit"), ["reps", "kg"]);
  await tap("#add-set");
  assert.equal(await browser.evaluate("document.querySelectorAll('#draft-sets li').length"), 0);
  await set({ duration: "5" });
  await tap("#add-set");
  await set({ duration: "4", load: "62.5" });
  await tap("#add-set");
  const plank = "Plank" + "x".repeat(75); // A long unbroken heading must wrap on a narrow phone.
  const plankLine = " · 15.5 sec · 60 kg";
  const secondSquat = " · 4 reps · 62.5 kg";
  await newExercise(plank);
  await set({ "duration-unit": "sec", duration: "15.5", load: "60" });
  assert.equal((await overview()).workouts.length, 0, "draft changes don't write the log");
  await browser.navigate(`${base}/#${side.id}`);
  await browser.navigate(base + gym);
  await wait("document.querySelector('#workout-editor')?.disabled === false");
  await heading("Workouts");
  assert.equal(await browser.evaluate("document.querySelectorAll('#draft-sets li').length"), 2);
  assert.deepEqual(await values("exercise", "duration", "duration-unit", "load", "load-unit"), ["name:" + plank, "15.5", "sec", "60", "kg"]);
  await tap("#add-set");
  assert.deepEqual(await draftRows(), [[plank, plankLine], ["Squat", secondSquat], [null, " · 5 reps · 60 kg"]]);
  await assertIconButtons(browser, "#draft-sets button",
    [plank + plankLine, "Squat" + secondSquat, "Squat · 5 reps · 60 kg"]
      .flatMap((line, i) => ["Edit", "Remove"].map(action => `${action} set ${3 - i}: ${line}`)));
  await activate(browser, '#draft-sets li:last-child [data-action="edit-set"]');
  assert.deepEqual(await values("exercise", "duration", "load"), ["name:Squat", "5", "60"]);
  await set({ duration: "6" });
  await tap("#add-set");
  const firstSquat = " · 6 reps · 60 kg";
  assert.deepEqual(await draftRows(), [[plank, plankLine], ["Squat", secondSquat], [null, firstSquat]], "editing does not move a set");
  assert.deepEqual(await browser.evaluate("JSON.parse(localStorage.getItem('gym-draft')).sets.map(set => set.duration)"), [6, 4, 15.5]);
  await browser.viewport(320, 780);
  await checkSetList("#draft-sets", [0.5, 0]);
  await checkInlineActions("#draft-sets > li:first-child", ".gym-measurement");
  assert.equal(await browser.evaluate(`(() => {
    const row = document.querySelector('#draft-sets > li:first-child');
    const heading = row.querySelector('.gym-exercise-heading');
    const range = document.createRange();
    range.selectNodeContents(heading);
    return range.getClientRects().length > 1
      && heading.getBoundingClientRect().bottom <= row.querySelector('.gym-measurement').getBoundingClientRect().top;
  })()`), true, "a long exercise heading wraps above the measurement line");
  await assertNoHorizontalScroll("long sets fit on narrow phones");

  await tap("#save-workout");
  await status("Workout saved");
  const [first] = (await overview()).workouts;
  assert.deepEqual(first.sets.map(set => [set.exercise, set.duration, set.durationUnit, set.load, set.loadUnit]),
    [["Squat", 6, "reps", 60, "kg"], ["Squat", 4, "reps", 62.5, "kg"], [plank, 15.5, "sec", 60, "kg"]]);
  assert.equal(await browser.evaluate("localStorage.getItem('gym-draft')"), null);
  const firstCard = `[data-workout-id='${first.id}']`;
  await wait(`!!document.querySelector(${JSON.stringify(firstCard)})`);
  await checkSetList(`${firstCard} ol`, [0, 0.5]);
  assert.deepEqual(await groupedRows(`${firstCard} ol`), [["Squat", firstSquat], [null, secondSquat], [plank, plankLine]]);
  assert.deepEqual(await matching(`${firstCard} h3`), [first.date]);
  const workoutActions = ["Edit", "Copy", "Delete"].map(action => `${action} workout on ${first.date}`);
  await assertIconButtons(browser, `${firstCard} button`, workoutActions);
  assert.deepEqual(await matching(`${firstCard} > :has(> h3) button`, "ariaLabel"), workoutActions);
  await checkInlineActions(firstCard, "h3");
  await assertNoHorizontalScroll("recent sets also fit on narrow phones");
  await browser.viewport(390, 780);

  assert.deepEqual(await names(), [plank, "Squat"]);
  await newExercise("sQuAt");
  await wait("document.querySelectorAll('#last-session li').length === 2");
  await checkSetList("#last-session ol", [0]);
  assert.deepEqual(await groupedRows("#last-session ol"), [["Squat", firstSquat], [null, secondSquat]]);
  assert.deepEqual(await values("exercise", "duration", "duration-unit", "load", "load-unit"), ["name:Squat", "6", "reps", "60", "kg"]);
  assert.deepEqual(await names(), [plank, "Squat"]);
  await set({ exercise: "name:" + plank });
  await wait("document.querySelectorAll('#last-session li').length === 1");
  assert.deepEqual(await values("duration", "duration-unit", "load", "load-unit"), ["15.5", "sec", "60", "kg"]);
  await tap("#add-exercise");
  await set({ "new-exercise-name": "Never added" });
  await tap("#cancel-exercise");
  assert.deepEqual(await values("exercise", "duration", "load"), ["name:" + plank, "15.5", "60"]);
  await browser.evaluate("window.confirm = () => true");
  await tap("#reset-workout");
  assert.equal(await browser.evaluate("localStorage.getItem('gym-draft')"), null);

  // An old browser draft can still be edited, including a timed set's additional reps and original name casing.
  const fromHistory = "window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))";
  const legacySet = { exercise: "SQUAT", reps: 3, amount: 1.25, unit: "min" };
  const legacyDraft = { id: "old-draft", date: "2025-01-01", sets: [legacySet],
    fields: { ...legacySet, reps: "3", amount: "1.5", position: 0, setDirty: true, valuesDirty: true } };
  await browser.evaluate(`localStorage.setItem('gym-draft', JSON.stringify(${JSON.stringify(legacyDraft)})); ${fromHistory}`);
  assert.deepEqual(await values("exercise", "duration", "duration-unit", "load", "extra-reps"), ["name:SQUAT", "1.5", "min", "", "3"]);
  assert.deepEqual(await names(), [plank, "SQUAT"]);
  await set({ "extra-reps": "" });
  await browser.evaluate(fromHistory);
  assert.equal(await browser.evaluate("document.querySelector('#historical-reps').hidden"), false, "an empty extra rep field stays editable");
  await set({ "extra-reps": "4" });
  await tap("#add-set");
  assert.deepEqual(await draftRows(), [["SQUAT", " · 1.5 min · 4 reps"]]);

  // A previous visit restored by history must not offer a stale copy if a newer visit saved or discarded it.
  await browser.evaluate(`localStorage.removeItem('gym-draft'); ${fromHistory}`);
  await wait("!document.querySelector('#workout-editor').disabled");
  assert.equal(await browser.evaluate("document.querySelector('#exercise').value"), "");
  const malformed = JSON.stringify({ ...legacyDraft, fields: { exercise: 123 } });
  for (const raw of ["{corrupt", malformed]) {
    await browser.evaluate(`localStorage.setItem('gym-draft', ${JSON.stringify(raw)}); ${fromHistory}`);
    await wait("!document.querySelector('#workout-editor').disabled && !document.querySelector('#draft-warning').hidden");
    assert.equal(await browser.evaluate("localStorage.getItem('gym-draft')"), raw);
    await tap("#reset-workout");
    assert.equal(await browser.evaluate("localStorage.getItem('gym-draft')"), null);
  }

  // Foreground refresh is bounded and doesn't lock local logging. A failed autosave isn't masked by Set added.
  const foreground = "document.dispatchEvent(new Event('visibilitychange'))";
  await browser.evaluate(`
    window.realGymFetch = fetch;
    window.fetch = (url, init) => url === '/apps/gym/api/overview' ? new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      window.releaseOverview = () => resolve(window.realGymFetch(url, init));
    }) : window.realGymFetch(url, init);
    window.saveDraftItem = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new DOMException('storage quota', 'QuotaExceededError'); };
    ${foreground}
  `);
  await wait("typeof window.releaseOverview === 'function'");
  await newExercise("Deadlift");
  await set({ duration: "3", load: "90", "load-unit": "lb" });
  await tap("#add-set");
  await status("Set added");
  await newExercise("Calf raise");
  assert.deepEqual(await values("duration", "duration-unit", "load", "load-unit"), ["", "reps", "", "lb"], "changing exercises keeps the weight unit");
  assert.match(await browser.evaluate<string>("document.querySelector('#draft-warning').innerText"), /could not autosave/);
  await browser.evaluate("Storage.prototype.setItem = window.saveDraftItem; window.fetch = window.realGymFetch; window.releaseOverview()");
  await tap("#reset-workout");

  // Opening the phone the next day updates the default, not a date the operator picked.
  await browser.evaluate(`window.RealDate = Date; window.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : ['2027-01-02T12:00:00'])); }
  }; ${foreground}`);
  await wait("!document.querySelector('#workout-editor').disabled");
  assert.equal(await browser.evaluate("document.querySelector('#workout-date').value"), "2027-01-02");
  await set({ "workout-date": "2026-12-31" });
  await browser.evaluate(`window.Date = RealDate; ${foreground}`);
  await wait("!document.querySelector('#workout-editor').disabled");
  assert.equal(await browser.evaluate("document.querySelector('#workout-date').value"), "2026-12-31");
  await tap("#reset-workout");
  await backToCoach();

  const sql = "SELECT exercise, duration, duration_unit, load, load_unit FROM sets WHERE exercise = 'squat' ORDER BY position";
  const suggested = [{ exercise: "Squat", duration: 5, durationUnit: "reps", load: 65, loadUnit: "kg" },
    { exercise: "sQuAt", duration: 4, durationUnit: "reps", load: 60, loadUnit: "kg" },
    { exercise: "Farmer carry", duration: 20, durationUnit: "m", load: 60, loadUnit: "kg" },
    { exercise: "Squat", duration: 3, durationUnit: "reps", load: 55, loadUnit: "kg" }];
  faux.setResponses([request => {
    assert.deepEqual(getCurrentTools(request.messages).map(tool => tool.name).filter(name => name.startsWith("gym_")), ["gym_query", "gym_suggest_workout"]);
    return fauxAssistantMessage(fauxToolCall("gym_query", { sql }, { id: "gym-read" }), { stopReason: "toolUse" });
  }, fauxAssistantMessage([
    fauxToolCall("gym_suggest_workout", { note: "Start light, then carry.", sets: suggested }, { id: "gym-suggestion" }),
    fauxToolCall("gym_suggest_workout", { note: "invalid", sets: [{ ...suggested[2], loadUnit: null }] }, { id: "gym-error" }),
  ], { stopReason: "toolUse" }), fauxAssistantMessage("**Next workout** is on your phone.")]);
  await compose(browser, "Show my squats and suggest the next workout.");
  await wait("document.querySelector('#entries .prose strong')?.textContent === 'Next workout'");
  await wait("document.querySelectorAll('.toolResult table').length === 2");
  assert.equal(await browser.evaluate("document.querySelectorAll('.toolCall[hidden]').length"), 0);
  assert.equal(await browser.evaluate("document.querySelectorAll('.toolResult a[href^=\"/apps/gym/\"]').length"), 2);
  assert.ok(await browser.evaluate<boolean>(`[...document.querySelectorAll('.toolCall .card-body')].some(el => el.textContent.includes(${JSON.stringify(JSON.stringify(sql))}))`));
  assert.ok(await browser.evaluate<boolean>(`[...document.querySelectorAll('.toolResult .card-body[data-format=text]')].some(el => el.textContent.includes('provide both load and its kg or lb unit'))`));
  assert.match(await browser.evaluate<string>("document.querySelector('.toolResult.tool-error .role').textContent"), /^Tool error · /);
  const queryRows = await browser.evaluate<string[]>("[...document.querySelectorAll('.toolResult table:first-of-type td')].map(el => el.textContent)");
  assert.ok(queryRows.includes("62.5"));
  assert.equal((await overview()).workouts.length, 1, "even the successful suggestion did not log a workout");

  await tap("#card-header a");
  await wait("document.querySelector('#start-suggestion')?.hidden === false && !document.querySelector('#workout-editor').disabled");
  assert.equal(await browser.evaluate("document.querySelector('#suggestion-note').textContent"), "Start light, then carry.");
  assert.ok((await names()).includes("Farmer carry"));
  const suggestedLines = ["Squat · 5 reps · 65 kg", "sQuAt · 4 reps · 60 kg", "Farmer carry · 20 m · 60 kg", "Squat · 3 reps · 55 kg"];
  assert.deepEqual(await matching("#suggestion-sets > li"), suggestedLines);
  await checkSetList("#suggestion-sets", [0, 0.5, 0.5]);
  await tap("#start-suggestion");
  assert.deepEqual(await draftRows(), [
    ["Squat", " · 3 reps · 55 kg"], ["Farmer carry", " · 20 m · 60 kg"], ["sQuAt", " · 4 reps · 60 kg"], [null, " · 5 reps · 65 kg"],
  ]);
  await checkSetList("#draft-sets", [0.5, 0.5, 0]);
  assert.equal((await overview()).workouts.length, 1);
  await tap('#draft-sets li:last-child [data-action="edit-set"]');
  await set({ load: "145", "load-unit": "lb" });
  await tap("#add-set");
  await tap('#draft-sets li:nth-child(2) [data-action="edit-set"]');
  assert.deepEqual(await values("exercise", "duration", "duration-unit", "load", "load-unit"), ["name:Farmer carry", "20", "m", "60", "kg"]);
  await set({ duration: "20.25" });
  await tap("#add-set");
  await tap("#add-set"); // Repeat without re-entering either measurement.
  await set({ "workout-date": "2000-01-01" }); // A later save with an earlier date is still shown second.
  await tap("#save-workout");
  await status("Workout saved");
  const next = (await overview()).workouts.find(workout => workout.id !== first.id)!;
  assert.deepEqual(next.sets.map(set => [set.duration, set.durationUnit, set.load, set.loadUnit]),
    [[5, "reps", 145, "lb"], [4, "reps", 60, "kg"], [20.25, "m", 60, "kg"], [3, "reps", 55, "kg"], [20.25, "m", 60, "kg"]]);

  await wait("document.querySelectorAll('#recent-workouts article').length === 2");
  assert.deepEqual(await browser.evaluate("[...document.querySelectorAll('#recent-workouts article')].map(card => card.dataset.workoutId)"),
    [first.id, next.id]);
  assert.deepEqual(await groupedRows(`[data-workout-id='${next.id}'] ol`), [
    ["Squat", " · 5 reps · 145 lb"], [null, " · 4 reps · 60 kg"], ["Farmer carry", " · 20.25 m · 60 kg"],
    ["Squat", " · 3 reps · 55 kg"], ["Farmer carry", " · 20.25 m · 60 kg"],
  ]);
  await tap(`${firstCard} [data-action='edit-workout']`);
  const editingReady = "document.querySelector('#workout-heading').textContent === 'Edit workout' && !document.querySelector('#workout-editor').disabled";
  await wait(editingReady);
  await browser.navigate("about:blank");
  await browser.navigate(base + gym);
  await wait("!document.querySelector('#workout-editor').disabled");
  await heading("Edit workout");
  await browser.evaluate("window.confirm = () => true");
  await tap("#reset-workout");
  await heading("Workouts");
  await wait(`!!document.querySelector(${JSON.stringify(firstCard)})`);
  await tap(`${firstCard} [data-action='edit-workout']`);
  await wait(editingReady);
  await touchButton(browser, '#draft-sets li:last-child [data-action="remove-set"]');
  await wait("document.querySelectorAll('#draft-sets > li').length === 2");
  await checkSetList("#draft-sets", [0.5]);
  assert.deepEqual(await draftRows(), [[plank, plankLine], ["Squat", secondSquat]]);
  await tap("#save-workout");
  await status("Workout saved");
  await heading("Workouts");
  assert.deepEqual((await overview()).workouts.find(workout => workout.id === first.id)?.sets.map(set => set.duration), [4, 15.5]);
  await browser.evaluate("window.confirm = () => true");
  await tap(`${firstCard} [data-action='delete-workout']`);
  await status("Workout deleted");
  assert.deepEqual((await overview()).workouts.map(workout => workout.id), [next.id]);
  assert.equal((await fetch(`${base}/apps/gym/api/workouts/${first.id}`)).status, 404);

  await backToCoach();
  await wait("!document.querySelector('#card-header').hidden");
  const check = "SELECT duration, duration_unit, load, load_unit FROM sets ORDER BY position";
  faux.setResponses([fauxAssistantMessage(fauxToolCall("gym_query", { sql: check }), { stopReason: "toolUse" }), fauxAssistantMessage("Actual workout checked.")]);
  await compose(browser, "Read the saved workout.");
  await wait("[...document.querySelectorAll('.toolResult td')].some(el => el.textContent === '145')");
  await tap("#menu");
  await tap(`[data-branch='${root.id}'] button`);
  await waitFor(browser, "Main", value => value.title === "Main");
  assert.deepEqual(await browser.evaluate("[document.querySelector('#card-header').hidden, document.querySelectorAll('.toolResult table').length, document.body.className]"), [true, 0, ""]);
  assert.deepEqual(browser.errors, []);
});

test("Gym Analytics keeps branch navigation, full daily workouts and independent exercise history on a phone", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const side = await host.fork((await host.conversation("root"))!, { title: "Analytics fixture" });
  const base = `http://127.0.0.1:${api.port}`;
  const log = `/apps/gym/?branch=${side.id}`;
  const analytics = `/apps/gym/analytics/?branch=${side.id}`;
  const browser = await openBrowser(t);
  await browser.viewport(320, 650);
  await browser.timezone("America/Los_Angeles");
  await browser.onNewDocument(`
    if (location.pathname === '/apps/gym/analytics/') {
      const RealDate = Date;
      window.fixtureTime = RealDate.parse('2025-01-01T02:00:00Z');
      window.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [window.fixtureTime])); }
        static now() { return window.fixtureTime; }
      };
      const realFetch = window.fetch;
      window.fetch = async (url, init) => {
        const { pathname, searchParams } = new URL(url, location.origin);
        const key = pathname.split('/').at(-1) + ':' + (searchParams.get('date') ?? searchParams.get('exercise'));
        if (key === window.failRead) return new Response(JSON.stringify({ error: 'Fixture error' }), { status: 503 });
        if (key !== window.pauseRead) return realFetch(url, init);
        window.pauseRead = null;
        const response = await realFetch(url, init);
        const body = await response.text();
        await new Promise(resolve => { window.resumeRead = resolve; });
        return new Response(body, { status: response.status });
      };
    }
  `);
  const evaluate = browser.evaluate;
  const wait = (expression: string) => until(() => evaluate<boolean>(expression));
  const tap = (selector: string) => evaluate(click(selector));
  const select = (id: string, value: string) => evaluate(`{
    const field = document.getElementById(${JSON.stringify(id)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }`);
  const nav = () => evaluate("[...document.querySelectorAll('.gym-nav a')].map(a => [a.getAttribute('href'), a.getAttribute('aria-current')])");
  const rows = () => evaluate<string[][]>("[...document.querySelectorAll('#history-chart tbody tr')].map(row => [...row.cells].map(cell => cell.textContent))");
  const text = (id: string) => evaluate<string>(`document.getElementById(${JSON.stringify(id)}).textContent`);
  const marks = () => evaluate<string[]>("[...document.querySelectorAll('#calendar-days .logged')].map(button => button.dataset.date)");
  const day = (date: string) => `#calendar-days [data-date="${date}"]`;
  const waitRows = (date: string, value: string) => until(rows, values => values.some(row => row[0] === date && row[1] === value));
  const resume = () => evaluate(`(async () => {
    window.resumeRead(); window.resumeRead = null;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  })()`);

  await browser.navigate(`${base}/#${side.id}`);
  await waitFor(browser, "the unconnected branch", value => value.title === "Analytics fixture");
  assert.equal(await evaluate("document.querySelectorAll('#card-header a[href^=\"/apps/gym/\"]').length"), 0);
  await compose(browser, "/connect gym");
  await wait(`!!document.querySelector('#card-header a[href="${analytics}"]')`);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#card-header a')].map(a => [a.textContent, a.getAttribute('href')])"), [
    ["Log workout", log], ["Analytics", analytics],
  ]);
  await tap(`#card-header a[href="${analytics}"]`);
  await wait("document.querySelector('#history-status')?.textContent.startsWith('No exercises')");
  await assertBranding(browser, "Gym", "Gym Analytics · aipatty");
  assert.deepEqual(await nav(), [[log, null], [analytics, "page"], [`/#${side.id}`, null]]);
  assert.equal(await text("calendar-month"), "December 2024", "local date is still December in California");
  assert.equal(await evaluate("document.querySelector('#calendar-days [aria-pressed=true]').dataset.date"), "2024-12-31");
  assert.match(await text("day-status"), /No workouts logged on this date/);

  const weighted = (load: number, duration: number, fields = {}) => ({ exercise: "Back squat", load, duration, loadUnit: "kg", ...fields });
  const save = async (id: string, date: string, sets: object[]) => {
    const response = await fetch(`${base}/apps/gym/api/workouts/${id}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ date, sets }),
    });
    assert.equal(response.status, 200, await response.text());
  };
  await save("old", "2024-08-05", [weighted(35, 5)]);
  await save("boundary", "2024-12-02", [weighted(90, 10)]);
  await save("timed", "2024-12-10", [weighted(150, 30, { durationUnit: "sec", extraReps: 20 })]);
  await save("first", "2024-12-31", [weighted(60, 3), weighted(62.5, 4, { exercise: "BACK SQUAT" }),
    weighted(0, 8, { exercise: "Push-up", loadUnit: "lb" }), weighted(100, 20.5, { durationUnit: "m", extraReps: 6 })]);
  await save("second", "2024-12-31", [weighted(108, 1, { loadUnit: "lb" }), weighted(45, 2),
    weighted(50, 2.5, { exercise: "Hold  & carry", loadUnit: "lb", durationUnit: "min" })]);
  await save("future", "2025-01-01", [weighted(125, 2)]);

  await tap('.gym-nav a:first-child');
  await wait("document.querySelector('#workout-editor')?.disabled === false");
  assert.deepEqual(await nav(), [[log, "page"], [analytics, null], [`/#${side.id}`, null]]);
  await tap('.gym-nav a:nth-child(2)');
  await wait("document.querySelectorAll('#day-workouts article').length === 2");
  await until(marks, days => days.length === 3);
  assert.deepEqual(await marks(), ["2024-12-02", "2024-12-10", "2024-12-31"]);
  assert.match(await evaluate<string>(`document.querySelector('${day("2024-12-31")}').getAttribute('aria-label')`), /December 31, 2024, workout logged/);
  assert.deepEqual(await evaluate(`
    [...document.querySelectorAll('#day-workouts article')].map(card => [card.querySelector('h4').textContent,
      ...[...card.querySelectorAll('li')].map(row => [row.querySelector('h5')?.textContent ?? null, row.querySelector('.gym-measurement').textContent])])
  `), [
    ["Workout 1", ["Back squat", " · 1 reps · 108 lb"], [null, " · 2 reps · 45 kg"], ["Hold  & carry", " · 2.5 min · 50 lb"]],
    ["Workout 2", ["Back squat", " · 3 reps · 60 kg"], [null, " · 4 reps · 62.5 kg"], ["Push-up", " · 8 reps · 0 lb (bodyweight)"],
      ["Back squat", " · 20.5 m · 6 reps · 100 kg"]],
  ]);
  await evaluate(`document.querySelector('${day("2024-12-31")}').focus()`);
  await browser.key("ArrowLeft");
  await wait("document.querySelector('#day-status').textContent === 'No workouts logged on this date.'");
  assert.deepEqual(await evaluate("[document.activeElement.dataset.date, document.activeElement.matches(':focus-visible'), document.querySelectorAll('#day-workouts article').length]"), ["2024-12-30", true, 0]);
  await tap("#next-month");
  await until(marks, days => days.length === 1);
  assert.deepEqual(await marks(), ["2025-01-01"]);
  assert.equal(await text("calendar-month"), "January 2025");
  assert.equal(await evaluate("document.querySelector('#calendar-days [aria-pressed=true]').dataset.date"), "2025-01-01");
  await tap("#previous-month");
  await wait("document.querySelectorAll('#day-workouts article').length === 2");

  const weight = await waitRows("2024-12-31", "100");
  assert.deepEqual(weight, [["2024-08-05", "35"], ["2024-12-02", "90"], ["2024-12-10", "150"], ["2024-12-31", "100"], ["2025-01-01", "125"]]);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#history-exercise option')].map(option => option.value)"), ["Back squat", "Hold  & carry", "Push-up"]);
  assert.equal(await text("history-estimate"), "120 kg From 10 reps at 90 kg on 2024-12-02.");
  await tap("#history-volume");
  assert.deepEqual(await rows(), [["2024-08-05", "175"], ["2024-12-02", "900"], ["2024-12-31", "520"], ["2025-01-01", "250"]]);
  assert.match(await text("history-chart"), /Volume \(kg × reps\)/);
  await tap("#history-chart summary");
  assert.equal(await evaluate(`(() => {
    const [calendar, history] = document.querySelectorAll('.analytics > section');
    return document.querySelector('#history-chart details').open && calendar.offsetTop < history.offsetTop
      && document.documentElement.scrollWidth === document.documentElement.clientWidth;
  })()`), true, "calendar and expanded chart data fit a 320px phone");
  await browser.viewport(1100, 800);
  assert.equal(await evaluate(`(() => {
    const [calendar, history] = document.querySelectorAll('.analytics > section');
    return calendar.offsetTop === history.offsetTop && calendar.offsetLeft < history.offsetLeft;
  })()`), true, "desktop has two panels");

  await select("history-unit", "lb");
  assert.deepEqual(await rows(), [["2024-12-31", "108"]]);
  assert.equal(await text("history-estimate"), "108 lb From 1 rep at 108 lb on 2024-12-31.");
  await select("history-exercise", "Hold  & carry");
  await wait("document.querySelector('#history-status').textContent.includes('No weighted rep sets to plot for lb')");
  assert.deepEqual(await rows(), []);
  assert.match(await text("history-estimate"), /No weighted rep sets in lb/);
  await tap("#history-weight");
  assert.deepEqual(await rows(), [["2024-12-31", "50"]]);
  await select("history-exercise", "Push-up");
  await wait("document.querySelector('#history-status').textContent.startsWith('No positive loads')");
  assert.deepEqual(await rows(), []);

  await evaluate("window.pauseRead = 'day:2024-12-02'");
  await tap(day("2024-12-02"));
  await wait("typeof window.resumeRead === 'function'");
  assert.match(await text("day-status"), /Loading workouts/);
  await tap(day("2024-12-30"));
  await wait("document.querySelector('#day-status').textContent.startsWith('No workouts')");
  await resume();
  assert.equal(await text("day-workouts"), "", "a late day response does not replace the empty selected date");

  await evaluate("window.pauseRead = 'history:Back squat'; window.failRead = 'history:Hold  & carry'");
  await select("history-exercise", "Back squat");
  await wait("typeof window.resumeRead === 'function'");
  await select("history-exercise", "Hold  & carry");
  await wait("document.querySelector('#history-status').textContent.startsWith('Could not load exercise history')");
  await resume();
  assert.deepEqual(await rows(), [], "a late exercise response does not overwrite the current error");
  assert.equal(await text("history-estimate"), "Estimate unavailable.");

  await select("history-exercise", "Back squat");
  await waitRows("2024-12-31", "108");
  await select("history-unit", "kg");
  await evaluate(`window.fixtureTime = Date.parse('2025-01-01T10:00:00Z'); document.dispatchEvent(new Event('visibilitychange'));`);
  await until(() => text("history-estimate"), value => value.startsWith("133.3 kg"));
  assert.equal(await text("history-estimate"), "133.3 kg From 2 reps at 125 kg on 2025-01-01.");
  assert.equal(await evaluate("document.querySelector('#calendar-days [aria-current=date]') === null"), true);
  await tap("#next-month");
  assert.equal(await evaluate("document.querySelector('#calendar-days [aria-current=date]').dataset.date"), "2025-01-01");

  await tap("#chat-link");
  await waitFor(browser, "back in the original branch", value => value.title === "Analytics fixture" && value.hash === `#${side.id}`);
  assert.deepEqual(browser.errors, []);
});

test("Gym phone filters without choosing, replaces focused measurements, and saves only recorded sets", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const page = `http://127.0.0.1:${api.port}/apps/gym/`;
  const workouts = page + "api/workouts/";
  const seeded = await fetch(workouts + "seed", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ date: "2025-09-10", sets: [
      { exercise: "Front squat", duration: 15, durationUnit: "sec", load: 60, loadUnit: "lb", extraReps: 3 },
      { exercise: "Seated row", duration: 6, durationUnit: "reps", load: 40, loadUnit: "kg" },
    ] }),
  });
  assert.equal(seeded.status, 200);
  const browser = await openBrowser(t);
  await browser.viewport(320, 650);
  await browser.emulateTouch();
  await browser.onNewDocument(`
    window.lastRequests = [];
    window.saves = [];
    window.prompts = [];
    for (const name of ['alert', 'confirm', 'prompt']) window[name] = () => { window.prompts.push(name); return false; };
    const gymFetch = window.fetch;
    window.fetch = async (url, init) => {
      if (url.startsWith('/apps/gym/api/last?')) {
        const name = new URL(url, location.origin).searchParams.get('exercise');
        window.lastRequests.push(name);
        if (name === 'Seated row') await new Promise(resolve => { window.releaseLast = resolve; });
      }
      if (init?.method === 'PUT') window.saves.push(url.split('/').at(-1));
      return gymFetch(url, init);
    };
  `);
  await browser.navigate(page);
  const evalPage = browser.evaluate;
  const wait = (expression: string) => until(() => evalPage<boolean>(expression));
  const touch = (selector: string) => touchButton(browser, selector);
  const choose = (name: string) => evalPage(`{
    const exercise = document.querySelector('#exercise');
    exercise.value = ${JSON.stringify("name:" + name)};
    exercise.dispatchEvent(new Event('change'));
  }`);
  const input = (id: string, value: string) => evalPage(`{
    const field = document.getElementById(${JSON.stringify(id)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }`);
  const options = () => evalPage<string[]>("[...document.querySelectorAll('#exercise option:enabled')].map(option => option.textContent)");
  const values = (...ids: string[]) => evalPage<string[]>(`${JSON.stringify(ids)}.map(id => document.getElementById(id).value)`);
  const draft = () => evalPage<string | null>("localStorage.getItem('gym-draft')");
  const active = () => evalPage<string>("document.activeElement.id");
  const status = (text: string) => wait(`document.querySelector('#status').textContent.startsWith(${JSON.stringify(text)})`);
  const rows = async (count: number) => assert.equal(await evalPage("document.querySelectorAll('#draft-sets > li').length"), count);
  const sameRow = (left: string, right: string) => evalPage<boolean>(`(() => {
    const [a, b] = ${JSON.stringify([left, right])}.map(id => document.getElementById(id).getBoundingClientRect());
    return a.width >= 44 && b.width >= 44 && a.height >= 44 && b.height >= 44 && a.right <= b.left && a.top === b.top;
  })()`);
  await wait("!!document.querySelector('[data-workout-id=seed]')");
  assert.equal(await sameRow("add-set", "save-workout"), true);
  assert.equal(await evalPage("document.documentElement.scrollWidth === document.documentElement.clientWidth"), true);
  assert.equal(await evalPage("document.querySelector('#cancel-set-edit').hidden && !document.body.textContent.includes('Clear fields')"), true);
  await touch("#save-workout");
  await status("Add at least one set");
  assert.deepEqual(await evalPage("window.saves"), []);

  await touch("#exercise-filter");
  await browser.type("ONT Sq");
  await browser.key("Enter");
  assert.deepEqual(await options(), ["Front squat"]);
  assert.deepEqual(await values("exercise", "duration", "load"), ["", "", ""]);
  assert.deepEqual(await evalPage("window.lastRequests"), []);
  assert.equal(await draft(), null);
  await browser.key("Tab");
  assert.equal(await active(), "exercise");
  // DevTools input can tab to the native select but cannot drive its platform popup on macOS.
  await choose("Front squat");
  await wait("document.querySelector('#duration').value === '15'");
  assert.deepEqual(await values("exercise-filter", "exercise", "duration", "load"), ["", "name:Front squat", "15", "60"]);
  const prefilled = await draft();
  await touch("#exercise-filter");
  await browser.type("no such lift");
  assert.deepEqual(await options(), []);
  assert.equal(await evalPage("document.querySelector('#exercise').selectedOptions[0].textContent"), "Current: Front squat");
  assert.equal(await evalPage("document.querySelector('#exercise-matches').textContent"), "No matching exercises.");
  await touch("#add-exercise");
  assert.equal(await active(), "new-exercise-name");
  await browser.type("Never added");
  await browser.key("Escape");
  await wait("!document.querySelector('#new-exercise').open");
  assert.equal(await active(), "add-exercise");
  assert.deepEqual(await values("exercise-filter", "exercise", "duration", "load"), ["no such lift", "name:Front squat", "15", "60"]);
  assert.equal(await draft(), prefilled);
  assert.deepEqual(await evalPage("window.lastRequests"), ["Front squat"]);
  await touch("#exercise-filter");
  await browser.key("Escape");
  assert.equal((await options()).length, 2);

  await touch("#duration");
  assert.deepEqual(await values("duration", "load", "duration-unit", "load-unit", "extra-reps"), ["", "60", "sec", "lb", "3"]);
  assert.equal(JSON.parse((await draft())!).fields.duration, "", "focus clearing is autosaved");
  await browser.type("0");
  await touch("#duration");
  assert.equal((await values("duration"))[0], "0", "tapping an input already focused does not clear it");
  await activate(browser, "#add-set");
  await status("Enter a duration greater than zero");
  assert.equal(await active(), "duration");
  assert.equal((await values("duration"))[0], "0", "custom validation focus keeps the typed value");
  await input("duration", "8.5");
  await touch("#load");
  assert.deepEqual(await values("duration", "load", "extra-reps"), ["8.5", "", "3"]);
  await browser.type("-5");
  await activate(browser, "#add-set");
  assert.equal(await active(), "load");
  assert.deepEqual(await values("duration", "load"), ["8.5", "-5"], "native validation focus keeps the typed value");
  await rows(0);
  await input("load", "25");
  await browser.key("Enter");
  await status("Set added (1)");
  await touch("#add-set");
  await status("Set added (2)");
  assert.deepEqual(await values("duration", "load"), ["8.5", "25"], "untouched measurements are available for repeats");
  assert.deepEqual(await evalPage("window.saves"), [], "Enter in the set form adds rather than saving");

  await choose("Seated row");
  await wait("typeof window.releaseLast === 'function'");
  await touch("#duration");
  await touch("#exercise-filter");
  await evalPage("window.releaseLast()");
  await wait("!document.querySelector('#last-session').hidden");
  assert.deepEqual(await values("duration", "load"), ["", ""], "a late Last time response cannot refill after focus clearing");
  await input("load", "-1"); // Partial, and invalid independently of the missing required duration.
  await input("workout-date", "");
  await touch("#save-workout");
  assert.deepEqual(await evalPage("window.saves"), [], "workout date is still required");
  await input("workout-date", "2025-09-11");
  await touch("#save-workout");
  await status("Workout saved");
  const [id] = await evalPage<string[]>("window.saves");
  const recordedSet: GymSet = { exercise: "Front squat", duration: 8.5, durationUnit: "sec", load: 25, loadUnit: "lb", extraReps: 3 };
  const recorded = { id, date: "2025-09-11", sets: [recordedSet, recordedSet] };
  const readWorkout = async () => (await fetch(workouts + id)).json();
  assert.deepEqual(await readWorkout(), recorded);
  assert.equal(await draft(), null);

  const editWorkout = `[data-workout-id="${id}"] [data-action="edit-workout"]`;
  await wait(`!!document.querySelector(${JSON.stringify(editWorkout)})`);
  await touch(editWorkout);
  await wait("document.querySelector('#workout-heading').textContent === 'Edit workout' && !document.querySelector('#workout-editor').disabled");
  await input("load", "99"); // An unfinished new set does not prevent opening an existing set for edit.
  const editSet = '#draft-sets li:first-child [data-action="edit-set"]';
  await touch(editSet);
  await wait("!document.querySelector('#cancel-set-edit').hidden && !document.querySelector('#last-session').hidden");
  assert.equal(await sameRow("add-set", "cancel-set-edit"), true);
  assert.equal(await evalPage("document.querySelector('#add-set').textContent"), "Update set");
  assert.deepEqual(await values("duration", "load"), ["8.5", "25"]);
  await browser.key("Tab"); // Add new
  await browser.key("Tab"); // Duration
  assert.equal(await active(), "duration");
  await browser.type("9.5");
  await browser.key("Tab"); // Duration unit
  await browser.key("Tab"); // Weight
  assert.equal(await active(), "load");
  assert.deepEqual(await values("duration", "load"), ["9.5", ""], "keyboard focus is also ready for a replacement");
  assert.equal(JSON.parse((await draft())!).fields.load, "25", "tabbing into Weight doesn't erase the draft value");
  assert.deepEqual(await evalPage(`(() => {
    const load = document.querySelector('#load');
    return [load.placeholder, document.getElementById(load.getAttribute('aria-describedby')).textContent];
  })()`), ["Keep 25", "Current weight: 25 lb. Type a replacement or leave unchanged to keep it. Press Backspace or Delete to remove the weight."]);
  await browser.key("Tab"); // Weight unit
  assert.deepEqual(await values("duration", "load"), ["9.5", "25"], "tabbing past Weight without editing restores it");
  await browser.key("Tab", 8); // Shift+Tab back into Weight.
  assert.equal(await active(), "load");
  await browser.key("Enter"); // Updating directly from an untouched replacement keeps the original too.
  await status("Set updated");
  const updated = { ...recorded, sets: [recordedSet, { ...recordedSet, duration: 9.5 }] };
  assert.deepEqual(JSON.parse((await draft())!).sets, updated.sets, "a keyboard update preserves the untouched weight and set order");
  await touch(editSet);
  await wait("!document.querySelector('#cancel-set-edit').hidden && !document.querySelector('#last-session').hidden");
  await touch("#load");
  await browser.type("99");
  await touch("#cancel-set-edit");
  assert.equal(await evalPage("document.querySelector('#cancel-set-edit').hidden"), true);
  assert.deepEqual(JSON.parse((await draft())!).sets, updated.sets, "cancel doesn't change recorded sets");
  await touch('#draft-sets li:last-child [data-action="edit-set"]');
  await wait("!document.querySelector('#cancel-set-edit').hidden && !document.querySelector('#last-session').hidden");
  await evalPage("document.querySelector('#load').focus()");
  await browser.key("Backspace");
  await browser.key("Enter");
  await status("Set updated");
  updated.sets[0] = { ...recordedSet, load: null, loadUnit: null };
  assert.deepEqual(JSON.parse((await draft())!).sets, updated.sets, "explicit keyboard deletion removes optional weight");
  await touch(editSet);
  await wait("!document.querySelector('#cancel-set-edit').hidden && !document.querySelector('#last-session').hidden");
  await touch("#duration"); // Leave the required field empty and attempt Save while still editing this set.
  assert.deepEqual(await values("duration", "load"), ["", "25"]);
  await touch("#save-workout");
  await status("Workout saved");
  assert.deepEqual(await readWorkout(), updated, "Save keeps the recorded version of an uncommitted edit");
  assert.deepEqual(await evalPage("[window.saves, window.prompts]"), [[id, id], []]);
  assert.equal(await draft(), null);
  assert.deepEqual(browser.errors, []);
});

test("Gym copies a recent workout as text without touching the draft", { skip: !chrome, timeout: 60_000 }, async t => {
  const host = await openHost(fauxConfig(await fixture(t)));
  const api = await startApi(host, health, 0);
  t.after(async () => { await api.close(); await host.close(); });
  const page = `http://127.0.0.1:${api.port}/apps/gym/`;
  const workout = { date: "2025-02-03", sets: [
    { exercise: "Squat", duration: 6, durationUnit: "reps", load: 62.5, loadUnit: "kg", extraReps: null },
    { exercise: "sQuAt", duration: 4, durationUnit: "reps", load: 155, loadUnit: "lb", extraReps: null },
    { exercise: "Plank", duration: 15.5, durationUnit: "sec", load: 0, loadUnit: "kg", extraReps: 3 },
    { exercise: "Squat", duration: 3, durationUnit: "reps", load: 70, loadUnit: "kg", extraReps: null },
    { exercise: "Farmer\r\n\u2028\u2029carry", duration: 20, durationUnit: "m", load: null, loadUnit: null, extraReps: null },
  ] };
  const other = { date: "2025-02-04", sets: [workout.sets[2]] };
  for (const [id, body] of [["scratch", workout], ["other", other]] as const) {
    const seeded = await fetch(page + "api/workouts/" + id, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(seeded.status, 200);
  }

  const browser = await openBrowser(t);
  await browser.viewport(1280, 820);
  await browser.navigate(page);
  const card = 'article[data-workout-id="scratch"]';
  const copyButton = `${card} [data-action="copy-workout"]`;
  await until(() => browser.evaluate(`!!document.querySelector(${JSON.stringify(copyButton)})`));
  await browser.evaluate(`
    const exercise = document.querySelector('#exercise');
    exercise.value = 'name:Squat';
    exercise.dispatchEvent(new Event('change'));
    window.copyPrompts = 0;
    window.confirm = () => { window.copyPrompts++; return false; };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText(text) {
        window.copiedText = text;
        return new Promise((resolve, reject) => { window.finishCopy = resolve; window.denyCopy = reject; });
      }
    } });
  `);
  await until(() => browser.evaluate("document.querySelector('#duration').value === '6'"));
  await browser.evaluate(`
    document.querySelector('#add-set').click();
    for (const [id, value] of [['workout-date', '2025-02-04'], ['duration', '9']]) {
      const input = document.getElementById(id);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  `);
  const draft = () => browser.evaluate(`[
    localStorage.getItem('gym-draft'), document.querySelector('#workout-date').value,
    document.querySelector('#duration').value, document.querySelector('#draft-sets li').textContent
  ]`);
  const before = await draft();
  const status = () => browser.evaluate<string>(`document.querySelector('${card} [role="status"]').textContent`);
  const copy = () => browser.evaluate(click(copyButton));
  await assertIconButtons(browser, copyButton, ["Copy workout on 2025-02-03"]);
  await activate(browser, copyButton);
  assert.equal(await browser.evaluate("window.copiedText"),
    "2025-02-03\nSquat\n · 6 reps · 62.5 kg\n · 4 reps · 155 lb\n\nPlank\n · 15.5 sec · 3 reps · 0 kg (bodyweight)"
    + "\n\nSquat\n · 3 reps · 70 kg\n\nFarmer carry\n · 20 m");
  assert.equal(await status(), "", "success must wait for the clipboard write");
  await browser.evaluate("window.finishCopy()");
  await until(status, text => text === "Workout copied to clipboard.");
  await copy();
  await browser.evaluate("window.denyCopy(new DOMException('Clipboard denied', 'NotAllowedError'))");
  await until(status, text => text.startsWith("Could not copy workout."));
  await browser.evaluate("Object.defineProperty(navigator, 'clipboard', { value: undefined })");
  await copy();
  assert.match(await status(), /^Clipboard unavailable\./);
  assert.deepEqual(await draft(), before);
  assert.equal(await browser.evaluate("window.copyPrompts"), 0);
  const overview = await (await fetch(page + "api/overview")).json();
  assert.deepEqual(overview.workouts, [{ id: "other", ...other }, { id: "scratch", ...workout }]);
  assert.deepEqual(browser.errors, []);
});
