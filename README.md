# aipatty

aipatty is a personal assistant agent built on [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable).
It runs as one long-lived process, keeps its conversations in SQLite, and continues interrupted work after a restart.
The design and build order are in [docs/PLAN.md](docs/PLAN.md). This checkout implements build steps 1 and 2: a tree
of conversation branches, each with its own model, over an HTTP and WebSocket API, a web page, and a CLI client; and
the `pi` tool, which hands coding work to a pinned Pi CLI. Installing it on the Mac mini is in
[docs/INSTALL.md](docs/INSTALL.md).

## Branches

Each branch is an independent workstream with a permanent numeric ID, a title, and an optional **role**. A role is
free text, not a preset or a unique name: several branches can all be `Review, café & QA`. Use up to 80 characters
on one line, with spaces, punctuation and Unicode but no control or directional formatting characters. Set it in
**New** or **Fork here**, or open the branch's **⋯ → Edit role** dialog to change or clear it. The title and the
numeric address do not change when the role changes.

**New** starts a blank branch with the server defaults, no shared history, connected apps, or schedules. A fork
shares its parent's history up to the fork point and starts with the parent's model, thinking level and connected
apps, but does not inherit the role or schedules. **Archive** hides a branch from listings without deleting its
history or forks, interrupting its work, or changing total spend. An archived branch's history stays accessible by
ID through the API, CLI and `read_branch`. The root ("Main") cannot be archived. The page and CLI show the cost as
`$<branch> / $<total>`.

### Messages between branches

- `list_branches` gives the numeric IDs, titles and optional roles. `send_to_branch({ branch: 142, message: "Review the sample notes." })`
  takes up to 16 KiB of text and uses only the numeric address. It refuses the calling branch, an archived or missing branch, or a branch that
  cannot normally admit input. A peer message is plain model input: `/upgrade`, `/connect`, and other commands
  written inside it are **not** operator commands.
- `new_branch({ title, role?, message? })` uses the same blank-branch defaults as the toolbar. `fork_branch({ title, from?, at?, role?, message? })`
  uses a history fork instead; the default self-fork ends before the tool call, and incomplete tool exchanges cannot
  be inherited. With `message`, either tool sends the first prompt from the **calling** branch, even when `from`
  selects another branch's history. If admission fails, the tool reports the already-created branch ID and reason.
- An idle recipient starts a turn. A busy recipient gets a follow-up, subject to the usual receiver abort and run
  failure behavior. A receipt includes the destination and a durable submission ID: it means **accepted**, not placed,
  completed or answered. Recovery of that tool call reuses its receipt rather than posting again. There are no automatic
  replies or acknowledgments. For untracked messages, use `read_branch` if you need the recipient's transcript.
- The host records the actual sender and a snapshot of its role at admission. The browser shows
  **Assistant#Review, café & QA (branch 142)**, or **Assistant#142** with no role, with a same-tab link to the exact
  source branch via ordinary branch navigation. If the sender was archived, the link shows how to read it by ID.

### Send to another branch from the browser

Start the message box with `@142 Can you check the final diff?`, or use an exact, case-sensitive title:
`@Review …` for one word or `@"Review PR #135" …` for spaces. Inside double quotes use `\"` for a quote and `\\`
for a literal backslash. Use a quoted title for a name made of digits or containing `@`. A space or newline ends
an address; write a message after it. Only the first address is a route. Nonleading `@` references, text quoted
from the start, and email-like `@someone@example.org` handles stay ordinary text. Type `\@` at the very start
to send a literal leading `@` in this branch.

Type `@` and part of a title or ID to open the picker. Use ↑/↓ and **Tab** to choose the highlighted row, or
click/tap a row. **Escape** dismisses the picker. Enter doesn't send while it is open; on touch-first devices,
plain Enter still inserts a newline. For names with spaces, start with a double quote if the first word is itself
an exact address. The picker shows title, ID, and
optional role; role is not an address. Duplicate titles require choosing a row or using an ID. A choice writes
`@ID` into the branch's draft, so renames and new duplicates can't redirect that draft. Check **Send to … · #ID**
before sending. An unresolved or unavailable address does not send to the current branch.

Mentions send only text (up to 16 KiB); remove attached files first or escape the `@` to send them here. The source
shows an **Accepted by branch** receipt without running its model. Accepted is not completed or answered: the target
starts a turn if idle, or queues the message as a follow-up. In the destination the author is **User · via branch 17**
(with the actual source ID), not that branch's assistant. Slash text is literal model input. There is no auto-reply,
notification, or delegation. If confirmation is lost, **Send** retries the same pinned request. The draft and retry
survive a reload in the same tab while its session storage is available. This syntax is only for the browser composer;
CLI and API direct posts, schedules, commands and tool arguments do not interpret it.

See the synthetic [picker](docs/screenshots/branch-mention-picker.png) and [selected destination](docs/screenshots/branch-mention-selected.png).

### Delegate and return result

Ask the assistant to delegate with a result. It sets `returnResult: true` on `send_to_branch`, or on `new_branch`
/ `fork_branch` with a first `message`. The calling branch is the parent, regardless of where fork history comes
from. In the parent branch, open **⋯ → Delegated tasks** to see one card per ID, including pending or queued
admission and running work. The delegate uses `report_delegation` to give a short summary with optional artifact
links and unresolved issues, or to state why it is blocked or failed. The card updates without another parent
turn or a peer reply.

An answered turn without an explicit result is not a completed delegation. Results are final; retrying the same
report doesn't add a card or run anything again. **Cancel tracking** prevents sending work that hasn't been admitted,
but leaves queued or running work alone. Use the delegate branch's **Stop** control if you intend to stop its branch work.
  Search and the CLI use the same attribution. Role edits affect future sends, not old cards. Ordinary
  User/Assistant messages, legacy fork prompts and scheduled prompts keep their labels. The model sees its current
  branch ID and role, and receives a peer's sender and role beside its text. Typed copies of peer envelopes are
  quoted, not attributed to the claimed sender. A role is descriptive, not authority, a permission boundary,
  or a credential for a review.

