# aipatty: plan for the minimal agent

aipatty is a personal assistant agent that runs on Steve's Mac mini. It upgrades itself behind a human merge
and deploy gate: ask aipatty for a change, get a tested PR, merge it, send `/upgrade`, and see the result in the same
conversation.

## Decisions

| Area | Decision |
| --- | --- |
| Base | A small host of our own on the `@earendil-works/pi-durable` library. Not p2 or p3; p2's plugins are reference code only. |
| Remote access | HTTP and WebSocket listen on loopback only. SSH forwarding serves the CLI or browser; optional Tailscale Serve gives the phone and laptop a private browser URL (see [Remote access](#remote-access)). No notifications. |
| Merging | Only Steve merges PRs in `atlargelabs/aipatty`. |
| Upgrade | Explicit, never automatic: Steve sends `/upgrade`. If rollback also fails, Steve uses SSH or remote desktop. |
| GitHub identity | The `pattycaik` account with write access, behind a ruleset on `main`. Other repos only when Steve directs it. |
| Coding | Aipatty has pi-durable's built-in tools for inspection, scratch work and `gh`. Work intended for a PR goes to its own pinned Pi CLI in a disposable workspace, with the `delegates` and `pi-review` extensions installed. Pi can write the change directly or through a delegate. Every PR is reviewed by a `crmanager` delegate, and Pi keeps fixing until no important finding remains. |
| Tree | Branches are independent workstreams with stable numeric IDs, titles and optional free-text roles. Both Steve and aipatty can start blank branches or fork. Aipatty can send explicit peer prompts by ID; Steve can send text to an existing branch with a leading browser composer `@` address. Both use durable follow-up admission with distinct authorship; there is no automatic report-back. Steve can manually archive non-root branches without deleting history or stopping work; aipatty can archive explicit idle branches that have no pending schedules and are not its own branch. |
| Models | Default `openai/gpt-6.2-sol`, on the `openai` provider with the OpenAI subscription, for aipatty's conversations and for Pi runs. Per-branch model, set by Steve or by aipatty. Spark later. Claude through the `pi` CLI only, for now. |
| Cost | Shown per branch and in total as `$<branch> / $<total>`. No spend limit. |
| macOS account | An existing standard service user `aipatty`; manual app installation needs no macOS administrator access. Steve retains administrator access for separate machine provisioning. |
| Guard rails | No approval prompts. The `protect-main` ruleset with required CI is the enforcement. No hooks for now. |
| MCP | Gmail first (`aipattychestnut@gmail.com`). OAuth by link. Gmail is off by default and off for every new branch; it is switched on per branch. |

## Shape

One Node process runs a pi-durable `Harness` over SQLite. With a manual start, `/upgrade` starts a one-shot
supervisor from the running release. The opt-in [per-user Aqua LaunchAgent](INSTALL.md#optional-macos-gui-launchagent)
keeps a small foreground manager that supervises the one server child and runs the same upgrade transaction.
There is no LaunchDaemon or before-login service.

- **Stack:** TypeScript on Node 26. The Pi packages (`pi-durable`, `pi-ai`, `pi-codemode`, `chord`, `pi-schema`, and
  the `pi-coding-agent` CLI) are pinned at exactly 1.10.0 from npm, all at the same version so the host and the CLI share
  one `pi-ai`. Later bumps are normal reviewed PRs.
- **Service installation layout:** the recommended root is `~/aipatty` in the service account's own home
  (`ROOT="$HOME/aipatty"`). Another writable absolute path is fine. The first release step creates the root
  if needed without administrator access. Committed-main releases live at `$ROOT/deploy/<sha>`, with
  dependencies installed per release and `$ROOT/deploy/current` pointing at the active one. Keep the
  last-known-good release for rollback.
  - `$ROOT/work/`: working directory of aipatty's own tools, for inspection and scratch, not PR work.
  - `$ROOT/runs/`: disposable workspaces for [`pi` runs](#pi-runs).
  - `$ROOT/data/`: the conversation SQLite database, logs, `uploads/`, `apps/<id>/` data, and `pages.sqlite`
    (only the conversation database is in the upgrade backup), and later MCP configuration and sign-ins.
  - `$ROOT/upgrade/`: the database backup of the last upgrade, its pending record, and the logs of the supervisor
    and of the servers it starts.
  - `$ROOT/pi/`: shared Pi sign-in, model cache, delegates settings and jobs.

  The server-only `--install-dir` derives these four state paths (using `$ROOT/faux` instead of
  `$ROOT/data` in faux mode); each individual directory option takes precedence. Without it the legacy defaults
  remain unchanged. It adds no environment variable or API. Launch from any cwd with
  `node "$ROOT/deploy/current/src/main.ts" --install-dir "$ROOT"`. State stays outside releases on redeploy and
  rollback; see [INSTALL.md](INSTALL.md) for the first install, upgrades and fresh cutover.
- **Conversations:** one root plus forks. Each has a title, its own model, and an ordered list of connected apps.

### Native chat web tools

The Durable host registers `web_search`, `web_fetch` and the scoped `web_fetch_read` like other chat tools, so
codemode gets the same registry and permission boundaries. Search uses single-request OpenAI Responses native
search with existing Models OAuth. Direct and nested calls share two running slots and a bounded, cancellable
FIFO queue in memory; waiting and provider deadlines are separate. Fetch is a one-shot release worker in an
externally provisioned, proxy-only isolated unit, with sandboxed Chrome and preinstalled extraction. Fetch has no
queue, retry or fallback. The preview is durable; the rest is bounded, branch-local and in memory only. Queued
searches and interrupted network calls are not replayed. These are not Pi CLI extensions or new HTTP routes.
See [INSTALL.md](INSTALL.md#native-web-tools-in-chat) for prerequisites, limits and privacy.

### Pi installation

Aipatty installs its own copy of the upstream `@earendil-works/pi-coding-agent` 1.10.0 as an exact-version runtime
npm dependency. Commit the lockfile and install with `npm ci --ignore-scripts`. Launch the executable from the
running release by absolute path, never via `PATH` or `npx`. Do not fork Pi or update it in place with `pi update`;
bump the dependency through a reviewed PR so rolling back aipatty also rolls back its Pi CLI.
The [1.10.0 SQLite migration](INSTALL.md#pi-1100-storage-migration) requires a pre-upgrade database to roll back to 1.6.0.

Use a dedicated Pi agent directory owned by the `aipatty` account, outside the release and run directories. The
legacy default is `~/.pi/agent`; the root install derives `$ROOT/pi`. Point the host and CLI at the same
path: for root installs explicitly set `PI_CODING_AGENT_DIR="$ROOT/pi"` for pinned CLI login/bootstrap and
model-cache commands (see [INSTALL.md](INSTALL.md)). The host and CLI share that account's OpenAI sign-in
(`auth.json`, with compatible refresh locking) and the Pi
model catalog cache (`models-store.json`, which supplies models newer than the bundled catalog). Steve bootstraps the service
login with the pinned CLI; neither process uses Steve's personal Pi install, settings, or credential files. When
bumping Pi, verify that the active and rollback releases can both use the shared sign-in and model cache.

### Pi extensions

Pi runs use release-pinned extensions. The top-level CLI loads them only by explicit absolute `-e` paths; Pi's
ambient extensions and the checkout's settings and executable resources stay disabled:

- **`delegates`** (`github.com/stephenchestnut/delegates`): the `delegate` and `delegate_parallel` tools, with the
  `thinker`, `thinktank`, `worker`, `prmanager` and `crmanager` profiles. The pinned package has no log-root
  option. The host applies [a small patch](../patches/pi-delegates-a66e6d8.patch) to a disposable copy of its
  source and loads that copy with `-e`. The patch takes a host-generated path for this run only, without
  changing the release or standalone Pi. Update the patch with any delegates pin change.
- **`pi-review`** (`github.com/earendil-works/pi-review`): the `/review` command. The run does not load it.
  `delegates` loads it inside a `crmanager` job and runs `/review` there without its interactive UI.

- **`just-web-fetch`** (`github.com/stephenchestnut/just-web-fetch`): top-level `web_fetch`. A small, source-checked
  adapter removes its own config, executable hook discovery and event-bus hooks, and uses preinstalled extraction
  and `puppeteer-core` (no Puppeteer config discovery). Fetch requires a connection-time filtering egress proxy;
  it never falls back to direct browsing. npm aliases its legacy peers to the current release's
  versions; the bundled loader resolves those imports to the running Pi modules, not a second client or auth store.
- **`pi-web-search`** (npm): top-level `web_search` and model-scoped `url_context`. Overrides come only from
  `web-search.json` in the trusted Pi agent dir. The tool uses a supported native provider, not a fallback model.
- **`pi-claude-code`** (`github.com/earendil-works/pi-claude-code`): experimental, top-level opt-in with
  `model: "claude-code/<model-id>"`. An async extension factory validates the CLI login and discovers and registers
  the requested account model before Pi selects it. OpenAI defaults and reviewer behavior do not change.

The three additions do not load in durable conversations or delegate jobs. `package.json` and the lockfile pin
full Git SHAs or exact npm versions. Each release installs its own copies with `npm ci --ignore-scripts`;
rollback rolls the extensions back too. See [INSTALL.md](INSTALL.md#optional-coding-extensions) for optional
provisioning and usage boundaries.

`delegates` reads its settings from the service account's `settings.json` in the Pi agent directory, not from the
checkout:

- **Parallel delegates:** `delegates.maxParallel: 10` in the trusted settings gives each Pi its own limit of
  ten concurrent top-level delegates and bounds its batch width. `maxThinkers` is unchanged (default six);
  nested work is not subject to a single hard total cap. No budget is shared across Pi runs.
- **Publication:** `atlargelabs/aipatty` as the one authorized repository, with base branch `main`.
- **Models:** none set. The extension's defaults are on the `openai` provider: `openai/gpt-6.2-sol` for every
  profile except `crmanager`, which reviews with `openai/gpt-6.2-astra`.
- **Review extension:** `delegates.reviewExtension` names the pinned `review.ts` by absolute path through
  `deploy/current` for service installs, or directly into the running checkout for development. Before cloning for
  a PR, the host checks that it resolves to the running release's pinned file. There is no shared reviewer
  fallback for PR runs in pinned releases, and the top-level run does not load pi-review.
- **Checks:** `npm ci --ignore-scripts` as setup, and `npm run check` and `npm test` as required checks. A
  `prmanager` refuses to submit with no checks configured, and the copy in the repo's `.pi/settings.json` is not
  read because checkout settings stay untrusted.

`delegates` keeps job manifests, leases, workspace ownership and clones in `delegates/jobs/` under the agent
directory. For new Aipatty runs, delegates write diagnostics directly to `data/logs/runs/<run-id>/delegates/<job-id>/`.

The settings file is shared and never rewritten by the host. The stable path follows `current` on deploy and
rollback between pinned releases; stop the server and wait for it to exit before repointing the symlink or
changing the setting. See [INSTALL.md](INSTALL.md) for the first pinned deploy and rollback to older releases.

## Tools the model gets

| Tool | What it does |
| --- | --- |
| `read`, `write`, `edit`, `bash`, `codemode`, `tool_search` | pi-durable built-ins, working in `work/`. |
| `pi` | Runs one Pi session on a bounded coding or research task and returns the result to the calling branch. A project checkout and a reviewed PR are the defaults; no-PR runs can also opt out of the checkout. One active run at a time per conversation branch, including cleanup; branches run independently. |
| `new_branch`, `fork_branch`, `list_branches`, `read_branch`, `set_model` | Start blank workstreams or fork history, optionally assign a role and send a first prompt, list branches by ID/title/role, page or search their transcripts, and set models. |
| `send_to_branch` | Deliver a prompt from the actual calling branch to another by numeric ID. Starts a turn or queues a follow-up; returns a durable admission receipt, not an answer. With `returnResult: true`, track its explicit outcome, also available on a `new_branch` or `fork_branch` first message. |
| `report_delegation`, `list_delegations`, `cancel_delegation` | Report a final outcome as the assigned delegate, read tasks sent by this branch, or cancel only the parent's tracking. The parent page watches durable updates; no parent input or workflow engine. |
| `archive_branches` | Review using `list_branches`, then archive 1–20 explicit IDs with a result per ID. Refuses root, self, busy branches and pending schedules. Reuses Archive, serializing each decision with admission and schedule changes. Available in chat and codemode; narrower than manual Archive. |
| `publish_page` | Publish sandboxed standalone HTML from any branch, or update its title or HTML in place by `pageId`. Edits keep the URL, library group, position and execution mode; no revision history. Publishes append to **New** in the [Pages library](INSTALL.md#pages); Save moves a page to the end of **Saved**. Arrow moves stay within each group and trash deletes immediately without confirmation. The transcript is not changed. |
| `mcp_status`, `mcp_reload`, `mcp_sign_in` | Later: server state, re-reading `mcp.json`, and OAuth by link. |

Pass relevant conversation context in the handoff. A branch-reading interface for Pi can come later if needed;
Pi does not receive aipatty's MCP tools.

## `pi` runs

Every `pi` call starts a fresh session. A later run does not inherit the session or workspace. The tool result
and operator logs remain available, as do issues and PRs from publication runs.

1. **Request and workspace:** reserve the calling conversation ID before any asynchronous work. Refuse a
   second call on that branch through startup, execution and cleanup. Other branches need no run coordination.
   Create `runs/<run-id>/` and write the run's checkpoint in `data/pi-runs/<run-id>.json` before spawning.
   For a PR run, check the configured reviewer matches the running release. By default, clone `atlargelabs/aipatty`
   with the service account's GitHub access and resolve `base` to a commit (`main` by default). Only `pr: false`
   may set `clone: false`, which forbids `base` and starts in a private scratch directory with an empty local Git
   repository, no remotes, and no project clone or base resolution. This keeps shared delegates working on the
   scratch directory, even if the operator put the runs directory inside a checkout.
2. **Launch:** use the pinned CLI in one-shot JSON mode (`--mode json --no-session`). Collect structured events and
   stderr separately. Use `openai/gpt-6.2-sol` unless the call names another model. Disable automatic loading of
   checkout settings and executable resources, extensions, and MCP, then load the pinned
   [top-level extensions](#pi-extensions) explicitly. Aipatty can ask Pi to delegate particular work or leave
   that to Pi; the tool does not map a task to a profile.
   For `pr: true`, give Pi the git and issue workflow: every change has an issue, a task branch, and a PR linking
   the issue, and Pi runs `npm run check` and `npm test` before it pushes. Only Steve merges. For `pr: false`, in
   either workspace, allow local edits and tests but require a report and no publication. Pi passes the same rules
   to any writable delegate. Workspace choice is not a change to authentication or a sandbox.
3. **PR review:** when the change is committed, Pi delegates a review to a `crmanager`: `/review branch main` before
   a PR exists, `/review pr <number>` after. A `crmanager` is read-only, runs no tests and returns findings only.
   Important findings are those tagged P0 or P1, and any that give the verdict "needs attention". Pi fixes them,
   or continues the `prmanager` job that opened the PR, reruns the checks, and starts a fresh `crmanager` on the
   new commit. It repeats until a review of the final commit reports no important finding. Lesser findings go in
   the result without blocking it. If the runtime bound ends the loop first, the result says so and lists what
   remains.
4. **Result:** return a typed outcome with the run ID, summary, the last review's verdict and reviewed SHA, and,
   when a PR was requested, the issue and PR links. Confirm with `gh` that the PR exists and report its head SHA.
   A successful process exit or a URL in model output is not proof of delivery. [CI](#guard-rails) on that head SHA is the authoritative check; the tool does
   not wait for it. This holds whether Pi or a `prmanager` opened the PR. Charge the usage Pi reports, including
   its delegates' usage, to the calling branch once, and mark it incomplete when it cannot be recovered. Bound the
   runtime and tool-result size.
5. **Abort and cleanup:** on abort or timeout, stop Pi and its child processes, delegates included, before
   releasing the run slot. The transcript and diagnostics are written into `data/logs/runs/<run-id>/` during
   execution. On exit the host archives each owned job's final manifest and discards the run workspace, delegate
   leases and clones. Only old interrupted runs still need a copy of legacy job logs; their originals stay in
   place. Write the terminal archive before the task-to-run
   pointer in `data/pi-outcomes/` and before removing the checkpoint. Treat logs as private service data.
6. **Restart:** after taking the data-directory lock and before resuming conversations, independently recover
   each interrupted run, including a legacy `data/pi-run.json` if present. Use run-specific process proof to stop
   survivors and finish cleanup. Report the call as `interrupted` with any known PR link, or return its already
   settled result. Never replay a call or repeat publication automatically. Known cleanup failures hold only
   their branch; ambiguous ownership blocks new runs and preserves the records for inspection.

**PR handoff:** the parent assistant's `pi` tool description (`src/pi-tool.ts`) asks for a branded static
`publish_page` summary after GitHub verification and a clean exact-head review, unless Steve opts out. Read
paginated file stats and the actual diff, checking the head before and after. Report only known check/review
status at that SHA, and give totals and a reason and direct same-tab GitHub diff link for each file. The counts
are a snapshot; the links open the live PR diff. This is a model convention, not a new run step, CI wait or
automatic GitHub post. If verification or publication fails, the parent still returns the PR.

Deferred until needed: managed checkouts of repos other than aipatty.

## Remote access

- **API:** bound to `127.0.0.1`, with no listen address to configure. List, create, fork and archive branches;
  send, steer, abort, set the model, stream live output, and check `/health` for the running commit.
- **Page:** collapsible fork diagram with the current path highlighted and unread state kept in the browser,
  a running indicator in the masthead, role-labeled transcript cards, input box, New and Archive controls, a per-message Fork
  icon, model picker, cost, and a read-only pane for the exact
  Pi run behind a tool call. The inspector folds recorded arguments and results into a paged timeline, opens the
  same run's delegate logs in place, and provides raw files without trying to recover unarchived output. It follows
  completed records while the selected run/log is active and you're at the bottom. Automatic growth stops
  at a bounded in-memory window without discarding what you are reading; explicit paging and raw files remain available.
  It is not an interactive terminal.
  Add a Gmail switch when Gmail ships. The
  transcript is drawn by [the card pipeline](WEB-CARDS.md), an ordered list of pure steps that later features add to.
  A built-in step renders saved user and assistant prose as Markdown with locally served KaTeX for math.
  Markdown can link to external HTTP(S) URLs, canonical `/pages/<id>/` paths, and `/apps/<id>` entry points
  (with or without the trailing slash) without embedding them. Absolute internal URLs with those exact paths
  on the browser's current origin render as the same relative links. Saved prose shows the browser's destination
  beside external links; unapproved routes on chat service origins remain non-clickable.
  Live text, tool output and notices stay plain text, except when a connected app's step asks for Markdown
  on its own tool cards. Successful `publish_page` results use a dedicated sandboxed preview. For codemode,
  the host saves validated receipts from successful direct child calls on the settled outer result, even if the
  script subsequently reports an error. Printed links, app formats and script returns do not create previews.
  No backfill for older scripts or recovery for interrupted scripts that never produced final call details.
  The `publish_page` description defaults generated static and interactive HTML to `/web/brand.css` unless the
  user requests another theme. The server stores and serves the submitted bytes, without CSS injection or a
  rewrite of old or custom HTML. The sandbox allows only the exact packaged brand stylesheet and font URLs
  for external CSS and fonts; all other page capabilities and preview consent are unchanged.
- **Chat attachments:** browser file uploads stage under `uploads/.tmp/` and are bound to their submission in
  the same Durable transaction as admission. Files promote to the globally unique entry ID on placement;
  download and the agent's local path lookup check the message's branch ancestry.
  See [retention and limits](INSTALL.md#chat-attachments).
- **Scheduled prompts:** `schedule_prompt` arms a clock or message trigger in its own tool commit. The sidebar
  shows pending schedules across branches; the branch dialog manages them without a model turn. Each schedule
  has a background Durable task and a source record. Clock admission is keyed by schedule and slot. For a
  bounded series Durable 1.10 cannot veto placement from its inbox, so the source holds the slot and admits it
  only in a commit where it will place immediately. Idle-transition hints don't decide admission; the same
  transaction rechecks the schedule, deadline, run and inbox. Unbounded clock admission is unchanged.
  Message schedules advance a durable cursor in bounded pages over new raw entries in the owning branch. Only
  `GenerationTask.beforeRequest` can place one of their waiting reminders. The placement and delivery credit
  commit together; the hook projects the stored, quoted entry into that request because Durable has already
  pinned its cutoff. Future requests read it from normal history. There is no inbox item, new generation,
  or delivery guarantee at the provider: a placement still counts if the request aborts or fails. Background
  tasks sleep for clock slots and deadlines, not to poll message history. No browser creation, backlog replay,
  fork inheritance, OS scheduling, attachments or external notifications.
- **CLI:** the same API from a terminal.
- **Auth:** SSH or the tailnet's access policy. The server has no login of its own. HTTP and WebSocket requests
  must name the loopback listener or the single configured HTTPS origin, and any browser `Origin` must match,
  except anonymous opaque-origin GETs for the two packaged brand fonts.
- **Laptop CLI:** `ssh -N -L 8790:127.0.0.1:8790 macmini`, then the CLI at `127.0.0.1:8790`.
- **Phone or laptop browser:** [Tailscale Serve](INSTALL.md#optional-tailnet-browser-access) on the mini, with
  `--tailscale-origin` set to the exact HTTPS origin. The loopback URL still works through SSH.
  Not handled: public access, multiple proxy origins, or an app login.

## Upgrade and rollback

One transaction, a fallback to the old release, and a health check every release runs as it starts. The code
is `src/upgrade-supervisor.ts` and `src/upgrade.ts`. `src/service.ts` provides managed launch, stop and recovery
under launchd. It holds the same upgrade lock and has no second ledger or network listener.

1. **Request.** Steve types `/upgrade` in a branch on the page, or runs the CLI's `upgrade`. It is the server's
   command, not a tool: no model turn runs and the model cannot ask for it. The server refuses unless every branch
   is idle and no Pi run is active, and admits no new messages while the upgrade runs. A manual server detaches
   the supervisor; a managed server asks its parent over inherited IPC. A managed child exits if it loses its owner.
2. **Stage.** The supervisor resolves `main` at the release's own `origin` to a SHA and makes `deploy/<sha>` as the
   runbook does by hand: clone, check out, `npm ci --ignore-scripts`. The old server keeps running. If this fails,
   or `main` is already running, the supervisor reports and ends, and the server admits messages again. CI on
   `main` is the test gate; the upgrade does not run the suite again. The LaunchAgent pins a known-good manager
   and checks the target's service protocol before stopping, so interrupted upgrades don't depend on candidate code
   to recover. Launchd retries a failed manager with a throttle.
3. **Switch.** The supervisor stops the old server, backs up the SQLite database, writes `upgrade/pending.json`,
   points `deploy/current` at the new release and starts it.
4. **Health check.** Every server checks itself as it starts, locally and without a model call: the saved model is
   in the catalog, every branch can be read, and the release's pinned Pi CLI and extensions are installed. `/health`
   lists what it found. A new release under upgrade must find nothing wrong; then it posts the result in the
   requesting branch and removes `pending.json`, which commits the upgrade. Scheduled prompts wait until that
   commit. Otherwise the candidate exits.
5. **Fallback.** If the new release exits or does not commit within a minute, the supervisor stops it, restores the
   database backup, points `current` back, and starts the old release, which posts the failure and its reason in
   the requesting branch. `pending.json` exists exactly while the database may hold changes of an unchecked
   release. The next manager restores it before launching a child; only a manual server starts the legacy
   detached recovery. That covers a supervisor that was killed and a machine that restarted mid-upgrade.

If the old release does not come back either, Steve recovers with the logs in `$ROOT/upgrade/` (unloading the
LaunchAgent first if used). Not handled, by decision: starting aipatty before GUI login, cleaning up old releases, and upgrading
from a release that predates `/upgrade`, which is one more manual deploy. See
[the runbook](INSTALL.md#upgrade).

## Guard rails

- **Enforced outside the agent:** `pattycaik` has write, not admin; the `protect-main` ruleset; a standard macOS user
  with none of Steve's credentials in its home.
- **`protect-main` ruleset:** no deletion, no force push, PR with one approval required, the CI check required to
  pass, and only repository admins may update `main`, through a PR. Admins can merge a PR without the approval,
  since an author cannot approve their own PR.
- **CI:** a GitHub Actions workflow runs `npm ci --ignore-scripts`, `npm run check` and `npm test` on Node 26 for
  every PR and every push to `main`. A PR can change the workflow itself, so Steve reviews workflow changes before
  merging.
- **No hooks for now:** the ruleset already stops `pattycaik` pushing to or merging into `main`. Add hooks against
  mistakes only if a real one shows up. Aipatty's own `write`, `edit` and `bash` start in `work/` but are not
  confined to it: they have the service user's permissions, including write access to `deploy/` and `data/`.
- **Disposable runs:** fresh workspaces keep one run's checkout out of the next. Working directories are not
  OS isolation; Pi and its delegates still have the service user's permissions. Deleting a workspace does not undo
  publication.

## Gmail and OAuth

- **Server:** Google's hosted Gmail MCP server, reported at `https://gmailmcp.googleapis.com/mcp/v1`, in developer
  preview. It needs a Google Cloud project and an OAuth client marked for AI-agent use, owned by
  `aipattychestnut@gmail.com`. Reported to read, search, draft and label, not send. Verify against Google's page
  before building.
- **Sign-in:** `mcp_sign_in` returns a link. Steve approves in a browser and pastes back the address it lands on.
  `pi-mcp` ships both halves (`startMcpSignIn`, `completeMcpSignIn`).
- **Why off by default:** email is untrusted text, and the agent has a shell and GitHub access.

## Build order

1. **Done: skeleton and tree.** Durable SQLite conversations, restart/resume, subscription login, loopback API,
   CLI and web page, per-branch models and cost, and `/health` reporting the commit.
2. **Done: the Pi tool.** [CI](#guard-rails), the Pi packages at 1.6.0 with the [pinned Pi CLI](#pi-installation)
   and [extensions](#pi-extensions), pi-durable's coding tools, codemode and tool search in
   `work/`, and the [run contract](#pi-runs) with the git/issue workflow. Tested with a fake CLI: same-branch
   refusal, independent runs in two branches, missing auth or model, malformed output, false success, abort,
   child cleanup, restart, explicit release extensions, delegate usage charged once, delegate clones removed, and a result not
   reported as reviewed when its review is missing, has important findings, or covers a different SHA from the PR
   head. Step 3 is the live end-to-end proof of the review and deploy loop.
3. **Install on the mini and prove the loop by hand.** From the laptop over SSH, ask aipatty for a small change to
   itself. It opens an issue and a checked PR that a `crmanager` has reviewed. Steve merges and deploys it by
   hand; verify the new SHA and keep talking in the original conversation.
   The steps are in [INSTALL.md](INSTALL.md).
4. **Explicit upgrade and rollback.** Deploy the first release with `/upgrade` by hand, then repeat the
   end-to-end test with `/upgrade` and verify the originating branch reports the new SHA. The tests cover a release
   that fails its health check, where the old release and conversation come back with the failure reported. This
   is the self-upgrade milestone.
5. **After self-upgrade:** phone access, MCP configuration and OAuth, the per-branch switch, and Gmail. Add research
   mode, hooks, or more repos only when needed.
6. **Gym pilot:** the [connected-app seam](CONNECTED-APPS.md) and [Gym](GYM-APP.md) are implemented and tested
   with temporary data and Faux. Gym includes logging, coaching, and read-only calendar and exercise analytics
   from the workout log. Steve's trial is two real workouts on a phone before expanding the experiment.
7. **Accounts:** a [private connected app](ACCOUNTS-APP.md) with previewed, atomic batches of CSVs and searchable PDFs
   for one account and currency; a reviewable ledger, exact and regex rules for one-time Unassigned backfill and future
   imports, and currency-separated spending charts. PDF extraction has a five-minute deadline per PDF; it uses Poppler
   locally then sends page images and text only to the model disclosed for that batch. CSV needs no provider.
   On direct request, connected chat can run bounded, read-only SQL on the ledger tables without a second confirmation.
   Original bank details and merchant fields can reach the model and chat history. Chat can queue label suggestions,
   amend specifically requested pending labels on explicit feedback, or stage bounded rule batches separately.
   Only approval in private Accounts changes transactions or saved rules. Review up to 1,000 actionable labels together,
   with individual decisions or Approve all guarded by the reviewed list; rule approval remains separate.
   Separate [chat attachment instructions](ACCOUNTS-APP.md#in-accounts-connected-chat)
   require explicit, informed permission for a specific file and task. No OCR, bank integration, scheduled imports,
   transfer matching, FX, or accounting system. Back up the app's SQLite file separately.

## Setup responsibilities

- **Manual app install, as the service account:** assume an existing standard `aipatty` account with a writable
  home and user-accessible Node 26 or newer, Git, and `gh`. Follow [INSTALL.md](INSTALL.md) to set up its
  `~/aipatty` root, install releases, set up the model sign-in with the release's Pi CLI, configure `pattycaik`'s
  SSH key and `gh` login, and write the [`delegates` settings](#pi-extensions) into its Pi agent directory. None
  of this needs `sudo` or a macOS administrator account. No global Pi install or copy of Steve's dotfiles is needed.
- **GitHub maintainer work:** confirm `pattycaik` has write, not admin, access and `main` has the `protect-main`
  ruleset with the CI check required before enabling PR publication. These are repository permissions, separate
  from macOS administrator access. Only Steve merges PRs.
- **Optional machine provisioning, separately:** if the service account or system tools do not exist, arrange
  their creation or installation with the machine owner; this may need a macOS administrator. The service account
  still creates its own install root. Fix SSH from the laptop to `macmini` (host key verification fails).
- **Future work for Steve:** for Gmail later, create the Google Cloud project and OAuth client.

## Left for aipatty to build

Claude for its own conversations, the Spark models, notifications, a chat bot, report-back from branches, approval
prompts, archiving, better search, and `pi` runs that survive a restart.
