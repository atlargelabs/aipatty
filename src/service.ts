import { once } from "node:events";
import { mkdirSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { readConfig, upgradeRoot } from "./config.ts";
import { ownLock } from "./ownership.ts";
import { readJson, recover, startServer, upgrade, upgradeFiles, type Serve } from "./upgrade-supervisor.ts";

// The plist pins this manager to a known-good release. Before touching the old server, check that the
// target supports this manager's IPC, startup/settlement, and upgrade-file contract.
function checkTarget(release: string): void {
  const protocol = packageJson.aipattyServiceProtocol;
  if (readJson<Partial<typeof packageJson>>(join(release, "package.json"))?.aipattyServiceProtocol !== protocol) {
    throw new Error(`Release ${basename(release)} does not support LaunchAgent protocol ${protocol}. See docs/INSTALL.md before switching releases`);
  }
}

async function main(): Promise<void> {
  const config = readConfig();
  const root = upgradeRoot(config);
  if (!root || config.port === 0) {
    throw new Error("Start the LaunchAgent manager with --install-dir, a fixed --port, and no directory overrides");
  }
  const files = upgradeFiles(root);
  mkdirSync(files.dir, { recursive: true });
  // Same lock as manual upgrade/recovery, held until the last managed child exits.
  const unlock = ownLock(files.lock, "Another supervisor owns this installation; stop it before starting the LaunchAgent");
  const controller = new AbortController();
  const { signal } = controller;
  const shutdown = () => controller.abort(null);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  let server: ReturnType<typeof startServer> | undefined;
  let ready = false;
  let task: Promise<void> | undefined;
  const stop = async () => {
    ready = false;
    try {
      await server?.stop();
      server = undefined;
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  };
  const serve: Serve = async (_, _port, commit, _origin, commitReady) => {
    signal.throwIfAborted();
    const release = realpathSync(files.current);
    checkTarget(release);
    // Use the job's configured listener, even when restoring a transaction begun with older flags.
    const started = server = startServer(root, config.port, commit, config.tailscaleOrigin, true);
    const { child, ended } = started;
    const reply = (message: string) => {
      child.send(message, error => {
        if (error && server === started && ready) {
          controller.abort(new Error(`Could not notify server pid ${child.pid}: ${error.message}`));
        }
      });
    };
    child.on("message", ({ branch }: { branch: number }) => {
      if (!ready || server !== started || task || signal.aborted) {
        reply("the LaunchAgent is starting, stopping, or finishing an upgrade; try again when it is ready");
        return;
      }
      task = upgrade(root, config.port, branch, config.tailscaleOrigin, { signal, checkTarget, stop, serve })
        .then(() => { if (server === started) reply(""); }, error => controller.abort(error))
        .finally(() => { task = undefined; });
    });
    try {
      await started.ready(commitReady, signal);
      signal.throwIfAborted();
    } catch (error) {
      await stop();
      throw error;
    }
    ready = true;
    reply("ready");
    void ended.then(reason => {
      if (server === started && ready) controller.abort(new Error(`Server pid ${child.pid} ${reason}; see ${files.serverLog}`));
    });
  };

  try {
    if (!await recover(root, serve, signal)) {
      await serve(root, config.port, basename(realpathSync(files.current)), config.tailscaleOrigin);
    }
    if (!signal.aborted) await once(signal, "abort");
    signal.throwIfAborted();
  } catch (error) {
    // An intentional stop is successful; an unexpected child exit is a job failure. Launchd throttles restarts.
    if (!signal.aborted || signal.reason !== null) throw signal.aborted ? signal.reason : error;
  } finally {
    shutdown();
    try {
      await task;
      await stop();
    } finally {
      unlock();
      process.off("SIGTERM", shutdown);
      process.off("SIGINT", shutdown);
    }
  }
}

try {
  await main();
} catch (error) {
  console.error("aipatty LaunchAgent:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
