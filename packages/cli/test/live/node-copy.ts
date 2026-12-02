import type { GlobalSetupContext } from "vitest/node";
import { constants, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * One copy of the running node per test run, for the awh live rig to
 * hard-link as fake Live apps and Extension Hosts (harness.ts). It is made
 * once here and removed in the teardown, because vitest ends its workers
 * with SIGTERM, which skips a worker's exit handlers.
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
    /** The node copy the live rig links. */
    awhLiveNodeCopy: string;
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

// A run killed before its teardown leaves its copy. Copies from any node
// version are removed, but only this user's: the temp directory may be
// shared, and another user's would fail to delete.
function removeStaleCopies(): void {
  const uid = process.getuid?.();
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(PREFIX)) continue;
    const pid = Number(name.slice(name.lastIndexOf("-") + 1));
    const path = join(tmpdir(), name);
    if (!Number.isInteger(pid) || pidAlive(pid)) continue;
    if (uid !== undefined && statSync(path).uid !== uid) continue;
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      console.warn(`could not remove the stale node copy ${path}: ${String(error)}`);
    }
  }
}

export default async function setup({ provide }: GlobalSetupContext): Promise<() => void> {
  removeStaleCopies();
  const cache = join(tmpdir(), `${PREFIX}${process.version}-${process.pid}`);
  const copy = join(cache, "bin", "node");
  await mkdir(join(cache, "bin"), { recursive: true });
  if (existsSync(NODE_LIB)) await symlink(NODE_LIB, join(cache, "lib"));
  // Copied under another name and renamed, so a copy cut short (a full
  // disk) is never taken for a whole one.
  const partial = `${copy}.partial`;
  await copyFile(process.execPath, partial, constants.COPYFILE_FICLONE);
  await chmod(partial, 0o755);
  await rename(partial, copy);
  provide("awhLiveNodeCopy", copy);
  return () => rmSync(cache, { recursive: true, force: true });
}
