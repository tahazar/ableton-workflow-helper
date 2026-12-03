/**
 * Starting and stopping the extension host (design.md, "Extension host"):
 * `extensions-cli run` in its own process group, and the Extension Host it
 * spawns in that group (research.md, U9).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { hostExe, pidExists, processTable, runTool, verify, type Proc } from "./procs.js";

/** `extensions-cli` needs Node 24 or later (scripts/setup-sdk.mjs). */
export const MIN_NODE_MAJOR = 24;

/** The first executable named `name` on `PATH`, resolved through symlinks, or undefined. */
export async function findOnPath(
  name: string,
  path = process.env.PATH ?? "",
): Promise<string | undefined> {
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    try {
      await access(candidate, constants.X_OK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") continue;
      throw new Error(`checking ${candidate} failed: ${(err as Error).message}`, { cause: err });
    }
    return realpath(candidate);
  }
  return undefined;
}

export interface ExtensionsCli {
  /** The `node` that runs it, resolved, so `ps` reports one executable from the first look (U9). */
  node: string;
  /** The `extensions-cli` script, resolved. */
  script: string;
}

/**
 * Finds `extensions-cli` and a `node` new enough to run it, or throws a
 * message saying how to fix it (AC-29).
 */
export async function findExtensionsCli(): Promise<ExtensionsCli> {
  const script = await findOnPath("extensions-cli");
  if (script === undefined) {
    throw new Error(
      "extensions-cli was not found on PATH. Install the Ableton Extensions SDK with `pnpm setup:sdk` " +
        "(see docs/dev-loop.md), then run awh live up again.",
    );
  }
  const node = await findOnPath("node");
  if (node === undefined) {
    throw new Error(
      `node was not found on PATH; extensions-cli needs Node ${MIN_NODE_MAJOR} or later.`,
    );
  }
  const out = await runTool(node, ["--version"], 5000);
  const version = out.stdout.trim();
  const major = Number(/^v(\d+)\./.exec(version)?.[1]);
  if (out.code !== 0 || !Number.isInteger(major)) {
    throw new Error(`${node} --version exited ${out.code} without a version: ${out.stderr.trim()}`);
  }
  if (major < MIN_NODE_MAJOR) {
    throw new Error(
      `extensions-cli needs Node ${MIN_NODE_MAJOR} or later, and the node on PATH (${node}) is ${version}. ` +
        `Put Node ${MIN_NODE_MAJOR} first on PATH.`,
    );
  }
  return { node, script };
}

/**
 * Spawns `extensions-cli run` for `targetApp`, from the extension
 * directory, leading its own process group, with its output in the
 * supervisor's log and the gateway port in `AWH_PORT` (AC-2, AC-31).
 */
export function startExtensionsCli(params: {
  cli: ExtensionsCli;
  targetApp: string;
  port: number;
  extensionDir: string;
  logFd: number;
}): ChildProcess {
  return spawn(
    params.cli.node,
    [
      params.cli.script,
      "run",
      "--live",
      params.targetApp,
      // Without these, library capture fails silently (docs/dev-loop.md).
      "--storage-directory",
      ".dev/storage",
      "--temp-directory",
      ".dev/temp",
    ],
    {
      cwd: params.extensionDir,
      detached: true,
      stdio: ["ignore", params.logFd, params.logFd],
      env: { ...process.env, AWH_PORT: String(params.port) },
    },
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (err) {
    // The group emptied between the look and the signal.
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
      throw new Error(
        `sending ${signal} to process group ${pgid} failed: ${(err as Error).message}`,
        {
          cause: err,
        },
      );
    }
  }
}

/** How long a SIGKILLed process may take to be gone before it counts as stuck. */
const KILL_WAIT_MS = 2000;

/**
 * Stops the process group led by the recorded `extensions-cli`: SIGTERM,
 * then SIGKILL after `graceMs` if a member remains, and waits up to
 * `KILL_WAIT_MS` for the group to go ("lingering" when it has not). A
 * group is signalled
 * only while it holds the recorded `cli` (verified) or a target-app
 * Extension Host: POSIX does not reuse a PID while a process group with
 * that ID exists, so such a group is still the one that was started. When
 * a process with the recorded PID exists but does not verify, the PID was
 * reused and nothing is signalled. Resolves to what it did.
 */
export async function stopExtensionsCli(
  cli: Proc | undefined,
  targetApp: string,
  graceMs: number,
): Promise<"stopped" | "lingering" | "nothing" | "reused"> {
  if (cli === undefined) return "nothing";
  const cliVerified = await verify(cli);
  if (!cliVerified && pidExists(cli.pid)) return "reused";
  const ours = async () =>
    (await processTable()).filter(
      (p) =>
        p.pgid === cli.pid && ((cliVerified && p.pid === cli.pid) || p.exe === hostExe(targetApp)),
    );
  if ((await ours()).length === 0) return "nothing";
  signalGroup(cli.pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(50, graceMs));
    if ((await ours()).length === 0) return "stopped";
  }
  signalGroup(cli.pid, "SIGKILL");
  // Wait for the group to go, so the next poll does not find our dying
  // host on the port and take it for another process. Polled, because the
  // group's members are not this process's children and send no exit
  // event here. Bounded: a member stuck in the kernel can outlive SIGKILL.
  const killDeadline = Date.now() + KILL_WAIT_MS;
  while ((await ours()).length > 0 && Date.now() < killDeadline) await sleep(50);
  return (await ours()).length > 0 ? "lingering" : "stopped";
}

/**
 * Stops one verified process outside any group this session leads (a
 * recorded Extension Host whose group is gone): SIGTERM, then SIGKILL
 * after `graceMs`, and waits up to `KILL_WAIT_MS` for it to stop
 * verifying. True when it was running.
 */
export async function stopProcess(proc: Proc, graceMs: number): Promise<boolean> {
  if (!(await verify(proc))) return false;
  const signal = (sig: NodeJS.Signals): void => {
    try {
      process.kill(proc.pid, sig);
    } catch (err) {
      // It exited between the look and the signal.
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
        throw new Error(`sending ${sig} to PID ${proc.pid} failed: ${(err as Error).message}`, {
          cause: err,
        });
      }
    }
  };
  signal("SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(50, graceMs));
    if (!(await verify(proc))) return true;
  }
  signal("SIGKILL");
  // Polled and bounded, as in stopExtensionsCli.
  const killDeadline = Date.now() + KILL_WAIT_MS;
  while ((await verify(proc)) && Date.now() < killDeadline) await sleep(50);
  return true;
}