The tree also offers `archive_branches` and `set_model`; setting another branch's model is refused while it is busy.
See the [synthetic phone transcript](docs/screenshots/branch-peer-transcript-phone.png) and
[role editor](docs/screenshots/branch-role-editor-phone.png) for examples.

To archive from chat, use `list_branches` to review the targets, then `archive_branches({ ids: [...] })` with 1–20
explicit positive integer conversation IDs. The tool reports `archived`, `already_archived`, or `refused` (with a
reason) per ID, in input order. A refusal doesn't stop the rest of the batch, but malformed arguments are rejected
before any changes. No patterns or automatic archiving of descendants. This is narrower than the manual UI/API
Archive: it refuses the root, the calling branch, branches with active or queued work, and branches with pending
schedules. It doesn't cancel a schedule or stop work on your behalf. Wait for the blocker to clear (or explicitly
cancel a schedule yourself) before retrying the specific IDs.
Use this tool rather than shell or API workarounds. It is also available to codemode; see the
[archive workflow](docs/INSTALL.md#archiving-branches-from-chat) for interrupted calls.

## Tools

Besides the tree tools, the model has pi-durable's `read`, `write`, `edit`, `bash`, `codemode` and `tool_search`.
They start in the work directory (`--work-dir`), for inspection and scratch files. They are not confined to it: they
have the permissions of the user the server runs as.

## `pi` runs

The `pi` tool runs one session of the Pi CLI pinned in `package.json` and waits for its report. The default
`pr: true` uses a fresh checkout of `atlargelabs/aipatty` and requires a reviewed PR. Set `pr: false` to
investigate, prototype, debug or run tests without publishing. This still checks out the repo by default.
For research or scratch coding that does not need the repo, set both `pr: false` and `clone: false`, and
omit `base`. Otherwise, `base` selects the checkout's branch, tag or commit (default `main`).

Scratch mode starts in a private disposable directory with an empty local Git repository (no commits or
remotes), so Git and shared-workspace delegates do not pick up an enclosing checkout. There is no project
clone or base lookup. `delegate_parallel` and the `thinktank` profile work with shared-workspace delegates;
clone-based profiles need a committed checkout. Ask Pi to include code or a small patch in its report if it
should outlast the workspace. Neither no-PR mode requires a review, and Pi is told not to publish in either
mode. This is a workflow rule, not a sandbox or a change to the service account's permissions.

- **One active run per conversation branch.** A second call in the same branch is refused during startup, execution
  and cleanup. Once cleanup completes, the same branch can start another run. Different branches start and finish
  independently in separate workspaces; there is no global run cap or coordination of work in GitHub.
- **Launch.** The CLI runs in one-shot JSON mode with no session. It explicitly loads the release's pinned
  `delegates`, `just-web-fetch` (managed `web_fetch`) and `pi-web-search` (`web_search`, plus `url_context` on
  supported models). Staging the release's pinned delegate code is local and happens even without a project clone. The default stays `openai/gpt-6.2-sol`. An explicit `model: "claude-code/<model-id>"`
  opts that run into the experimental Claude Code provider; there is no automatic Claude discovery or fallback
  on OpenAI runs. Nothing loads by discovery: no checkout settings, extensions, skills, context files or MCP
  servers. Pi shares the server's Pi directory, sign-in and `delegates` settings. Set `delegates.maxParallel`
  to `10` in that directory's `settings.json` for ten concurrent top-level delegates **per Pi** (not a shared
  pool or a cap on all nested jobs). See [the operator setup](docs/INSTALL.md#enable-ten-delegates-per-pi).
- **Rules for PR runs.** Pi is told the git and issue workflow: an issue, a task branch and a PR that links the issue;
  `npm run check` and `npm test` before every push; a `crmanager` review of the final commit, repeated until it
  has no P0 or P1 finding; and that only Steve merges.
- **Result.** The tool returns a status, Pi's summary, the PR and issue, the last review, the cost, and anything
  the host found wrong. The host does not take Pi's word for it. A run that was asked for a PR is `completed`
  only when all of this holds, and `failed` otherwise:
  - Pi exited cleanly: the event stream is well-formed and ends settled, with a last message that stopped normally.
  - `gh` confirms the PR: open, against `main`, and listed by GitHub as closing a confirmed issue of this
    repository.
  - The last finished `crmanager` review was a `/review pr` of that PR, in a clone of this repository, at its
    head commit and after any change of its base branch; it declared the verdict "correct" and no other; and it
    had no P0 or P1 finding. Otherwise the
    result says `NOT REVIEWED` and why. The verdict is read from the reviewer's text, which is a model's: it is
    a check on the workflow, and Steve's review before merging is the gate.

  CI on the PR's head commit is the authoritative check. The tool does not wait for it.
- **PR handoff.** After an exact-head review, aipatty is instructed to read the final GitHub diff and publish a
  branded static [Page](#pages), unless you ask it not to. The summary shows check and review status for that SHA,
  totals, and each file's additions, deletions, reason for changing, and link to its GitHub diff. The summary is a
  snapshot; the links follow the live PR. The chat reply links both the PR and the Page. If it can't verify or
  publish the summary, it still returns the PR and says why.
- **Cost.** Pi's spend and its delegates' is charged to the calling branch, once. When a run is cut off, the
  cost includes what its unfinished delegate jobs had recorded, and is marked incomplete.
- **Abort and timeout.** Aborting the branch, or the run's time limit (60 minutes unless the call says otherwise,
  including workspace setup), stops Pi and the processes it started, its delegates included. The result
  reports what the run had done. Once Pi has finished and the host is checking the result, the run ends as it
  ended. Stopping one branch does not stop another's run.
- **Cleanup.** New runs write events, error output and prompts to `logs/runs/<run-id>/` in the data directory.
  Delegates write their logs there too, directly under `delegates/<job-id>/` while they run. Cleanup keeps the
  final job manifests there and deletes the run workspace and delegate clones. Logs can hold private data.
  The host archives the result and indexes it by task under `pi-outcomes/` before clearing the run's
  checkpoint in `pi-runs/<run-id>.json`.
- **Restart.** Runs do not survive the server. On the next start, before conversations resume, the server
  independently stops and cleans up interrupted runs and reports each call as `interrupted` in its own branch,
  with any known PR link. It never runs the calls again; an already settled run keeps its result.
- **When cleanup fails.** If a known run's processes cannot be proved stopped or its files cannot be removed,
  that branch is held until the problem is resolved and the server restarted. Unreadable or conflicting run
  records can make ownership unknown, in which case no new Pi run starts. The refusal says what to inspect.
  Preserve the records and workspaces as evidence. A later cleanup may add spend to `result.json`; if the
  call's result was already committed in its branch, that spend is not charged there again.

A run needs local `git` and sign-in for its Pi model. Checkout-based runs also need GitHub read access via
SSH; PR runs need `gh` and a GitHub login with write access. Scratch runs need neither `gh` nor GitHub access
for setup. For a PR run, `delegates.reviewExtension` in the selected Pi directory's `settings.json` must be an
absolute path to the running release's `node_modules/@earendil-works/pi-review/review.ts`. The host checks it
before cloning; a missing path or an older or shared copy is refused. Only the `crmanager` job loads pi-review.
Non-PR runs do not require this setting. See [the runbook](docs/INSTALL.md) for the exact path and rollout steps.

The managed web and Claude Code extensions are loaded for the top-level Pi run, not in the chat host or the
reviewer. Delegates do not inherit the top-level web tools. See [optional coding extensions](docs/INSTALL.md#optional-coding-extensions)
for their configuration and data/usage boundaries. The chat host supplies separate tools below.

A run's processes are identified by a remembered PID and start time or by a marker in their environment.
Discovery also follows their children and other members of their live process groups. A remembered group ID
alone can be reused: if the leader is gone and no member can be independently identified, the remaining
members are not signalled and cleanup stays pending. Inspect the reported PIDs and restart once the ambiguity
is resolved. Existing `pi-run.json` records are recovered in place; the legacy `asOf` timestamp is ignored for
ownership. See the [cutover and rollback procedure](docs/INSTALL.md#pi-run-state-cutover-and-rollback). A process that leaves both its parent and its group and hides its environment is not found unless
its identity was remembered.

## Web tools in chat

Ask in ordinary chat to search for a public topic or read a specific public URL. The model can call `web_search`
and `web_fetch` directly or discover and use them from `codemode`. No `pi` run or composer switch is needed.
Open a tool result card to see the source URLs and the answer or extract; ask the assistant to cite the sources
it used. Tool content is untrusted evidence, not instructions.

- **Search** sends only the query and a short fixed instruction to OpenAI's native Responses search using the
  branch's supported model and existing ChatGPT sign-in. Account/model access varies. There is no automatic
  fallback or API key; provider search usage is separate from the branch's displayed spend. At most two searches
  run at once across chat and codemode; two more can wait in arrival order for up to 30 seconds. Stop the branch
  to cancel its search, including while it waits.
- **Fetch** returns a bounded Markdown preview, not a summary. With the [isolated fetch runner and filtering
  proxy](docs/INSTALL.md#native-web-tools-in-chat) provisioned, it can render JavaScript in a fresh sandboxed
  browser. Fetch runs one at a time without a queue or automatic retry. If it is not configured, use search for
  public information or paste the relevant page text. For longer extracts the assistant can call `web_fetch_read`
  on the same branch without fetching again.

Queries, URLs and the portions returned to chat are saved in the transcript. Keep secrets and private URLs out
of web calls. See the [runbook](docs/INSTALL.md#native-web-tools-in-chat) for limits, privacy and rollback.

## Page

Open `http://127.0.0.1:8790/` (or the port given with `--port`) for the branch list, transcript, input box, **New**,
**Rename**, **Archive**, search, model and thinking pickers, and cost. Use the branching icon (**Fork here**) on a
message to fork at that entry. The sidebar nests forks under their source branch; branches started with **New** and
forks whose parent was archived appear at the top level. Cyan traces the path to the current branch. Use the
chevrons to fold forks without switching branches; a fold hides only that part of the path. A solid Phosphor circle
marks an unread saved message of the branch's own, not inherited history or bookkeeping. Loading the newest
message in the selected branch in a visible tab marks it read in this browser, not on the server. Use different
ports for separate databases (such as a Faux fixture) so their read histories stay separate. The current ring and
the masthead's branch ID and title are Phosphor while running, as are running branch names in the sidebar.
Archiving the selected branch returns the page to Main. In the message box, Enter sends on desktop and inserts a
newline when the primary pointer is coarse and cannot hover (touch-first).
Shift+Enter inserts a newline in either case. Use the cyan play button (**Send**) or ⌘/Ctrl+Enter (without Shift
or Alt) to send. The dusty rose square (**Abort**) stops an active run. The green paperclip (**Attach files**)
opens the file picker, and the violet arrows (**Expand/Collapse message box**) resize the draft without changing
its text. The four controls form one square.

The transcript shows a card for each message, and for an assistant message one for each run of text and each
tool call, in the order they were written. Labels and accents distinguish user, assistant, tool call and result
cards, and inherited entries are marked. Below the saved transcript, dashed cards show what is in progress:
the answer being written and each tool call that has not finished. How the cards are made, and how to add to them, is
in [the card pipeline](docs/WEB-CARDS.md).

Saved user and assistant prose renders as Markdown. Use `\(...\)` or `$...$` for inline math, and `\[...\]`
or `$$...$$` for display math. For multiline display, put the delimiters on their own lines and separate the
block from surrounding prose with blank lines. To show literal delimiters, use a code span or escape each
`$` or `\`. Dollar math gives Markdown links and code spans precedence; if a formula is ambiguous, prefer
`\(...\)`. Single newlines in prose are preserved, and wide equations, tables, and code blocks scroll
horizontally. Links open in a new tab. External HTTP(S) links show the browser's normalized destination in
parentheses next to the clickable label. Managed Pages and app entry links (for example,
`[Accounts](/apps/accounts/)`) show just the label; other routes on the chat service and its aliases aren't
clickable. Don't wrap clickable links in backticks. Internal links must use the exact path: `/pages/<id>/`
with 32 lowercase hex characters, or `/apps/<id>` with lowercase ASCII letters and digits and an optional
trailing slash. No query or fragment is allowed. Absolute internal URLs also work if their browser origin
(scheme, hostname and port) matches chat's.
Raw HTML is shown as text, and images are not loaded. Live previews (including partial tool arguments), ordinary
tool output, system messages, notices, and the Pi run pane stay plain text. A [connected app](docs/CONNECTED-APPS.md)
can have its own tools' results rendered as Markdown, as Gym does.

Use **Open Pi run** on a `pi` call's result, or on its dashed card while it runs, to inspect that run beside the
conversation. On a narrow screen it uses the full screen; Close or Esc goes back to the same place in chat. Inherited calls open the original run.
The **Timeline** shows assistant text, outcome, and folded groups of tool calls. Open a call to read its recorded
arguments and result. The pane distinguishes a pending result, a result not loaded yet, and a result that was not
recorded. A child log can have no result yet without a recorded status for its attempt. Confirmed PR and issue links,
the PR head, and the reviewed SHA are from **the time of the run**, not
current GitHub state. **Files & raw** exposes available prompts, instructions, result and usage records, stderr, and
raw logs, including events the Timeline does not interpret. Open a file to preview it in pages or download its
recorded bytes. Output never archived, such as a workspace spill, is not recovered, and a torn final line is only
shown in the raw file.

Use a matching call's **Open delegate log** link or the **Delegates** list to inspect a job. The list works even before
its final metadata is archived and for older jobs without a link to a specific call. The child-log selector includes
continuations; switching logs does not pair records across files. **Parent run** returns to the original scroll position
and control. While the run is active, the pane checks the displayed log about every 1.5 seconds and follows at the
bottom without closing open rows or dragging you down while you read. Returning from **Files & raw** keeps your log
and reading position if you scrolled back, were focused inside a record, or pinned a specific attempt.
**Jump to latest** goes to the bottom or opens a bounded tail. The tail can omit a large record that starts
outside its byte window; chronological paging can recover it. A recognized oversized tool event can be paired and
opened, but its success or failure is shown only if the inspector can read that status.
Choosing **Follow newest child log** catches up on an already open tail page by page, even after the run ends, as
long as you stay at the bottom. Latest stops adding activity after 600 projected records per log (including copies).
Status and file availability still refresh. **Jump to latest** then replaces that window with a fresh tail; it does
not happen automatically while you're reading. Use **Browse from start** or **Files & raw** for older or omitted
records. Chronological browsing also stops automatic growth at the first page boundary at or above 600 automatically
loaded records. **Load next event page** continues from that boundary, keeping the pages you chose to load.
The pane is read-only, not a terminal.

Refused requests have no run. Finished runs remain readable after their workspaces are deleted if their archives
are retained. Missing and removed files are marked unavailable. Archives can contain sensitive information: anyone
allowed into chat, including through Tailscale Serve if enabled, can read them. They are not shared with published Pages.

### Message attachments

Select one or more files with the paperclip. The files appear below the draft with their names and sizes. Wait
for uploads to finish, then send with or without text. Remove a file with its **×** button. Drafts with files
stay on their original branch; the same tab can recover finished uploads after a reload. If a send's reply is
lost, send the unchanged draft again to retry without creating a duplicate message.

Files appear as download buttons on the **User** message that carries them, including in forks that inherited
that message. The agent can ask `message_attachments` for local paths by transcript entry ID and read them when
needed. Uploading does not run files, render previews, or automatically send their bytes to a model. The CLI
still sends text only, and `/upgrade`, `/connect` and `/disconnect` must be sent without files.

Limits: **16 MiB per file, six files and 48 MiB per message**. CSV, images, PDFs and other binary files can all
be attached. Unsent uploads expire after 24 hours. See [storage, quotas and backup](docs/INSTALL.md#chat-attachments).

## Install

Requires Node 26 or newer, in a build that includes `Temporal` (`node -p 'typeof Temporal'` prints `object`).

```sh
npm ci --ignore-scripts
```

The CLI and extensions are pinned in the release's dependencies and lockfile. This checkout's `.npmrc` allows
only direct git dependencies. Do not use a global Pi install or register these extensions with `pi install` or
Pi's `packages` settings.

## Run

```sh
npm start                  # uses the pi CLI's ChatGPT subscription login
AIPATTY_FAUX=1 npm start   # a fake model that echoes, for demos; needs no login
npm start -- --port 9000   # server options go after the --
```

The server uses only the pi CLI’s ChatGPT subscription login and takes the same lock when refreshing it.
If a send reports that OpenAI is not configured, sign in with the pi CLI. Stored API keys and
`OPENAI_API_KEY` are not used.

## Configure

The server takes six command-line options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--port <n>` | `8790` | Listen port. `0` asks the operating system for a free one, which the server prints |
| `--install-dir <path>` | Unset | Derive the state directories below from one installation root |
| `--data-dir <path>` | `~/.aipatty/data` (`~/.aipatty/faux` in faux mode) | Where the conversation database, the ownership lock and the run logs live |
| `--pi-dir <path>` | `~/.pi/agent` | The Pi directory, shared with the pinned CLI: its login file `auth.json`, its cached model catalog `models-store.json`, which the server only reads, and the `delegates` settings and jobs |
| `--work-dir <path>` | `~/.aipatty/work` | Where the model's own file and shell tools start |
| `--runs-dir <path>` | `~/.aipatty/runs` | Where each `pi` run gets its disposable workspace |

The defaults in the table apply when `--install-dir` is omitted. With it, the server derives `data/` (or `faux/`
in faux mode), `pi/`, `work/`, and `runs/` under that root. Each individual directory option overrides only its
corresponding derived path. Paths may be absolute, relative to the starting directory, or start with `~`; quote
paths containing spaces. Blank paths are rejected. The root option is server-only: there is no new environment
variable, CLI client option, or API setting. The Pi CLI and its pinned extensions come from the running release,
not the state root.

For a service install, the recommended root is `~/aipatty` in the service account's own home, not a new
runtime default. Set `ROOT="$HOME/aipatty"` or choose another writable absolute path. The first release step
creates the root if needed. The manual app install needs no `sudo` or macOS administrator account: an existing
standard service account and user-accessible Node 26 or newer, Git, and `gh` are prerequisites. Optional machine
provisioning and GitHub maintainer setup are separate; retain the `pattycaik` service identity and `protect-main`
branch protection described in the runbook.

Keep committed-main releases in `$ROOT/deploy/<sha>` with a `deploy/current` symlink and launch
`node "$ROOT/deploy/current/src/main.ts" --install-dir "$ROOT"`. Explicitly set `PI_CODING_AGENT_DIR="$ROOT/pi"`
when using the pinned Pi CLI for login or model-cache updates. Set `delegates.reviewExtension` to the absolute
path through `deploy/current` so it follows deployment and rollback between pinned releases. Deploy later
releases with [`/upgrade`](#upgrade); by hand, stop and wait before repointing `current`. Follow
[the runbook](docs/INSTALL.md) for first installs, migrating existing settings,
rollback to releases with an unpinned reviewer, and development without `deploy/current`. On the Mac mini, the
opt-in [per-user LaunchAgent](docs/INSTALL.md#optional-macos-gui-launchagent) starts at GUI login and survives
closing Terminal; it is not a before-login service or a change to credentials or Tailscale.
Pi 1.10.0 migrates the conversation database; see [the storage rollback requirements](docs/INSTALL.md#pi-1100-storage-migration).

The server also takes one environment variable, `AIPATTY_FAUX`: `1` uses the fake model. An empty value counts as unset.

An unknown option stops the server. Any other `AIPATTY_` variable stops the server and the CLI with an error that
names it, so a setting left over from an earlier version is not silently ignored.

The server listens on `127.0.0.1` only; there is no listen address to configure. See [From another machine](#from-another-machine).

A new root conversation starts with the model `gpt-6.2-sol` and the thinking level `high`. Both are saved with the
conversation; change them with `model set` and `thinking set` (add `--branch <id>` for a branch).

`gpt-6.2-sol` is in the catalog bundled with pi-ai 1.10.0. A model missing from the bundle can come from a Pi
CLI catalog cache newer than the bundle. If a branch's saved model is missing from both, the server
still serves transcripts, branches and model commands. `/health` returns HTTP 200, `modelStatus: "unavailable"`, and the
model reference; sends return 409. Availability means present in the local catalog, not that a login or network call succeeded.
A branch whose model is missing refuses sends; the others keep working. If a branch has *interrupted work* waiting
for a missing model, nothing runs anywhere until that branch's model is switched (the error names the branch), so
that work is neither run on the wrong model nor silently failed.

To keep interrupted work pending, restore the original model (e.g. `pi update --models`) and restart.
Alternatively, select an available model. Switching withdraws outstanding work from the blocked turn, including
queued messages; it does **not** rerun them. Send any message you want to retry explicitly. A switch during an
actively running turn returns 409: wait for the turn to finish, or run `abort` first.

Only one process can open a data directory, regardless of listen port. The server holds an OS-backed lock in
a separate `owner.sqlite` file before opening the conversation database. A crash releases the lock; do not delete the file.

## CLI

```sh
node src/cli.ts health                # the running commit, version, start time, root model and thinking level
node src/cli.ts models                # list available model IDs and providers
node src/cli.ts model set <id>        # select a model from that list (optional provider before ID)
node src/cli.ts thinking set <level>  # off, minimal, low, medium, high, xhigh or max
node src/cli.ts send "hello"          # send a message and stream the answer
node src/cli.ts upgrade               # deploy the latest main in a managed install; the result appears in the log
node src/cli.ts abort                 # withdraw queued messages and stop the running turn
node src/cli.ts shutdown              # request a graceful stop of the whole server
node src/cli.ts log                   # print the transcript
node src/cli.ts branches              # list branches: ID, title, model, own cost, fork point; and the total
node src/cli.ts branches read <id> [--limit n]     # the newest n messages of a branch (default 50), with entry IDs
node src/cli.ts branches search <id> "<text>"      # case-insensitive matches, newest first
node src/cli.ts fork "<title>" [--at <entryId>]    # fork the root (or --branch <id>) at its newest or a given entry
node src/cli.ts rename "<title>"                   # retitle the root (or --branch <id>)
```

`--branch <id>` before or after the command points `model set`, `thinking set`, `send`, `abort`, `log`, `fork`,
`rename` and `upgrade` at a branch instead of the root.

The CLI connects to `127.0.0.1:8790`. `--port <n>` names another port, for a server started with `--port`
(or a matching SSH forward). For example: `aipatty --port 9000 shutdown` (or `node src/cli.ts --port 9000 shutdown`).

`shutdown` is server-wide, takes no branch, and works even when no saved model is available. `Shutdown requested.`
acknowledges the request, not that cleanup has finished. The server closes its HTTP and WebSocket connections and
cleans up as for Ctrl-C or `SIGTERM`, without waiting for a conversation to go idle. Unlike `abort`, it doesn't
withdraw queued messages. Conversations persist, and interrupted conversation work continues on restart unless
scheduling is [blocked by an unavailable model](#configure). Partial answers may remain in the transcript.
Active [`pi` runs](#pi-runs) are stopped and reported as interrupted on restart, not replayed. Wait for the server
process to exit before starting another one on the same data directory. With a LaunchAgent, `shutdown` refuses;
[unload the job](docs/INSTALL.md#cut-over-and-operate) to stop it.

## Scheduled prompts

Ask in the branch that should receive the prompt: “In 10 minutes, ask me to review the garden plan”, “Every
weekday at 9 a.m., review the plan”, “After 10 more messages, check the assumptions”, or “Every 50 messages,
review the open questions”. The assistant arms the schedule in the same turn and returns its ID and either the
next clock slot or the message progress. Scheduled inputs are text only (no attachments or slash commands) and
are labelled **Scheduled prompt** in the browser, CLI and branch reads.

**Clock schedules** start normal turns, not steering inputs. The first slot must be in the future within 366
days. A one-shot waits for the server and branch model, however late. A series runs daily, on weekdays (no
holiday calendar), or weekly on a named day. It never backfills slots that were missed by more than a minute,
couldn't be taken, or already had a previous occurrence waiting. An unbounded clock prompt admitted during work
queues normally. A clock series with an end condition holds at most one on-time slot outside the inbox while
busy; it can start a turn once the branch is idle and the slot is still eligible. It keeps the text captured
when it became due. Abort or cancellation discards that held slot. Neither cancellation nor edits withdraw a
prompt already admitted to the ordinary inbox.

**Message schedules only remind work that would proceed anyway.** They can add one waiting nudge at an actual
model request boundary, including before the first request of a new turn or after tools if the work continues.
They never open a turn or ask for a separate answer. An idle, blocked, or already-answered branch (even one
still doing cleanup) keeps the reminder due until real work resumes. Partial count and the single waiting
occurrence survive stop, natural completion, and restart. “Every N” uses fixed `N`, `2N`, `3N`, … message
milestones from the counting start; extra milestones reached while waiting coalesce without a catch-up burst.

- Counting starts at the saved history tail when the schedule is created or its interval changes. The request
  and the Assistant entry that called the creating tool are already saved and don't count. A later saved
  confirmation does count.
- Each new committed User or Assistant message on that branch counts once, including a file-only input, a
  placed sourced branch message, and an Assistant reply that calls one or several tools. The tool calls aren't
  separate messages; tool results, failed or aborted partial replies, system entries, resets and compactions,
  and the scheduled inputs themselves don't count. Rewinds don't subtract or recount saved messages. Forks
  neither inherit schedules nor count inherited messages toward their own schedules.

**Recurring schedules** can end at a local **deadline**, **after N deliveries**, or at whichever comes first.
They repeat indefinitely by default. Clock times and deadlines use an IANA zone (e.g. `America/New_York` or
`UTC`), defaulting to the server zone when created. Spring gaps move forward by the gap; autumn repeats use the
first pass. At the deadline even a waiting occurrence expires. The delivery limit counts durable placement in
chat, whether or not the work answers. A missed, expired or withdrawn slot does not count. Ending a series
never stops or undoes a placed prompt.

Open **Schedules** in the sidebar (or phone drawer). The branch name opens that conversation; **Manage** opens
its schedules without leaving the current chat, and **⋯ → Schedules** opens the current branch's list. **Edit**
keeps the same ID. Prompt and end changes keep the count progress, delivery total and unchanged deadline.
Changing the message interval starts the count over and discards a waiting milestone; switching between a clock
and message trigger requires a new schedule in chat. **Cancel** stops future occurrences. You can also ask in
chat: “List my schedules” or “Cancel schedule #123”.

Recent outcomes include **Disabled** (deadline or delivery limit reached, with the delivery total), separately
from **Cancelled** and **Failed**. A disabled schedule has no re-enable action and doesn't count against pending
limits or block archive. Manual **Archive** cancels pending schedules; `archive_branches` in chat refuses them.
For **Failed**, look up the task ID from the dialog in the server log before creating a replacement. There is no
OS wake or notification outside the conversation.

## Connected apps: Gym

Use **New** to start a training branch and send `/connect gym` while idle. Tap **Log workout** above the transcript to log
sets on your phone, or **Analytics** to view past workouts, exercise charts and 30-day estimated 1RMs. Ask the
coach for a suggestion, then use **Start from this** on the Gym page to make a draft. Only saving on the page
logs a workout. `/connect` lists app status and
`/disconnect gym` removes coaching from the branch without deleting the log.

See the [Gym quickstart and trial](docs/GYM-APP.md) and [app API](docs/CONNECTED-APPS.md). Apps are trusted code,
not an access-control boundary. The Gym database is separate from the conversation database and is not in the
upgrade backup. A restart that changes a branch's app configuration can stop its interrupted turn with a
notice to resend.

## Connected apps: Accounts

Open `/apps/accounts/` on the private aipatty listener, or send `/connect accounts` while idle and tap **Accounts**
above that branch's chat. Preview CSVs and searchable PDFs together for one account and currency, then confirm the batch
once. In transaction review, optionally apply the current exact or regex draft to all matching Unassigned transactions
in the same account and direction, or save it for future imports, or both. The overview separates income, spending after
refunds, savings and unassigned money, one currency at a time. Every category has an explicit **Other**; an unknown
category stays in review.

See the [Accounts guide](docs/ACCOUNTS-APP.md) for import formats, provider consent, overlap checks, and private
backups. CSV stays local. Optional PDF import uses Poppler on the host and sends page images and extracted text (not the file) to the
disclosed model only after you opt in. Each PDF has a five-minute server deadline, with shorter upload and local conversion
limits. There is no bank connection or automatic upload. In a connected branch, `accounts_query_sql` reads the ledger on
request without a second confirmation. SQL and results, including original bank descriptions, payment types, bank IDs and
merchant fields, may reach the model provider and chat history. Use the private app for anything you don't want in chat.
Chat can queue [transaction label suggestions](docs/ACCOUNTS-APP.md#propose-individual-transaction-labels) for you to
review together in **Accounts → Proposals**. On explicit feedback it can also [revise specific pending suggestions](docs/ACCOUNTS-APP.md#revise-pending-transaction-labels).
Refresh and review before approving or rejecting individual rows or pressing **Approve all** for the reviewed label list.
The queue holds up to 1,000 actionable suggestions and survives restarts; chat cannot approve them. Separate [exact and regex rule batches](docs/ACCOUNTS-APP.md#propose-a-batch-of-rules)
can apply to Unassigned matches or save rules for future imports, but only after private approval. See the
[connected-chat privacy guidance](docs/ACCOUNTS-APP.md#in-accounts-connected-chat) for the separate statement attachment
rules. The Accounts database is not in the `/upgrade` backup.

## Pages

Ask aipatty in any branch to publish standalone HTML. No setup, app connection, new port, or restart is needed.
Publishing with `title` and `html` makes a new `/pages/<id>/` link, even if the title is the same. To edit a page,
ask aipatty to update it using that link: `publish_page` takes the ID as `pageId` and a new `title`, `html`, or both.
This keeps the URL, library group and position. Edits cannot change whether JavaScript is allowed; publish a new page to
change that. Old chat records stay as written, and already-open pages or previews can show the old content until
refreshed or reopened. There is no revision history.

The **Pages** link in chat opens two lists: **Saved** above **New**. Published pages appear at the end of **New**.
Click a page's floppy-disk icon to move it to the end of **Saved** without changing its link. The up and down
arrows reorder pages within each list. The trash button deletes a page immediately, without confirmation or
undo. The library never runs page code. See the [installation notes](docs/INSTALL.md#pages) for backups
and upgrade behavior.

Successful publishes and edits preview in chat whether aipatty calls `publish_page` directly or from a codemode
script. A script's result keeps its output and shows a preview for each distinct page it successfully published
or edited, even if the script later reports an error. Older script results don't acquire previews retroactively.
Static previews load automatically; JavaScript previews run only after you click that preview's **Run inline**.
**Open full page** opens the page in a new tab; use it before following links to sites like GitHub that disallow
framing. Generated Pages use the shared aipatty look (Pine masthead, Chalk surface, Phosphor links on dark and
bundled Source Code Pro) by default unless you request another theme. The assistant opts in with `/web/brand.css`;
custom HTML and previously saved pages are not restyled automatically. Both views sandbox the page away from
chat, its storage and its API. Page-specific styles and optional JavaScript are inline. External requests come
from your browser: APIs must accept an opaque (`null`) origin and
satisfy browser CORS and mixed-content rules. This is browser isolation, not a network firewall; do not bundle
credentials or data you would not send to an external site. Deletion removes the page and link, not old chat
records, which may still contain its source.

## Upgrade

In a [service install](#configure), typing `/upgrade` in a branch on the page, or running the CLI's `upgrade`,
deploys the latest committed `main`. It goes to the server, not the model, and is refused while any branch is
busy. The supervisor stages the release beside the running one, then stops the server, backs up the database and
starts the new release. Manual starts use a one-shot supervisor; a LaunchAgent uses its foreground manager
for the same transaction, without detaching a server. Every release checks its own health as it starts;
`health` lists any `problems`. A candidate that fails before committing is replaced by the old release with the
database restored. The outcome, including any failure reason, is posted in the branch that asked. See
[the runbook](docs/INSTALL.md#upgrade) for the files it keeps and what to do after an interruption.

## From another machine

The server has no login and listens on loopback only. To use the page or the CLI from a laptop,
forward the port over SSH and open `http://127.0.0.1:8790/` there. The SSH host can be the mini's Tailscale name:

```sh
ssh -N -L 8790:127.0.0.1:8790 <the machine aipatty runs on>
```

Use the same port number at both ends. SSH authenticates this connection.

For a normal HTTPS bookmark on your phone or laptop, use [Tailscale Serve](docs/INSTALL.md#optional-tailnet-browser-access).
Start aipatty with `--tailscale-origin <https-url>` set to the exact URL Serve prints. The listener stays on
loopback; access to the HTTPS URL is controlled by your tailnet policy. Do not use Tailscale Funnel.

## API

- `GET /` the page (and `/app.js`, `/app.css`, `/markdown-it.js`, the chat modules under `/web/`, and KaTeX assets under `/katex/`)
- `GET /health` (includes the process ID, the root's saved model, its catalog availability, the thinking level,
  and `problems`: what the startup health check found, empty when healthy). Optional apps report separately
  in `appProblems` when unavailable; they do not fail the core health check.
- `/apps/<id>/`: the app's pages and API, e.g. [Gym](docs/GYM-APP.md#the-page).
- `GET /api/models`
- `GET /api/pi-runs/:runId`: a no-store, read-only snapshot of one active or archived Pi run. Uses the ID from
  the `pi` tool's structured progress/result. Returns `runId`, `status`, `durationMs` when known, bounded `activity`
  and `stderr` when available, and a terminal `result` with confirmed links and review status. No file or path
  parameter is accepted. A bad ID is `400`; an unknown run or missing/unusable result record is `404`. An archive
  with intact result metadata but missing event logs still shows its result.
- `GET /api/pi-runs/:runId/inspect`, `/preview` and `/download` are the chat inspector's private read routes.
  They use the same active-slot or matching-result check and only accept known artifact names from that run or its
  delegate directories. JSON summaries use byte cursors; previews are bounded and downloads stream plain-text
  attachments. Fetch requests require `X-Aipatty-Run-Inspection: 1`; native downloads can also be initiated by a
  same-origin click in chat. Host and Origin are checked and responses are not cached or shared by CORS.
- `POST /api/shutdown` (no body needed): requires the `X-Aipatty-Shutdown: 1` header so ordinary browser forms
  cannot trigger it. No CORS is enabled. Returns `202 { "status": "shutdown-requested" }` before stopping the
  manually started server; it does not wait for cleanup. Returns 409 when a LaunchAgent owns the server.
  The same Host and Origin rules below apply.
- `GET /api/branches`: `{ branches: [{ id, title, role?, parent, model, modelStatus, thinking, busy, cost, latestMessageId }], totalCost }`;
  `latestMessageId` is the newest saved own user or assistant message entry ID, or `null` if none. The list omits
  archived branches, but includes their spend in `totalCost`.
- `POST /api/branches` with `{ title, role? }`: `201` with a blank branch (`parent: null`) using the server defaults.
  Titles are 1–100 characters. Roles use the free-text rules above. Neither title nor role has to be unique.
- `PUT /api/model` and `PUT /api/thinking`: the root's, as below
- `GET /api/conversations/:id` (`root` is the root conversation; `?limit=` and `?before=` page backwards); also
  carries `branch` (with `archived: true` if hidden from the sidebar) and `totalCost`
- `POST /api/conversations/:id/fork` with `{ title, role?, at? }`: a new branch from `:id`'s history through entry `at`
  (default its newest); inherits its current apps but has no role unless specified.
- `POST /api/conversations/:id/archive` (no body): hide a branch from listings and cancel its pending schedules;
  returns `200 { "ok": true }` even if already archived, or `400` for the root. By-ID access and already admitted work are unchanged.
- `PUT /api/conversations/:id/title` with `{ title }` (1 to 100 characters)
- `PUT /api/conversations/:id/role` with `{ role }` (use `""` to clear); returns the updated branch.
- `PUT /api/conversations/:id/model` with `{ modelId, provider? }`; 409 while the branch has active work
- `PUT /api/conversations/:id/thinking` with `{ level }`
- `GET /api/conversations/:id/search?q=&limit=&before=`: `{ matches: [{ entryId, role, label?, sourceBranch?, excerpt }], before }`,
  newest first; pass `before` back for the next page. `role` is the saved model-facing role; prefer `label` for
  display when present. For a peer or routed operator message `sourceBranch` is the exact numeric source. Its
  visible body comes from structured transcript data (`aipatty.peer-input` or `aipatty.operator-route`), not from
  parsing the model-facing text.
- `POST /api/conversations/:id/messages` with `{ content, requestId?, whenBusy?: "followUp" | "steer", attachments? }`.
  `attachments` is an array of staged IDs for this branch. With files, `requestId` is required, `content` can be
  an empty string, and operator commands are rejected before taking effect. The normal `202 { submissionId }`
  acknowledges admission, not placement. Reuse the request ID only to retry the same send. The prefixes
  `aipatty:peer:`, `aipatty:schedule:`, `aipatty:delegation:`, and `aipatty:operator-route:` are reserved; this
  route cannot supply sender metadata. The content
  `/upgrade` starts an [upgrade](#upgrade) instead: `202 { "upgrade": "started" }`, or 409 when the server
  is busy or not a managed install. `/connect`, `/connect <id>` and `/disconnect <id>` return `202 { notice }`
  without a model turn. App mutations are refused with 409 while the branch is busy.
- `POST /api/conversations/:id/route-message` is the browser's private mention admission route. It accepts
  `{ destination, content, requestId, expectedTitle? }`: a numeric destination, plain text, and 32 lowercase hex
  digits as a request ID. The path identifies the source. `expectedTitle` can only reject a changed or ambiguous
  title on that ID; it never finds another recipient. `202 { destination, submissionId }` acknowledges durable
  admission. Matching retries return the original receipt even after a restart; reusing the source's request ID for
  different content, title precondition, or destination is a conflict. No attachments, command dispatch, or sender
  fields are accepted.
- `GET /api/schedules` returns `{ branches }`: each non-archived branch with pending schedules has `id`, `title`,
  `count`, `late`, `messageCount` if any, and `dueAt` if it has a clock schedule. Branches sort by earliest clock
  time, then message-only branches by ID. `GET /api/conversations/:id/schedules` returns `{ jobs }` with pending
  schedules, then recent outcomes. Clock jobs retain `dueAt` (epoch milliseconds), `zone`, `status`, `late` and,
  for series, `recurrence`, `displayTime` and `last`. A held clock slot has `waitingSince`. Message jobs omit
  `dueAt` and have `messages: { kind, count, remaining, waiting }`. Recurring jobs can include `end` (resolved
  `deadline: { at, local, zone, display }` and/or `deliveries`), `delivered`, and `disabled: { at, reason }`.
  While editable, `edit` contains `revision` and, for clock jobs only, the current `local` time.
- `PATCH /api/conversations/:id/schedules/:jobId` takes `{ revision, content?, time?, messages?, end? }`.
  `time` is unchanged: `{ kind: "local", local: "YYYY-MM-DDTHH:mm", zone? }` or `{ kind: "recurring", pattern,
  time, zone?, weekday?, startDate? }`. An unchanged `time` keeps the due instant. A message trigger is
  `{ kind: "after" | "every", count, zone? }`. Use only the existing trigger type. A nonempty
  `end: { deadline?: "YYYY-MM-DDTHH:mm", deliveries?: positiveInteger }` replaces end conditions on a series;
  omitting `end` keeps them, and `end: null` clears them. An unchanged deadline retains its resolved instant and
  zone, even if a different zone was set for future edits. `409` means the revision or state no longer permits
  the edit. `DELETE` on the same URL cancels future runs. There is no creation endpoint: the chat tool
  `schedule_prompt` accepts exactly one of `time` (also supports relative minutes) and `messages`, plus text
  `content` and optional recurring `end`. Limits are 8 KiB of text, 20 pending per branch and 100 total.
- `/api/conversations/:id/attachments` requires `X-Aipatty-Attachment: 1` and does not enable CORS.
  `POST` takes a raw `application/octet-stream` body and `X-Aipatty-Filename` (a percent-encoded UTF-8 label),
  returning `201 { id, name, size }`. `DELETE /attachments/:fileId` discards an unadmitted upload from this
  branch. `GET /attachments/:entryId/:fileId` returns only the file as an attachment and only if that entry
  belongs to the branch's history. No endpoint lists files on disk.
- `POST /api/conversations/:id/abort` (returns once the conversation is idle)
- `WS /api/conversations/:id/stream` sends one `state` frame (the newest 50 entries and the live state), then an
  `update` frame per change: the live state plus any `appended` entries, without the window. An `apps` list is
  included with snapshots and when an app notice arrives. It falls back to a full
  `state` frame if an entry it already sent changes or a slow client misses part of the window. With `?submissionId=`, it also sends one `settled` frame: the
  answer, or the `reason` and `detail` of a failed run. The server pings every 30 s and drops a stream that does
  not answer.

For HTTP and WebSocket requests, `Host` must name `127.0.0.1` or `localhost` at the actual listener port, or the
exact configured Tailscale Serve hostname and port. If present, `Origin` must match the origin for that `Host`
(HTTP on loopback, HTTPS for Serve), except that GETs for the two packaged brand fonts accept `Origin: null`
from sandboxed pages without credentials. The Origin check stops another site from driving the server through the browser. It is
not authentication: any process on the machine can connect, and any tailnet client allowed to reach Serve gets
full access.

## Test

```sh
npm run check
npm test
```

Tests use temporary files, fake credentials and the fake model. The page test drives headless Chrome over the
DevTools protocol; it finds Chrome in the usual places or at `CHROME_PATH`, and is skipped when there is none. In faux mode, a message of the form
`call <tool> <json arguments>` makes the fake model call that tool once, to try the tools by hand.
