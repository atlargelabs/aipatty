/**
 * The server's side of `/upgrade`: start the supervisor, check its own health as it starts, and post the outcome in
 * the branch that asked. The supervisor script says how an upgrade goes.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { accessSync, closeSync, existsSync, mkdirSync, openSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { upgradeRoot, type Config } from "./config.ts";
import type { AgentHost } from "./host.ts";
import { HttpError } from "./http.ts";
import { ownLock } from "./ownership.ts";
import { upgradeEntryKind } from "./protocol.ts";
import { readJson, upgradeFiles, type Pending, type Result } from "./upgrade-supervisor.ts";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function supervisorRunning(root: string): boolean {
  try {
    ownLock(upgradeFiles(root).lock, "busy")();
    return false;
  } catch {
    return true;
  }
}

/**
 * Before the database opens: the upgrade this server is the new release of, if a supervisor is waiting for it. Any
 * other pending upgrade was interrupted, so the old release and its database are put back and started instead of
 * this server.
 */
export function pendingUpgrade(config: Config, commit: string, launchAgent = false): Pending | undefined {
  const root = upgradeRoot(config);
  const pending = root && readJson<Pending>(upgradeFiles(root).pending);
  if (!root || !pending) return undefined;
  if (pending.new === commit && supervisorRunning(root)) return pending;
  if (launchAgent) throw new Error("The LaunchAgent must recover the interrupted upgrade before starting a server");
  console.error(`An upgrade to ${pending.new} was interrupted. Rolling back to ${pending.old}.`);
  const script = join(root, "deploy", pending.old, "src/upgrade-supervisor.ts");
  const { status } = spawnSync(process.execPath, [script, "recover", "--install-dir", root], { stdio: "inherit" });
  throw new Error(status === 0
    ? `Rolled back to ${pending.old}, which is now running in the background.`
    : `Could not roll back to ${pending.old}; see the output above and ${upgradeFiles(root).serverLog}.`);
}

/**
 * What this release needs in order to work, checked locally at every start: no model call and no network. An upgrade
 * is kept only if its release reports no problem.
 */
export async function selfCheck(agent: AgentHost, config: Config): Promise<string[]> {
  const problems: string[] = [];
  const check = async (what: string, fn: () => unknown) => {
    try {
      await fn();
    } catch (error) {
      problems.push(`${what}: ${message(error)}`);
    }
  };
  // Scheduling runs and the root's saved model is in the catalog.
  await check("Model", () => agent.assertAvailable());
  await check("Node", () => {
    // Scheduled prompts compute local times with it. Some Node 26 builds, such as Homebrew's 26.0, leave it out.
    if (!("Temporal" in globalThis)) throw new Error(`Node ${process.version} has no Temporal. Install a Node build that prints "object" for: node -p 'typeof Temporal'`);
  });
  await check("Conversations", async () => {
    const { branches } = await agent.branches({ includeArchived: true });
    for (const { id } of branches) {
      const branch = await agent.conversation(String(id));
      if (!branch) throw new Error(`Branch ${id} cannot be opened`);
      await branch.entries({}, 1, undefined, ctx);
    }
  });
  const { cli, extension, reviewExtension } = config.pi;
  for (const [what, path] of [["Pi CLI", cli], ["Delegates extension", extension], ["Review extension", reviewExtension]]) {
    await check(what, () => accessSync(path));
  }
  return problems;
}

async function post(conversation: Conversation, text: string): Promise<void> {
  await conversation.commit(tx => tx.appendEntry(conversation.id, { kind: upgradeEntryKind, data: { text } }), ctx);
}

/** Post the outcome the supervisor left, if there is one. It is posted again if the server stops in between. */
async function deliverResult(agent: AgentHost, root: string): Promise<boolean> {
  const { result: file } = upgradeFiles(root);
  const result = readJson<Result>(file);
  if (!result) return false;
  const branch = await agent.conversation(String(result.branch)) ?? await agent.conversation("root");
  await post(branch!, result.text);
  rmSync(file, { force: true });
  return true;
}

/**
 * Once the server listens. The new release of a pending upgrade reports in the requesting branch and clears the
 * pending record, which commits the upgrade: an error here ends the server and the supervisor falls back. Any other
 * start posts the outcome of an upgrade that did not replace the old release.
 */
export async function settleUpgrade(agent: AgentHost, config: Config, pending: Pending | undefined, commit: string): Promise<void> {
  const root = upgradeRoot(config);
  if (!root) return;
  if (!pending) {
    await deliverResult(agent, root).catch(error => console.error("Upgrade result not posted:", error));
    return;
  }
  const branch = await agent.conversation(String(pending.branch));
  if (!branch) throw new Error(`Branch ${pending.branch}, which asked for the upgrade, is missing`);
  await post(branch, `Upgrade complete. Now running ${commit.slice(0, 7)}; was ${pending.old.slice(0, 7)}.`);
  rmSync(upgradeFiles(root).pending);
}

/** The handler of `/upgrade` sent to a branch. It returns once the supervisor has started. */
export function upgradeRequest(agent: AgentHost, config: Config, release: string, port: () => number, managerReady?: () => boolean) {
  return async (conversation: Conversation): Promise<void> => {
    const root = upgradeRoot(config);
    const files = root && upgradeFiles(root);
    if (!files || !existsSync(files.current) || realpathSync(files.current) !== release) {
      throw new HttpError(409, "Upgrade needs a managed install: start deploy/current with --install-dir and no other directory option");
    }
    if (managerReady && !managerReady()) throw new HttpError(409, "The LaunchAgent is still starting; try /upgrade again shortly");
    const done = await agent.reserveUpgrade();
    try {
      mkdirSync(files.dir, { recursive: true });
      await post(conversation, "Upgrade requested. Fetching the latest main.");
      const finish = (reason: string) => {
        void (async () => {
          if (await deliverResult(agent, root)) return;
          await post(conversation, `Upgrade failed: ${reason}. See ${files.log}.`);
        })().catch(error => console.error("Upgrade:", error)).finally(done);
      };
      if (managerReady) {
        const finished = (reason: string) => finish(reason || "the service manager ended the upgrade without a result");
        process.once("message", finished);
        try {
          await new Promise<void>((resolve, reject) => process.send!({ branch: Number(conversation.id) }, error => error ? reject(error) : resolve()));
        } catch (error) {
          process.off("message", finished);
          throw error;
        }
        return;
      }
      const log = openSync(files.log, "a");
      try {
        // Detached, with no pipe to this process: it has to outlive the server it stops.
        const child = spawn(process.execPath, [
          join(release, "src/upgrade-supervisor.ts"), "start",
          "--install-dir", root, "--port", String(port()), "--branch", String(conversation.id),
          ...(config.tailscaleOrigin ? ["--tailscale-origin", config.tailscaleOrigin] : []),
        ], { detached: true, stdio: ["ignore", log, log] });
        await once(child, "spawn");
        // The supervisor ends while this server still runs only when it did not get as far as stopping it.
        child.once("exit", code => finish(`the supervisor exited (${code}) without a result`));
        child.unref();
      } finally {
        closeSync(log);
      }
    } catch (error) {
      done();
      throw error;
    }
  };
}
