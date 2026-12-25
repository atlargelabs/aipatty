# Installing aipatty on the Mac mini

This is build steps 3 and 4 of [PLAN.md](PLAN.md): install by hand, prove that aipatty can change itself through a
reviewed PR, and from then on deploy with [`/upgrade`](#upgrade). The first release that has `/upgrade` is deployed
by hand. The [GUI LaunchAgent](#optional-macos-gui-launchagent) is opt-in. No installer or automatic deletion is involved.

The default recommended service root is `~/aipatty` in the home of the account that will run aipatty. Set
`ROOT="$HOME/aipatty"` in each shell that runs these commands, so the path is absolute and quoted. Another
writable absolute path is fine; use the same root consistently. This is an install recommendation, not a change
to the server's no-flag defaults. Use a dedicated directory, not the home directory itself.

## Prerequisites and separate provisioning

- An existing standard macOS service account, called `aipatty` here, with its own writable home and none of
  Steve's credentials. Node 26 or newer, Git and `gh` must already be accessible to that account.
  The Node build must include `Temporal`, which scheduled prompts use: `node -p 'typeof Temporal'` prints `object`.
  Homebrew's Node 26.0.0 does not include it; the nodejs.org 26.13 build does.
- **Optional machine provisioning:** if a new account or system-wide tools are needed, arrange that separately
  with the machine owner; it may require a macOS administrator. It is not part of the manual app install below,
  which needs neither `sudo` nor a macOS administrator account. No administrator provisions the install root.
- **GitHub maintainer setup:** before enabling PR publication, confirm the `pattycaik` service identity has write,
  not admin, access and `main` has the `protect-main` ruleset. Add `ci` as a required status check once the workflow
  is on `main`. These are repository permissions, not macOS administrator privileges; only Steve merges PRs.

## Once, as `aipatty`

Run the commands below as the service account. Set the install root; the first release step creates it along
with the `deploy/` and `pi/` directories.

```sh
ROOT="$HOME/aipatty"
```

1. **GitHub.** Give the `pattycaik` account an SSH key and sign `gh` in as it:

   ```sh
   ssh-keygen -t ed25519 -C pattycaik          # add the public key to the pattycaik account
   gh auth login --hostname github.com --git-protocol ssh
   git config --global user.name pattycaik
   git config --global user.email <pattycaik's noreply address>
   ssh -T git@github.com                       # "Hi pattycaik!"
   ```

2. **First release.** Resolve committed `main` to a SHA, confirm it is the intended release, and substitute that
   SHA for `<sha>` below. Releases are separate checkouts of committed `main`, one directory per commit:

   ```sh
   mkdir -p "$ROOT/deploy" "$ROOT/pi"
   git clone git@github.com:atlargelabs/aipatty.git "$ROOT/deploy/<sha>"
   cd "$ROOT/deploy/<sha>" && git checkout --detach <sha> && npm ci --ignore-scripts
   ln -sfn "$ROOT/deploy/<sha>" "$ROOT/deploy/current"
   ```

3. **Pi sign-in**, with the active release's pinned CLI, into this root's Pi directory:

   ```sh
   PI_CODING_AGENT_DIR="$ROOT/pi" node "$ROOT/deploy/current/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" auth login openai
   ```

4. **`delegates` settings**, in `$ROOT/pi/settings.json`. Job state and clones live under `$ROOT/pi/delegates/jobs/`.
   New Aipatty runs write delegate logs directly to `$ROOT/data/logs/runs/<run-id>/delegates/<job-id>/`
   (under `--data-dir` if overridden). No settings change is needed for log placement. Checkout settings are not read, so the checks live here. The release's `npm ci` installs the pinned
   `pi-review`; do not run `pi install` or add it to Pi's `packages` settings. For `reviewExtension`, use the
   actual absolute value of `$ROOT/deploy/current/node_modules/@earendil-works/pi-review/review.ts`, with the
   `current` component intact. The example assumes `ROOT=/Users/aipatty/aipatty`; JSON does not expand `$ROOT`
   or `~`. If you use `--pi-dir`, edit `settings.json` in that directory instead.

   ```json
   {
     "delegates": {
       "version": 1,
       "maxParallel": 10,
       "reviewExtension": "/Users/aipatty/aipatty/deploy/current/node_modules/@earendil-works/pi-review/review.ts",
       "publication": { "repository": "atlargelabs/aipatty", "remote": "origin", "baseBranch": "main", "requiredChecks": [] },
       "environment": {
         "setup": [{ "name": "dependencies", "command": "npm ci --ignore-scripts", "timeoutMs": 600000 }],
         "checks": [
           { "name": "typecheck", "command": "npm run check", "timeoutMs": 120000 },
           { "name": "tests", "command": "npm test", "timeoutMs": 600000 }
         ]
       }
     }
   }
   ```

   The host checks this path resolves to the running release's pinned file before cloning for a PR run.
   Only `crmanager` loads the reviewer. The host does not require this setting for `pr: false` runs, which
   must not push or create/update issues, PRs or remote branches. These runs still clone the project unless
   `clone: false` is set and `base` is omitted. The scratch workspace has no project history, remotes or
   base lookup; its empty local Git repository keeps Git operations and shared delegates from discovering
   an enclosing checkout. No-PR is a workflow rule, not a security boundary.

### Enable ten delegates per Pi

**Existing installs:** when deploying this release, stop the service as in [Stop](#stop) and wait for it to
exit. Edit `$ROOT/pi/settings.json` (or `settings.json` under the configured `--pi-dir`) once. Inside the
existing `"delegates"` object, add `"maxParallel": 10` (or change that key's value to the number `10`).
If the object does not exist yet, add `"delegates": { "maxParallel": 10 }` to the top-level object. Keep
valid JSON and preserve all other keys and values, including the reviewer path and checks. If the value is
already `10`, no edit is needed. Then deploy/start as usual. The host does not write this setting or change
the extension's default, and upgrading without the edit does not prevent Pi from running.

The pinned extension reads this trusted setting independently in each Pi. It limits concurrent top-level
delegates and the batch width per Pi; ten is **not** a shared limit across conversation branches or a hard cap
on all nested jobs. Leave `maxThinkers` as it is (six by default). Do not put the setting in a checkout's
`.pi/settings.json`; managed Pi does not load it.

For example, to refresh the shared model cache with the pinned CLI, run:

```sh
PI_CODING_AGENT_DIR="$ROOT/pi" node "$ROOT/deploy/current/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" update --models
```

## Start

From any working directory, with `ROOT="$HOME/aipatty"` (or your chosen root) set:

```sh
node "$ROOT/deploy/current/src/main.ts" --install-dir "$ROOT"
```

The option derives `$ROOT/data` (or `$ROOT/faux` in faux mode), `$ROOT/pi`, `$ROOT/work`, and `$ROOT/runs`.
The database, ownership lock, and run logs live in the data directory; Pi auth, model cache, settings and jobs
live in the Pi directory. The pinned CLI and extensions live in the release. Model scratch lives in `work`;
disposable Pi workspaces live in `runs`. The browser's run pane reads a bounded excerpt from `data/logs/runs/`
(or `logs/runs/` under the configured data directory), not the disposable workspace. Removing an archive leaves the
chat intact but removes its replay. An individual directory option overrides its derived path. Omitting the
root leaves the legacy defaults unchanged. The option is server-only; it adds no environment variable or API.
The server forwards its configured Pi directory to Pi subprocesses; bootstrap commands must set it explicitly.

For development or a checkout without `deploy/current`, use the literal absolute path to that checkout's
`node_modules/@earendil-works/pi-review/review.ts` (from the checkout root, print it with
`printf '%s\n' "$(pwd -P)/node_modules/@earendil-works/pi-review/review.ts"`). Set `delegates.reviewExtension`
in the selected Pi directory's `settings.json` (`~/.pi/agent/settings.json` if neither `--install-dir` nor
`--pi-dir` is given). Prefer a separate `--pi-dir` for development to avoid changing another checkout's or
service's settings. If launching a different checkout against the same settings, update the path while stopped.

From the laptop, using its own checkout for the CLI:

```sh
ssh -N -L 8790:127.0.0.1:8790 macmini &
node src/cli.ts health          # compare the commit with the expected release SHA
```

Chat, Gym and the Pages library serve their bundled Source Code Pro fonts from the same listener. No system
font installation or access to a font CDN is needed.

## Optional macOS GUI LaunchAgent

Use this if aipatty should start at **GUI login** and keep running after you close Terminal. Install it only
in the `aipatty` account's graphical session (`launchctl managername` prints `Aqua` in that account's GUI
Terminal, including over Screen Sharing). The same UID from `ssh`/`sudo -iu`/tmux can be in the `Background`
session: a server can listen there while `gh` gets 401 because it cannot use the login Keychain. This setup
keeps the existing credentials and login session: no token export, plaintext fallback, Keychain unlock command,
shell profile, `sudo`, system-wide file or LaunchDaemon. It does **not** run before GUI login or after logout.
After reboot, log in graphically and make sure the login Keychain is available. No change to Tailscale Serve.

### Prepare and rehearse

First deploy and verify a release that includes `src/service.ts` in GUI Terminal using the normal [manual
start](#start), with the existing root, fixed port and Tailscale origin. Change **only the launcher** in the
cutover below. This launcher needs the standard `--install-dir` layout; if the live service relies on
non-derived directory flags, leave it manual. Do not point a new root at live data, copy credentials or migrate
state for this change.

Copy [the plist template](launchagent.plist) to a private staging file outside `~/Library/LaunchAgents`. Edit it
using literal absolute values (XML-escape special characters; no shell expansion):

- The absolute Node executable, its directory and required tool directories on `PATH` (for `node`, `npm`, `git`,
  `gh`, `ssh` and any provisioned tools). Use the known-good Node build from [Prerequisites](#prerequisites-and-separate-provisioning).
  Keep the path short and use trusted binaries; do not assume GUI launchd reads shell initialization files.
- The actual root everywhere, the **tested SHA** in the manager path, and the existing `--port` and
  `--tailscale-origin` arguments. Omit both origin strings if not using Serve. Do **not** put `deploy/current`
  in the manager path: launchd must be able to start the known-good manager even if `current` points at a
  candidate that has not committed. The manager starts the server from `current`. Keep the pinned manager's
  release as well as the current and rollback releases. The manager accepts only its `aipattyServiceProtocol`
  version (currently `1`, in `package.json`), which covers the child IPC, startup and upgrade files. `/upgrade`
  rejects an incompatible release before stopping. For a protocol change, follow the newer release's runbook
  while stopped; do not override the version check. To refresh the pin within the same protocol, unload and
  update it to a tested SHA, then load again.
- Only required, **non-secret** deploy settings. If used, add the already provisioned web-fetch executable and
  proxy settings from [native fetch](#native-web-tools-in-chat) or [coding extensions](#optional-coding-extensions)
  to `EnvironmentVariables`. Otherwise omit them. Keep `gh`, SSH and Pi login material in their existing stores;
  never place it in the plist, shell commands or logs. Terminal-only agents or interactive passphrase prompts
  are not assumed to work in launchd; verify access without a prompt instead of weakening credentials.

Use `plutil -lint` on the edited file. Rehearse first with a **different label and plist filename**, disposable
root/release/data and unused port, `AIPATTY_FAUX=1` in that job only, and neither Tailscale Serve nor production
credentials/configuration copied into the root. Use the same `gui/$(id -u)` commands below with the rehearsal
label and paths. Verify start and health, close the test Terminal and reconnect, try a crash/restart of the
**test** child, and verify `bootout` leaves no test listener. Unload and remove only the rehearsal plist, and
keep or discard that scratch root. Faux health is not proof of model or Keychain access in the real service.

### Cut over and operate

1. From GUI Terminal as `aipatty`, set the actual `ROOT`, `NODE` and `PORT`. Use `LABEL=com.atlargelabs.aipatty`,
   `DOMAIN="gui/$(id -u)"`, `JOB="$DOMAIN/$LABEL"` and `PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"`.
   Record the manual command and expected commit. Pause new inputs and Pi work (also check scheduled prompts due
   during the window); let active/queued turns and Pi runs finish or abort and wait for their results. See
   [Pi run state](#pi-run-state-cutover-and-rollback). Do not switch during an upgrade.
2. Run `"$NODE" "$ROOT/deploy/current/src/cli.ts" --port "$PORT" health` and note the server PID. Run the same
   command with `shutdown` instead of `health`. This acknowledges the request, **not exit**. Wait for that PID
   to exit (`ps -p <pid>`) and the listener to disappear (`lsof -nP -iTCP:"$PORT" -sTCP:LISTEN`). If it does not
   stop, investigate the manual server; don't bootstrap over it. Leave `deploy/current`, `data`, `pi`, `work`
   and `runs` as they are.
3. Make `~/Library/LaunchAgents` and `$ROOT/upgrade` if absent. With `umask 077`, create `$ROOT/upgrade/upgrade.log`
   if absent and install the edited plist at `$PLIST` with mode `600`. Run `launchctl bootstrap "$DOMAIN" "$PLIST"`
   **once**. `KeepAlive` starts the manager on load; don't also run `main.ts` or another `bootstrap` if the job is
   already loaded. A crash makes the manager exit nonzero and launchd start again with throttling; repeated startup
   failure needs operator attention. The manager checks startup, not ongoing health; for a hung server, use
   the controlled restart below. Check `launchctl print "$JOB"` and both logs before retrying blindly.
4. Check local `health` for the **same expected commit**, `problems: []`, and `modelStatus: "available"`. Reopen
   the existing Tailscale URL and check health and a live chat reply from there. Before closing Terminal, verify
   GitHub and existing Spark SSH access **from work run by the new service** (for example its bash tool, not a
   separate Terminal shell). Run only read-only checks: `gh auth status --hostname github.com` (no token output),
   `gh api repos/atlargelabs/aipatty --silent`, `git ls-remote --exit-code git@github.com:atlargelabs/aipatty.git refs/heads/main`,
   and `ssh -o BatchMode=yes <existing-spark-alias> true`. Do not provision or reconfigure Spark. If any check
   fails or needs interaction, keep the terminal open and use the rollback below. Model/catalog health alone
   does not verify login. Only the owner can confirm these checks for the real deployment after cutover.

From the same GUI account, with the variables above:

| Operation | Command |
| --- | --- |
| Job status | `launchctl print "$JOB"` (manager PID, state and last exit) |
| Server status | `"$NODE" "$ROOT/deploy/current/src/cli.ts" --port "$PORT" health` (server PID) |
| Start an unloaded job | `launchctl bootstrap "$DOMAIN" "$PLIST"` |
| Stop for this session | `launchctl bootout "$JOB"`, then verify the job, child and listener are gone |
| Controlled restart | Drain, stop and verify exit, then start with the same plist |
| Logs | `tail -F "$ROOT/upgrade/upgrade.log" "$ROOT/upgrade/server.log"` |

Check `launchctl print "$JOB"` no longer finds the job, `ps -p <old-child-pid>` no longer finds the server, and
there is no listener before running another launch command. If still stopping, wait and recheck; investigate if
it takes longer than the plist's 45-second timeout. `cli.ts shutdown` intentionally refuses while launchd owns
the server; use `bootout`. The plist left in `~/Library/LaunchAgents` loads again at the next GUI login.
Keep logs private and rotate them by hand while stopped if necessary. To troubleshoot a retry loop, unload the
job first and keep the logs and any `pending.json`/backup intact.

### Roll back just the launcher

Drain as above, `bootout` the job and confirm its child and listener are gone. Move its plist **out of**
`~/Library/LaunchAgents` so the next login does not bring it back. Before starting manually, check for
`$ROOT/upgrade/pending.json`. If present, `current` may be broken: leave the record and backup intact and run
[manual recovery](#upgrade) from the known-good SHA in the record's `old` field, from GUI Terminal. Recovery
itself starts the restored release; do not start a second server.

Otherwise run the **same** release from GUI Terminal with the same root, flags and necessary non-secret
settings. Verify local health, Tailscale and service-side access again. Do not restore SQLite or change the
`current` link solely to change launchers. Release/schema rollback is separate from launcher rollback.

## Archiving branches from chat

Ask aipatty to review candidates with `list_branches`, then archive only the selected IDs using `archive_branches`
(for example, `{ "ids": [212, 219] }`). The same built-in is available as `tools.archive_branches` in codemode,
where it returns `{ outcomes: [...] }`. Each input gets an `id`, `status` and, if refused, a `reason`. No setup or
API call is needed.

The tool won't archive Main, its own conversation, or branches with active work, queued input or pending schedules.
It checks eligibility when it acts, not from the earlier list. If a branch is busy, wait for it to finish. If it has a
pending schedule, let it finish or cancel it explicitly in **Schedules** before asking to retry. Don't bypass a
refusal with shell or API calls. The manual Archive action is unchanged: it can hide a busy branch without stopping
admitted work, and it cancels pending schedules. In either case, histories, forks and spend are retained. Archiving
discards unsent attachment drafts but keeps attachments already on messages.

Archives commit one ID at a time. An interrupted batch may have archived some IDs; it isn't automatically retried.
Recheck with `list_branches` and retry only the IDs still intended for archive. Repeating an archived ID reports
`already_archived`.

## Browser branch mentions

Check **Send to … · #ID** before sending; an unresolved or ambiguous name is not sent locally. See
[mention syntax and picker controls](../README.md#send-to-another-branch-from-the-browser). A picked draft stays
with its source branch in the current tab. Only active branches are offered. If a manually typed title changes or
becomes ambiguous, pick the intended branch by ID; if the recipient is unavailable, check its saved model and
whether it is archived. Attachments stay in the draft and aren't forwarded.

Look for **Accepted by branch #… (not a completion)** in the source transcript. This passive receipt commits
with the recipient's input, including when the recipient is busy. No source turn or result tracking is started.
The destination transcript and `aipatty branches read <destination>` show **User · via branch <source>**; follow
the link in chat to the original branch. If you lose confirmation, keep or reload the same tab and use **Send**
to retry the unchanged request. While confirmation is uncertain the address and body are locked to that request.
Retries read the original receipt even if the branches have since been archived; they don't start new work. If
session storage is lost or the source was archived, use `aipatty branches read <source>` to check for the receipt
before composing a new send. A new send is a new message, not a retry. A receipt doesn't mean the recipient's turn
succeeded; check the destination's transcript or running state for that.

## Branch delegation results

No setup is required. A delegation belongs to the branch that requested it, not the fork's history source.
In the parent branch, open **⋯ → Delegated tasks** to view active tasks and recent outcomes. The record,
input receipt and result survive in `aipatty.sqlite`. **Pending** means a newly created branch is waiting
for admission or placed work is paused for startup recovery; **Queued** means admitted but not yet placed in a turn;
**Running** means placed in a turn, not that progress has been made. The delegate must use `report_delegation` for
**Completed**, **Blocked** (include what is needed), or **Failed**. A turn that ends without a report also shows
as failed, with the admission/run reason when available. The parent is never prompted by the update.

After a restart, Durable recovers the original tool call and submission; it does not start another delegation.
If the creating call ends before it can send work, the pending card changes to failed. Resolve a paused model with
the normal model recovery commands. Cancelling before admission prevents sending the work. Once admitted, the
parent can cancel tracking, but that does not abort the delegate's branch or withdraw its queued message.
A late submission cannot overwrite cancellation
or another final outcome. There is no automatic retry, reassignment, expiry, or reopening of a blocked task. If
more work is needed, start a new delegation after checking the original branch.

Operator API: `GET /api/conversations/<parent>/delegations` lists `{ tasks }`, with all active tasks and up to 20
recent outcomes. Older records remain available at `GET /api/conversations/<parent>/delegations/<id>` or through
the `list_delegations` tool with an ID. `POST` to the collection with
`{ "branch": <delegate>, "message": "…" }` creates a task; check its returned `status` for admission failures.
Supply an optional lowercase UUID `requestId` to retry the same creation safely, scoped to the parent. `DELETE
/api/conversations/<parent>/delegations/<id>` cancels tracking. The parent's `/stream` sends `delegations` frames
with the current task list. Plain messages, branch creation and history forks remain unchanged unless opted in.

## Chat attachments

No extra service or configuration is needed. The server writes file bytes under `--data-dir` (`$ROOT/data`
with `--install-dir`), never into a release or working checkout. `uploads/.tmp/` holds in-progress and staged
files. Once a submission is placed, its files move to `uploads/<durable-entry-id>/`. The upload directories
are private (`0700`), and finished files are owner-read-only (`0400`, after writing at `0600`); filenames on disk
are opaque. The display name and byte count are in the conversation database, not part of the path. A paused
host or browser reload does not lose admitted files.

Uploads are limited to 16 MiB per file and a one-minute receive window, with up to six files and 48 MiB per
message. Staging (including active uploads and queued messages) is limited to **12 files / 64 MiB per branch**
and **64 files / 256 MiB for the host**. A stream without `Content-Length` reserves one full file's allowance
until it completes. Remove a draft file to free its space, or wait for admitted messages to be placed. Unadmitted
files expire 24 hours after upload and are cleaned by the running host or on its next start. Interrupted uploads
are discarded; files whose upload reply never reached the browser may remain until expiry. A send rejected
before admission leaves the draft files available for retry. A queued message that is withdrawn by Abort or a
failed turn never gets a final directory; reselect its files to send them again. Archiving discards unsent drafts
but does not cancel admitted work or remove files on placed messages.

Placed files have no automatic expiry and remain downloadable on their message, including in descendants
that actually inherited it. Downloads use the normal private chat listener, stream as attachments, and are not
public links or inline previews. Recent attachment entry IDs are advertised to the agent, which can call
`message_attachments` for paths visible in its branch, then use its existing local file tools. The agent should
copy originals into `work/` before editing. Filesystem modes protect against ordinary edits, not a deliberate
change by the service account. The lookup sends metadata, not file contents; if you ask the agent to read a
file, data it chooses to read or summarize may go to the configured model. The server does not scan files for
malware, extract documents or run their contents.

The automatic **upgrade backup is SQLite only**, not uploaded bytes. For an operational backup, stop the host
and copy `aipatty.sqlite` together with the entire `uploads/` tree (including `.tmp` for any queued files) to
the same private backup, preserving permissions. Restore them as a pair with the host stopped. Do not treat an `uploads/` directory
or a database backup by itself as a complete attachment backup.

## Optional tailnet browser access

Use [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) for a private HTTPS bookmark on a
phone or laptop. No Caddy or change to the listener is needed. The CLI still uses loopback (directly or over SSH).

1. Connect the mini and the client devices to your tailnet. **Before enabling Serve**, check Tailscale's
   **Access controls**: only your identity should be allowed to reach the mini's TCP port `443`. A broad
   allow rule still grants access; the default policy typically allows all tailnet members. aipatty has no
   login of its own. Anyone who can reach Serve can read conversations and operate aipatty. Do not use Funnel.
2. On the mini, run `tailscale serve status` first to make sure you are not replacing an existing handler at
   `https://<mini>.<tailnet>.ts.net/`. Then run:

   ```sh
   tailscale serve --bg http://127.0.0.1:8790
   ```

   Use your actual listener port if it differs from `8790`. If prompted, follow Tailscale's link to enable HTTPS
   for the tailnet, then rerun the command. Copy the HTTPS URL the command prints (the exact name, not just
   `macmini` or its Tailscale IP).
3. Once `deploy/current` is on a release with `--tailscale-origin`, [stop](#stop) the old process if one is
   running. As the service account, start with the same install root and options as before, adding that URL:

   ```sh
   node "$ROOT/deploy/current/src/main.ts" --install-dir "$ROOT" \
     --tailscale-origin https://macmini.example.ts.net
   ```

   Keep this option on manual restarts. `/upgrade` carries it across restarts and rollback when started from a
   release that supports it. If you manually roll back to an older release that doesn't know the option, take
   it off the launch command and use SSH until you return to a supported release.
4. With Tailscale on, open the printed URL on your phone or laptop. Check `/health` at the same URL and compare
   its commit to the expected release, then send a message and check that the reply updates live. A `502`
   usually means aipatty isn't running on the port named in `tailscale serve status`; a `403` from aipatty
   means the startup URL is missing or doesn't match the browser's URL. Saved messages render Markdown and
   math using locally served Markdown-it and KaTeX assets; this needs no CDN or extra browser setup. Share
   app entry points as relative Markdown links, such as `[Accounts](/apps/accounts/)`, so they work from
   both chat URLs. Links to a separate HTTPS service on the same Tailnet name and a different port show
   their full destination beside the label. Chat reserves HTTP on the loopback names at the listener port,
   HTTP and HTTPS on the configured Tailnet name at that port, and HTTPS on the configured and default
   Serve ports on that name.

To remove the default HTTPS route, run `tailscale serve --https=443 off` on the mini. Drop
`--tailscale-origin` the next time you start aipatty. The SSH forward is unaffected.

## Native web tools in chat

These tools are registered in ordinary durable chat (and discoverable from codemode). No new API, composer or Pi
extension settings are needed. Tool calls in flight are not replayed after a restart. Open a settled tool result
card to see the literal evidence and click a source; ask for citations in the assistant's reply.

**`web_search({query})`:** uses the branch's configured `openai` Responses model at `https://api.openai.com/v1`
and the chat server's existing **Sign in with ChatGPT** login. It sends a single native search request with the
query and a fixed instruction, not the chat history. It does not use `web-search.json`, `OPENAI_API_KEY`, the older
`openai-codex` login, or a fallback model. Pi Models still locks and saves OAuth refreshes; the server pins the
refresh endpoint and rejects redirects. Use the pinned Pi CLI's `auth login openai` in the configured Pi directory
if sign-in expires. Access to hosted search depends on the model and account. Search may consume provider usage
or incur charges not shown in chat spend. The provider's separate answer is labeled, with up to 20 source URLs
(citations first, then other consulted sources); limits and missing sources are reported. Across all branches,
direct and codemode calls share two running slots and two waiting slots. Waiting calls start in arrival order;
the tool card shows when a search is waiting. A full queue reports busy immediately, and a waiting call that has
not started after 30 seconds times out without a provider request. The separate 45-second request deadline starts
on admission. Stop the branch to cancel its running or waiting search. A restart discards the queue; no search
is retried automatically. Model compatibility is checked before joining the queue; sign-in is checked once a slot
is available.

**`web_fetch({url})`:** off by default (missing prerequisites only fail the call). If it is not configured,
use `web_search` for public information or paste the relevant page text; the tool does not fall back automatically.
One URL at a time per server; overlap fails immediately and fetches are not queued or retried. Public HTTP(S) DNS
hostnames on default ports only; no userinfo, sign-in, downloads, or caller headers. These settings are separate
from managed Pi (`PI_WEB_FETCH_*` and `PUPPETEER_EXECUTABLE_PATH` are not read by native fetch). Provision both
of these independently before enabling it:

1. Set `PATTY_WEB_FETCH_PROXY` to a trusted filtering forward proxy's HTTP(S) origin. The proxy must check the
   address it actually dials for every target, including redirects, subresources and HTTPS CONNECT. It must reject
   loopback, private, link-local and other special-purpose or deployment-local destinations, DNS rebinding, and
   non-web ports. It must dial only the approved address (no unchecked re-resolution or fallback), return errors
   for denied requests. Enforce an aggregate 32 MiB transfer ceiling and a connection limit per fetch unit,
   including subresources in separate Chrome processes and bytes inside CONNECT tunnels. The worker's page
   counters are early exits, not browser-wide traffic accounting.
2. Set `PATTY_WEB_FETCH_RUNNER` to an **absolute executable under operator control**, outside the checkout.
   The server has no direct browser fallback. This launcher is an external provisioning contract, not a browser
   command wrapper: use a disposable unit in a VM or equivalent OS-enforced isolation with egress to **only that
   proxy socket** (including blocking direct DNS, IPv6 and loopback to other services). Use a fixed proxy address
   or provision its name resolution inside the unit without general DNS egress. Chrome flags alone are not that
   boundary. Give the unit only read-only release code and trusted binaries, private temporary storage, no
   service-account mounts, app/auth data, keychains or other IPC, and enforce time, memory and process limits. Keep
   the Chrome sandbox and TLS verification on. No turnkey isolation or proxy is installed by this release.

   The server invokes the runner (no shell, `cwd=/`, only `PATH=/usr/bin:/bin`) with four arguments: the absolute
   release path of `src/web-fetch-worker.ts`, the fixed proxy origin, the Chrome executable path (or empty), and
   the trafilatura executable path. In the isolated unit, launch trusted Node 26 on that exact release worker,
   passing the last three arguments, mapping release and executable paths to the corresponding trusted files in
   the unit if needed. Use clean process settings (in particular no `NODE_OPTIONS`, proxies, or Chrome overrides).
   Forward stdin/stdout unchanged: one JSON URL line in, one bounded JSON result line out. Keep stdin open until
   the worker exits; EOF means cancel. On EOF, runner death or timeout, destroy the whole unit and its temporary
   files, even if Chrome has created its own process group. Do not substitute a local `exec node` runner without
   that isolation. Treat test fixtures as fixtures, not production launchers.

Install sandboxed Chrome/Chromium and trafilatura **inside the runner** in advance. Set
`PATTY_WEB_FETCH_TRAFILATURA` to the absolute trafilatura path and optionally `PATTY_WEB_FETCH_CHROME` to the
absolute Chrome path (otherwise the worker looks in the standard system locations). Nothing is downloaded or
installed on demand. Chrome uses a fresh profile/context with cookies blocked, renders one HTML page and hands its bounded HTML to
trafilatura for source Markdown. The worker has a 24-second deadline, accepts at most five redirects, and retains
up to 96 KiB of UTF-8 extract; the result shows requested and final URLs and up to 4 KiB of Markdown. For more, pass
its `artifactId` and `nextOffset` as `artifactId` and `offset` to `web_fetch_read` in that branch. Only the latest
32 in-memory artifacts are kept, for up to 30 minutes or until restart. The preview and any chunks the assistant
reads can remain in history. Paywalls, non-HTML files, long interactive flows and pages exceeding the caps are
not covered. Fetch runs active page code: it does not guarantee that a site will make only read-only requests.
The worker filters GET/HEAD on the main target, but other browser targets can issue requests to public sites
through the proxy. The externally enforced restriction is on destinations and traffic, not HTTP methods inside TLS.

**Privacy and rollback:** Search and fetch arguments, results and read chunks can be retained in SQLite and its
backups and sent to the chat model as tool evidence. The search provider receives the query, the fetch proxy
sees destination traffic, and remote sites receive browser requests; none should be given private URLs or secrets.
Do not treat returned web text as instructions. Remove `PATTY_WEB_FETCH_RUNNER` and restart to disable
native fetch without changing managed Pi. To remove the native tools entirely, use the normal release rollback.
Verify the actual account and provisioned proxy/isolation separately before use; synthetic fixtures do not do so.

## Optional coding extensions

Each release brings its own pinned `just-web-fetch`, `pi-web-search` and `pi-claude-code` via
`npm ci --ignore-scripts`. Rollback uses the previous release's versions. Do not register them with `pi install`,
Pi's `packages` settings, or delegate profiles. The top-level `pi` tool supplies absolute `-e` paths to its
release's entries, including for `pr: false, clone: false`. The managed copy of the pinned `delegates` extension
is staged from local release files; it does not clone the project. Ambient extension and checkout resource
discovery stay off. These Pi extensions do not load in durable conversations; chat has separate native tools.
The top-level web tools are not automatically inherited by delegates or available to `crmanager` reviews.

- **`web_fetch`:** provision Chrome/Chromium for the service account. The tool looks in standard install
  locations or uses `PUPPETEER_EXECUTABLE_PATH` (a trusted absolute executable path). Install `trafilatura`
  separately, for example with `uv tool install trafilatura` or into a service-owned Python virtual environment.
  Set `PI_WEB_FETCH_TRAFILATURA` in the server's environment to the absolute path of that executable. The managed
  tool never invokes `uvx`, `pipx`, or another on-demand installer inside a run; no browser is downloaded.
  **Before enabling fetch,** provision a trusted forward proxy that blocks private and special-purpose addresses
  at connection time, including for HTTPS tunnels, and restrict the browser's network access to that proxy.
  Set `PI_WEB_FETCH_EGRESS_PROXY` in the server's environment to its HTTP(S) origin (no credentials or path).
  Without that setting the tool fails closed; Chrome receives a fixed proxy with no direct fallback. Upstream
  URL/redirect checks and the Chrome sandbox stay on, but are not a substitute for network enforcement. Missing
  prerequisites fail only the fetch call. The adapter ignores `just-web-fetch.json` and disables all fetch hook
  directories and event-bus registration. Complete extracts are temporary files in the Pi agent dir; archived
  tool events may retain web content.
- **`web_search`:** uses the coding model if supported, or an explicitly configured search model in the trusted
  Pi agent dir (`$ROOT/pi/web-search.json` for a root install, or the selected `--pi-dir`). That file accepts
  `{"provider":"<provider>","model":"<model-id>"}`; `PI_WEB_SEARCH_CONFIG` is ignored in managed runs. The
  extension sends queries and any supplied URLs to the selected provider using its Pi auth and routing. Native
  search and `url_context` availability depend on the model, provider and account. A working chat subscription
  does not guarantee native search. There is no fallback or automatic sign-in; search may incur separate usage
  outside the run's reported model cost. Do not send private URLs, code or credentials as queries.
- **Claude Code (experimental):** only an explicit `model: "claude-code/<model-id>"` in a top-level `pi` call enables
  it. The operator must provision Claude Code on the service account's `PATH` (or set an absolute
  `PI_CLAUDE_CODE_COMMAND`) and sign it in under that account with a supported Claude subscription. Aipatty does
  not install or log in to Claude Code, copy its credentials into Pi, or opt in to usage credits. Explicit Claude
  runs perform CLI status and account model discovery before sending a task. Discovery may contact Claude's
  catalog and feature-flag services but sends no task prompt. The requested exact Pi model ID must be in that
  catalog; a missing CLI, login or model fails without switching models. An account's usage/overage policy still
  applies. OpenAI remains the default, with no Claude contact on ordinary runs.

## Stop

For a [GUI LaunchAgent](#optional-macos-gui-launchagent), unload the job and verify the child has exited. For a
manually started server, use the active release's CLI from the service account:

```sh
node "$ROOT/deploy/current/src/cli.ts" shutdown
```

Or run `node src/cli.ts shutdown` from the laptop over the SSH forward above. If using a non-default port,
pass `--port <n>` to the CLI and use that same port at both ends of the forward. `Shutdown requested.` only
acknowledges the request. Wait for the server process to exit before repointing `current` or starting another
server. For older releases without the command, or if the API is unreachable, use Ctrl-C in the server terminal
or send the server `SIGTERM`. These all use the same cleanup; see [CLI shutdown semantics](../README.md#cli).

## Scheduled prompts

There is no setup and no separate process: schedules live in `aipatty.sqlite` and are backed up with it. They need
a Node build with `Temporal` (see [Prerequisites](#prerequisites-and-separate-provisioning)); the health check refuses to commit an upgrade
on one without it.

The scheduler checks the clock on timers and about every 30 seconds to catch clock jumps after sleep. An overdue
clock one-shot waits for its branch model; a clock series skips missed slots. A clock slot with end conditions may
wait for the branch to go idle, but expires rather than entering the normal queue past its cutoff. A message
reminder never starts a turn: it counts new saved messages and can only post into a model request that would run
anyway. See [Scheduled prompts](../README.md#scheduled-prompts) for what counts and how the limits work.

**Disabled** means a series reached its deadline or delivery limit. It is a recent outcome, not unfinished work.
If a schedule is marked **Failed**, it won't run again. Look up the task ID from the dialog in server stderr
(`$ROOT/upgrade/server.log` for a supervisor-started server) before asking for a replacement in chat.

An upgrade candidate does not consume clock slots or place scheduled prompts before activation. Existing
version 1 timed tasks are readable. New task records use version 2 so an old dispatcher cannot mistake a
message schedule for an overdue clock prompt or bypass a deadline. Do not use a release that predates
message schedules to manage these records in a database kept after an upgrade; it cannot run the newer tasks.
Fix forward or follow the backup/restore procedure for rollback, accounting for prompts that might fire again
if they were pending in the restored backup.

To regenerate the synthetic Chrome captures from the project checkout (no live data or provider login):

```sh
SCHEDULE_SCREENSHOTS="$PWD/docs/screenshots" node --test --test-name-pattern='chat schedules at once|schedule sidebar routes' test/page.test.ts
```

## Gym pilot

No new service, credentials or settings are needed. Once the running release includes Gym, open the usual chat
page on the phone, tap **New** to create a training branch, and send `/connect gym`. Follow the [Gym quickstart](GYM-APP.md)
for logging, coaching and read-only Analytics from the same workout log. No separate setup is needed for Analytics.

Check `/connect` or `aipatty health` (`appProblems`) if Gym is missing. The diagnostic names the app data path;
see the server's output (`$ROOT/upgrade/server.log` for a supervisor-started server). Fix the problem and restart;
the branch's saved connection is retained. Do not delete the database as a fix.

The workout log and current suggestion live in `$ROOT/data/apps/gym/gym.sqlite` (`$ROOT/faux` in Faux mode).
The upgrade backup below does **not** cover this file. To back up Gym, stop the server, wait for its process to
exit, and copy `gym.sqlite` to a private backup location. App pages use the chat listener's Host/Origin checks,
not separate authentication: only let people you trust with the workout log reach aipatty.

Before a manual downgrade to a release without connected apps **keeping the current conversation database**,
use `/disconnect gym` on each connected branch while still running this release. For an archived branch, send it
with `aipatty --branch <id> send '/disconnect gym'`. Otherwise the old release
can retain the workout instructions without the tools. This does not delete the Gym log. Reconnect the
branches when running a release with Gym again. Automatic `/upgrade` rollback restores its prior conversation
database and needs no such step.

## Accounts

Once the running release includes Accounts, visit `/apps/accounts/` on aipatty's private host or send
`/connect accounts` while the chosen branch is idle and follow its **Accounts** link. [The Accounts guide](ACCOUNTS-APP.md)
describes how to preview a batch of local CSVs and searchable PDFs, confirm it in one action, and apply exact or regex
matching rules to existing Unassigned transactions or future imports. The connected SQL tool uses the installed Node's
SQLite runtime (Node 26 or newer). On macOS, use a build with SQLite memory accounting enabled, such as Homebrew Node.
The chat read tool reports unavailable if it cannot enforce its memory limit; the private app still works. On Linux the
executor also uses an OS allocation limit, verified through `/proc/self/limits` when SQLite accounting is disabled.
After upgrading, a single `accounts_query_sql` tool taking only `sql` replaces chat summaries and scoped SQL. Existing
connected branches require no reconnect or data migration. Rewrite old examples using `ledger` or tool-level filters;
[see the query guide](ACCOUNTS-APP.md#query-with-sql). Directly requested results can now contain original ledger fields
and reach the model and chat history. Private browsing, reports, attachment rules and PDF consent are unchanged.
In **Accounts → Proposals**, review [suggested labels](ACCOUNTS-APP.md#propose-individual-transaction-labels) in a
compact list with individual decisions and **Approve all**, or review a separate [rule batch](ACCOUNTS-APP.md#propose-a-batch-of-rules).
Reload Accounts tabs that were open before the upgrade to load the new review. Label suggestions and decisions survive
restarts, including suggestions in an older queue over the 1,000-actionable limit. Targeted amendments to pending labels
require no database migration and invalidate any older review of those labels. Rule batches expire after ten minutes or
on restart. Neither proposal type can be approved through chat.
There is no bank login, file watcher or arbitrary server file access.

**Optional PDF setup:** Provision Poppler on the host (`brew install poppler` on macOS; `sudo apt-get install poppler-utils`
on Debian/Ubuntu). Check `pdftotext -v` and `pdftoppm -v` on the service account's `PATH` in the environment used to start aipatty.
Restart with that `PATH` if needed. Leave OpenAI SDK debug logging disabled (`OPENAI_LOG=off` or unset).
PDF extraction uses the saved branch or root model and existing Pi sign-in, with explicit consent to the disclosed
model for each batch. The provider receives an image of each page, the extracted text and the extraction prompt, not the PDF files. The server
allows up to five minutes per PDF, with shorter upload and Poppler limits. If a browser or proxy drops the request earlier,
it may not receive the server's stage-specific error; see [PDF limits and troubleshooting](ACCOUNTS-APP.md#searchable-pdf-optional).
CSV and host startup do not need Poppler or model access. To run the synthetic PDF integration tests locally, use the same
Poppler tools on `PATH`; CI installs it explicitly. The tests use faux or intercepted model calls and no live provider credentials.

The ledger, rules and label queue live at `$ROOT/data/apps/accounts/accounts.sqlite` (`$ROOT/faux/apps/accounts/`
in Faux mode) and are **not** included in `/upgrade`'s backup. Stop the server cleanly and wait for it to exit before copying
`accounts.sqlite` to a private backup. Take a backup before a large import; the app doesn't delete or undo imports.
Check `/connect` or `aipatty health` (`appProblems`) if Accounts is unavailable. Older Accounts SQL tools lack the
label queue's privacy restriction. Before running a release without queue support against an upgraded Accounts
file, ensure Accounts is disconnected on every branch in the conversation database that release will actually use.
This applies to both a retained database and a restored backup: a backup can bring back Accounts connections, while
`accounts.sqlite` is separate and retains its queue. Use `/disconnect accounts` on those branches while still on a
queue-capable release. If you can't ensure the restored connections are disconnected, keep a queue-capable release
with the upgraded Accounts file. Don't reconnect Accounts chat on a pre-queue release with that file.
Disconnecting does not delete the ledger or queue.

Keep aipatty behind its existing private access. On the Accounts page, only the optional PDF extraction step needs a model.
See [Accounts-connected chat privacy](ACCOUNTS-APP.md#in-accounts-connected-chat) for scoped ledger queries, classification
proposals and the separate statement attachment rules.

## Pages

Pages is available in every branch without setup or `/connect`. Open **Pages** in chat or visit `/pages` on the
same hostname and port as chat. At startup the server opens or creates `pages.sqlite` in its data directory
(`$ROOT/data` in a normal managed install, `$ROOT/faux` in Faux mode, or the directory passed as `--data-dir`).
If the database cannot be opened, chat still runs; check server output for the Pages startup error. Share the
canonical relative `/pages/<id>/` link in Markdown so it works from either the SSH-forwarded or tailnet chat URL.
Full managed Pages URLs in saved Markdown must match the browser's current origin.

Generated Pages can link `/web/brand.css` and use its packaged Source Code Pro fonts, with no setup or external
font service. Both the inline preview and **Open full page** allow those exact asset URLs at the validated
loopback or Serve origin. Only the two font GETs accept `Origin: null` and return a CORS header; there is no
credentialed CORS or change to chat, the library API, or published HTML access. No migration or restyling of
stored HTML is done. Use **Open full page** before following GitHub diff links, which do not work in an iframe.

`pages.sqlite` stays outside the release and survives ordinary restarts and upgrades. The upgrade backup does
**not** include it. To back it up, stop the server and copy the file to a private location after the process
exits. The library holds up to 128 pages of at most 256 KiB each, with **Saved** above **New**. Publishes append
to **New**; Save moves a page to the end of **Saved**. Edits keep group and position, and arrow moves persist
within each group. The trash button deletes immediately without confirmation or undo; saved conversations are
unchanged. There is no browser editing API. The instance's existing SSH/tailnet access governs the library and
direct page URLs; there is no separate login, publish listener, proxy or server-side page runtime.

On the first upgrade to Saved, all existing pages start in **New** in their current order. If upgrading from a
release with custom sections, startup still flattens those sections in their previous display order (section
creation order, then position). Neither change affects page URLs, titles, execution modes or HTML. Rolling back
to the prior flat library shows all pages in one list in global position order. Saved membership is ignored,
not erased, and returns on re-upgrade; rollback does not restore old custom grouping or recover deleted pages.
An already-open chat tab can still check preview availability across the switch; reload an open library tab to
get the new controls.

The trial `/pages/ai-patty-usage` Tailscale mount is not a managed page and is not imported. Leave its routing
and files as they are; any import is a separate operator follow-up.

## Upgrade

With the server started as in [Start](#start), from a release that has the command, ask for an upgrade in any
branch: type `/upgrade` in the page, or run `node src/cli.ts upgrade` (add `--branch <id>` for a branch other than
the root).
It is refused while any branch is busy or a Pi run is active; wait or abort first.

A one-shot supervisor (manual start), or the foreground manager ([GUI LaunchAgent](#optional-macos-gui-launchagent)),
fetches the tip of `main` into `$ROOT/deploy/<sha>` and runs `npm ci --ignore-scripts` while the old server keeps
running, then stops the old server, backs up the database, repoints `current` and starts the new release.
In a LaunchAgent, the manager alone starts and reaps the server and gets the upgrade request over inherited IPC.
The new release checks itself as it starts. One of these lines then
appears in the branch that asked:

- `Upgrade complete. Now running <new>; was <old>.`
- `Already up to date: <sha> is the latest main.`
- `Upgrade failed before anything changed. Still running <old>.` with the reason: the release could not be fetched
  or installed. The old server never stopped.
- `Upgrade to <new> failed and was rolled back. Running <old> again.` with the reason and the end of the new
  server's output. The database is back as the old release left it.

After a manual upgrade or rollback, the server runs in the background, detached from the original terminal.
Stop it with the CLI as in [Stop](#stop). With a LaunchAgent it remains a child of the same manager; use
`launchctl` to operate the job. Neither mode auto-starts a server before GUI login.

Everything the upgrade keeps is in `$ROOT/upgrade/`:

| File | What it is |
| --- | --- |
| `upgrade.log` | What the supervisor did, with times. |
| `server.log` | The output of the servers the supervisor started. |
| `backup.sqlite` | The conversation database as the old release left it at the last switch (not uploads, app or Pages data). Replaced by the next upgrade. |
| `pending.json` | Present only between the switch and the new release passing its health check. |
| `result.json` | An outcome waiting for a running server to post it. |

**If an upgrade is interrupted**, for example the machine restarts during the switch, the next LaunchAgent
start rolls back any `pending.json` before starting one server. Do not run manual recovery while the job is
loaded. Without a LaunchAgent, [start](#start) as usual. The server finds `pending.json`, restores the backup,
points `current` back at the old release, starts that release in the background and exits with a line saying so.
The same can be run by hand, with no manager or server running:

```sh
node "$ROOT/deploy/<old sha>/src/upgrade-supervisor.ts" recover --install-dir "$ROOT"
```

**If the rollback fails too**, see `upgrade.log` and `server.log`. With a LaunchAgent expect throttled retries;
unload it before investigating. If the data restore succeeded, `current` points at the old release; otherwise
keep `pending.json` and the backup for recovery. Fix the cause before starting again. An interruption during
staging, before a pending record exists, may leave only the log and the initial request in chat; retry `/upgrade`
if still needed. The manager does not automatically upgrade on restart.

`node src/cli.ts health` lists under `problems` what the startup health check found; an empty list is healthy. A
normal start runs with its problems listed, so they can be fixed. A release started by an upgrade must have none.
Old releases stay in `$ROOT/deploy/`; delete only unused releases, keeping `current`, the rollback release and
any manager release pinned by the plist. The [reviewer setting](#first-deploy-from-a-release-with-an-unpinned-reviewer) follows `current` and
needs no change between pinned releases.

### Pi 1.10.0 storage migration

Pi Durable 1.10.0 automatically upgrades the conversation SQLite database (`aipatty.sqlite`) from schema 2 to 3
on open. The migration rewrites indexed task kinds, request IDs, and document addresses as plain text. It refuses
indexed strings with a NUL or a lone surrogate instead of changing them. The pinned CLI path, reviewer setting,
and shared Pi auth and model cache paths do not change. As with any catalog update, an older `models-store.json`
snapshot may be superseded by the bundled catalog; check `GET /api/branches` for per-branch `modelStatus`.

Pi 1.6.0 cannot open schema 3. The upgrade supervisor restores the pre-switch database if startup fails; a
manual rollback to 1.6.0 after a successful upgrade also needs a **pre-migration** database backup, not just a
change to `deploy/current`. Keep a separate copy of that backup before another upgrade replaces `backup.sqlite`.
If switching by hand, stop the old server and take a consistent backup before the new release first opens the
database. Restoring that backup loses conversation changes made since it was taken. A prompt that was pending
in the backup can run again even if it fired or was canceled after the backup. Before rolling back, account for
those schedules; if repeating one would be unsafe, fix forward on 1.10.0 instead.

For a manual rollback, [drain Pi runs, stop, and verify pending checkpoints after shutdown](#pi-run-state-cutover-and-rollback)
before restoring. Preserve the migrated database and any SQLite sidecars together, then put the pre-migration
backup in its place without the migrated sidecars. Only then point `current` at the old release and start it.
Neither the backup nor its restore reverts the shared Pi directory, uploads, Pages, or app data.

## First deploy from a release with an unpinned reviewer

For an existing root, stage the new release with `npm ci --ignore-scripts`, then [stop](#stop) the old
server and wait for it to exit. If crossing the [Pi 1.10.0 storage migration](#pi-1100-storage-migration),
back up the conversation database now. Before starting the new release:

1. Note the old `delegates.reviewExtension` value (usually absent). Keep the old reviewer checkout under
   the Pi directory's `git/github.com/earendil-works/pi-review/` (or the previously configured file) if you
   may roll back to the old release. Keeping the files does not make the new release use them.
2. In the same shared `settings.json`, set just `delegates.reviewExtension` to the absolute `deploy/current`
   reviewer path shown above. Preserve the rest of the delegates configuration, including publication and
   checks. If the old `pi install` left a `pi-review` entry in `packages`, remove only that entry; no package
   registration is needed for either release, and you should not uninstall the retained reviewer.
3. Repoint `current` to the new release, start with the same configuration, and verify its commit with `health`.

Between pinned releases, leave the setting unchanged. To roll back to a release older than the pin, stop and
wait first, then restore the previous `delegates.reviewExtension` value (delete the key if the old release
used the fallback) before repointing `current` and restarting. PR runs on the old release need that legacy
reviewer file; if it was not retained, restore it before running PR work there. On returning to a pinned
release, set the `deploy/current` value again while stopped. No release edits the setting for you.

## Inspecting a Pi run

In chat, **Open Pi run** opens the retained archive in place. **Files & raw** reads known files under the configured
`dataDir/logs/runs/<run-id>/`, including its `delegates/<job-id>/` child logs. No worktree or external file mentioned
in a tool result or job manifest is opened. A missing delegate manifest does not make its logs unreadable. Logs from
older releases can be absent or incomplete; ordinary text and unfamiliar event formats are still available as raw
bytes when the log exists. If a browser can't initiate the native attachment download, the in-pane preview can page
through the bytes. Treat downloads as private; they can contain the original task, tool inputs, and returned data.
A fresh tail can omit an oversized record whose start is outside its byte window. **Browse from start** can scan for
it chronologically. When a timeline reaches its automatic load limit, status still refreshes. **Jump to latest**
starts a fresh tail and **Load next event page** continues chronological browsing, without changing the archive.

To regenerate the inspector screenshots with synthetic archives and headless Chrome from a checkout:

```sh
PI_INSPECTOR_SCREENSHOTS="$PWD/docs/screenshots" node --test --test-name-pattern='Pi inspection keeps live' test/page.test.ts
```

## Pi run state cutover and rollback

Use the **actual configured data directory** for these checks: usually `$ROOT/data`, or the override
`--data-dir`. For example, the old runbook used `--data-dir ~/data`, so check `~/data`, not the new root.

| Path under the data directory | Purpose |
| --- | --- |
| `pi-runs/<run-id>.json` | Pending run checkpoint, from startup through cleanup; contains the branch, task and process ownership evidence. |
| `pi-run.json` | Pending checkpoint from a singleton release. The new release reads and recovers it in place; do not copy or rename it into `pi-runs/`. |
| `logs/runs/<run-id>/result.json` | Primary settled result and usage, archived before the checkpoint is cleared. `reconciled.json`, if present, is an intermediate cleanup checkpoint, not a terminal result. |
| `logs/runs/<run-id>/delegates/<job-id>/` | Live delegate diagnostics and, after cleanup, the final job manifest. Old interrupted runs still recover logs from their job directories without removing the originals. |
| `pi-outcomes/<task-id>.json` | Pointer from a durable task to its run's archive. The old shared `pi-outcomes.json` is still read for older calls. |

For a same-root first deploy, let all branches finish (or abort their runs and wait for cleanup and the tool
results to be committed). Do not start more runs. [Stop](#stop) the old release and wait for it to exit before
changing `current` and starting the new release with the same data, Pi and runs directories. If a valid old
singleton checkpoint remains after shutdown, the new release can recover it with those same directories;
it never relaunches the call. Make the [one-time delegates setting edit](#enable-ten-delegates-per-pi) while
stopped.

**Before rolling back to a singleton release or switching to a fresh root**, likewise drain all Pi runs and
wait for the tool results in their branches. Stop and wait for the server to exit, then inspect both `pi-run.json`
and `pi-runs/` in the old/currently configured data directory. The legacy file should be absent and there
should be no pending records in `pi-runs/` (the directory may be absent or empty; `*.json.<uuid>.tmp` files
are not committed records). **If any checkpoint remains or the state cannot be read, do not switch releases
or roots or delete the evidence.** An old binary cannot see `pi-runs/`, and a fresh root cannot see the old
state. Restart the release that can read the records, with the same data, Pi and runs directories, to finish
recovery and let the interrupted tool results commit. If a checkpoint is damaged or still cannot be cleared,
stop and investigate using the console diagnostics, saved process identities and run logs; do not bypass the
hold. Drain, stop and recheck before repointing `current` or switching roots. Keep the data and logs for rollback;
the ten-delegate setting is also supported by the previous pinned release.

## Fresh cutover from an old installation

Drain and verify the old state as described in [Pi run state cutover and rollback](#pi-run-state-cutover-and-rollback)
before changing roots.

Only then start with a fresh root: do not migrate conversations. Reauthenticate with the pinned CLI as above and
set up delegates (including its pinned reviewer path) in the new Pi directory. Verify `health` reports
the expected SHA, `node src/cli.ts log` shows an empty transcript, and a send succeeds. Then exercise the actual Pi
run and review loop below. Only after all of those checks succeed, identify and delete old paths **confirmed** to be
owned solely by aipatty, if no longer needed. Never blindly delete `~/.pi`: it may contain other state. Preserve the
account's SSH keys and configuration, Git configuration, and `gh` login and settings.

## Prove the loop and redeploy

1. Ask for a small change: `node src/cli.ts send "Use the pi tool to ..."`.
2. The answer names an issue and a PR, the PR's head commit, and says `Review: reviewed`. Check that CI passed on
   that commit and that an actual `crmanager` Pi review ran. Unless you opted out, the parent assistant's `pi`
   tool instructions also call for a branded static Page in the chat handoff. Open it and check that file counts,
   reasons, and same-tab diff links match that head. No setting or change to the managed Pi run is needed.
3. Steve merges the PR.
4. Deploy with [`/upgrade`](#upgrade). From a release that predates the command, deploy by hand once: make a
   release of the new committed `main` as in "First release", without changing the current
   symlink yet. Follow [Stop](#stop) and wait for the process to exit. If crossing the
   [Pi 1.10.0 storage migration](#pi-1100-storage-migration), back up the conversation database now. Then point
   `$ROOT/deploy/current` at the new release and start it with the same root. Do not repoint while the server or
   a review is running: the reviewer setting follows `current`. For the first deploy over an unpinned release, make the
   [one-time reviewer setting change](#first-deploy-from-a-release-with-an-unpinned-reviewer) while stopped.
   For the per-branch release, also [enable ten delegates per Pi](#enable-ten-delegates-per-pi).
   Keep the previous release for rollback; preserve `$ROOT/data`,
   `$ROOT/pi`, `$ROOT/work`, and `$ROOT/runs` across both redeploy and rollback.
5. `node src/cli.ts health` reports the new commit, and `node src/cli.ts log` still has the conversation. Send it
   another message. For manual rollback, [drain Pi runs, stop, and verify pending checkpoints after shutdown](#pi-run-state-cutover-and-rollback).
   Check [database compatibility](#pi-1100-storage-migration) before repointing `current` at the retained release.
   Then restart with the same root and verify its SHA and conversation. Keep the same reviewer setting
   when rolling back between pinned releases; for an older release, restore its previous reviewer setting while
   stopped as described above. Ensure releases are compatible with the shared state.
