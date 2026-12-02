import type { GlobalSetupContext } from "vitest/node";
import { constants, existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * One copy of the running node per test run, for the awh live rig to
 * hard-link as fake Live apps and Extension Hosts (harness.ts). The global
 * setup picks its directory and removes it in the teardown, because
 * vitest ends its workers with SIGTERM, which skips a worker's exit
 * handlers. The copy itself is made on first use (`nodeCopy`), so a run
 * without live tests pays nothing.
 *
 * It is a copy, never node itself: macOS may resolve a multiply-linked
 * executable's path through any of its links, and a node built against a
 * shared libnode (Homebrew's) then looks for @loader_path/../lib beside
 * whichever link it picked. Linking the real binary would break every
 * node on the machine while the links exist. So the copy, and every link
 * the rig makes of it, has a `lib` beside its parent directory.
 */

declare module "vitest" {
  export interface ProvidedContext {
    /** The directory the live rig's node copy goes in. */
    awhLiveNodeDir: string;
  }
}

const PREFIX = "awh-live-node-";

/** Where node finds a shared libnode, if it uses one. */
export const NODE_LIB = join(dirname(realpathSync(process.execPath)), "..", "lib");

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * Removes copies left in `dir` by runs killed before their teardown, for
 * any node version, but only the current user's: the temp directory may
 * be shared. A copy that cannot be removed is left with a warning, since
 * it costs only disk space. Returns the paths removed.
 */
export function removeStaleCopies(
  dir: string,
  warn: (message: string) => void = console.warn,
): string[] {
  const uid = process.getuid?.();
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(PREFIX)) continue;
    const pid = Number(name.slice(name.lastIndexOf("-") + 1));
    if (!Number.isInteger(pid) || pidAlive(pid)) continue;
    const path = join(dir, name);
    try {
      // lstat: the entry itself, not what a symlink of that name points at.
      if (uid !== undefined && lstatSync(path).uid !== uid) continue;
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    } catch (error) {
      // ENOENT: another run removed it first.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      warn(`could not remove the stale node copy ${path}: ${String(error)}`);
    }
  }
  return removed;
}

/**
 * The run's node copy in `dir`, made on first use. Each worker copies to
 * its own temporary name and renames it into place, so a copy cut short
 * (a full disk) is never taken for a whole one, and workers racing to
 * make it each end with a complete file.
 */
export async function nodeCopy(dir: string): Promise<string> {
  const copy = join(dir, "bin", "node");
  if (existsSync(copy)) return copy;
  const partial = `${copy}.${process.pid}.partial`;
  try {
    await copyFile(process.execPath, partial, constants.COPYFILE_FICLONE);
    await chmod(partial, 0o755);
    await rename(partial, copy);
  } catch (error) {
    rmSync(partial, { force: true });
    throw new Error(`copying node to ${copy} for the live rig failed`, { cause: error });
  }
  return copy;
}

export default async function setup({ provide }: GlobalSetupContext): Promise<() => void> {
  removeStaleCopies(tmpdir());
  const dir = join(tmpdir(), `${PREFIX}${process.version}-${process.pid}`);
  // A leftover named after this process's own PID is from a killed run
  // whose PID this one reused; no living process can own it.
  rmSync(dir, { recursive: true, force: true });
  await mkdir(join(dir, "bin"), { recursive: true });
  if (existsSync(NODE_LIB)) await symlink(NODE_LIB, join(dir, "lib"));
  provide("awhLiveNodeDir", dir);
  return () => rmSync(dir, { recursive: true, force: true });
}
