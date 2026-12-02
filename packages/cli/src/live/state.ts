/**
 * The `awh live` state directory (design.md, "State directory"): the run
 * record, the supervisor lock, the control socket and the log. One
 * directory per user, so every checkout, worktree and SSH shell finds the
 * same session.
 */
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { hasFields, readStateFile } from "../state-file.js";
import { verify, type Proc } from "./procs.js";

export type { Proc } from "./procs.js";

/** The run record (Terms, "Run record"). */
export interface RunRecord {
  version: 1;
  /** Absolute, resolved `.app` path. */
  targetApp: string;
  port: number;
  /** The `packages/extension` directory `extensions-cli` runs from. */
  extensionDir: string;
  /** From the `up` that started the supervisor. */
  timeoutMs: number;
  supervisor: Proc;
  live?: Proc & { launched: boolean };
  /** `extensions-cli`, written right after spawn. */
  cli?: Proc;
  /** The accepted Extension Host, and the Live its `cli` was started for. */
  host?: Proc & { forLive: Proc };
}

export interface LiveFiles {
  dir: string;
  lock: string;
  record: string;
  socket: string;
  log: string;
}

/** `AWH_LIVE_STATE_DIR`, else `~/Library/Application Support/awh/live`. */
export function liveFiles(env: NodeJS.ProcessEnv = process.env): LiveFiles {
  const dir =
    env.AWH_LIVE_STATE_DIR ?? join(homedir(), "Library", "Application Support", "awh", "live");
  return {
    dir,
    lock: join(dir, "supervisor.lock"),
    record: join(dir, "session.json"),
    socket: join(dir, "supervisor.sock"),
    log: join(dir, "supervisor.log"),
  };
}

/** macOS's `sun_path` holds 104 bytes, the terminating NUL included. */
export const SUN_PATH_MAX = 104;

export function checkSocketPath(socket: string): void {
  const bytes = Buffer.byteLength(socket) + 1;
  if (bytes > SUN_PATH_MAX) {
    throw new Error(
      `the supervisor's socket path is ${bytes} bytes, over the ${SUN_PATH_MAX}-byte limit for Unix sockets on macOS: ${socket}. ` +
        "Set AWH_LIVE_STATE_DIR to a shorter directory.",
    );
  }
}

const isProc = (v: unknown): v is Proc =>
  hasFields(v, { pid: "number", exe: "string", startTime: "string" });

export function isRunRecord(value: unknown): value is RunRecord {
  if (
    !hasFields(value, {
      targetApp: "string",
      port: "number",
      extensionDir: "string",
      timeoutMs: "number",
    })
  ) {
    return false;
  }
  const { live, cli, host, supervisor, version } = value;
  return (
    version === 1 &&
    isProc(supervisor) &&
    (live === undefined ||
      (isProc(live) && typeof (live as { launched?: unknown }).launched === "boolean")) &&
    (cli === undefined || isProc(cli)) &&
    (host === undefined || (isProc(host) && isProc((host as { forLive?: unknown }).forLive)))
  );
}

/**
 * The run record, or undefined when there is none. A corrupt record warns,
 * naming the file, and counts as missing (AC-32); the supervisor rewrites
 * it (AC-6).
 */
export function readRecord(
  files: LiveFiles,
  warn: (message: string) => void,
): Promise<RunRecord | undefined> {
  return readStateFile(files.record, "awh live run record", isRunRecord, (message) =>
    warn(`warning: ${message}`),
  );
}

/** Writes the record through a temp file and `rename`, so a reader never sees half a file. */
export async function writeRecord(files: LiveFiles, record: RunRecord): Promise<void> {
  const tmp = `${files.record}.${process.pid}.tmp`;
  try {
    await mkdir(files.dir, { recursive: true });
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
    await rename(tmp, files.record);
  } catch (err) {
    throw new Error(
      `writing the awh live run record at ${files.record} failed: ${(err as Error).message}`,
      {
        cause: err,
      },
    );
  }
}

export async function deleteRecord(files: LiveFiles): Promise<void> {
  await rm(files.record, { force: true });
}

/** True when any process the record names still verifies (Terms, "Verified"). */
export async function recordHasVerifiedProcess(record: RunRecord | undefined): Promise<boolean> {
  if (record === undefined) return false;
  const procs = [record.supervisor, record.live, record.cli, record.host].filter(
    (p): p is Proc => p !== undefined,
  );
  for (const proc of procs) if (await verify(proc)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// The lock (design.md, "The lock")

export type LockRole = "supervisor" | "command";

export interface LockContent extends Proc {
  nonce: string;
  role: LockRole;
}

const isLockContent = (v: unknown): v is LockContent =>
  isProc(v) &&
  hasFields(v, { nonce: "string", role: "string" }) &&
  (v.role === "supervisor" || v.role === "command");

/**
 * The lock's content: undefined when there is no lock, `"corrupt"` when the
 * file holds something else, which no living holder writes (the lock is
 * linked into place with its content), so it counts as stale.
 */
export async function readLock(files: LiveFiles): Promise<LockContent | "corrupt" | undefined> {
  let text: string;
  try {
    text = await readFile(files.lock, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(
      `reading the awh live lock at ${files.lock} failed: ${(err as Error).message}`,
      {
        cause: err,
      },
    );
  }
  try {
    const value: unknown = JSON.parse(text);
    return isLockContent(value) ? value : "corrupt";
  } catch {
    // Not JSON: the content check below treats it like any other foreign content.
    return "corrupt";
  }
}

/** The lock's holder when it verifies, else undefined (no lock, corrupt, or stale). */
export async function lockHolder(files: LiveFiles): Promise<LockContent | undefined> {
  const lock = await readLock(files);
  return lock !== undefined && lock !== "corrupt" && (await verify(lock)) ? lock : undefined;
}

export function makeLockContent(self: Proc, role: LockRole): LockContent {
  return { ...self, nonce: randomUUID(), role };
}

const isCode = (err: unknown, code: string): boolean =>
  (err as NodeJS.ErrnoException).code === code;

/** Links `content` into place as the lock; false when a lock already exists. */
async function linkLock(files: LiveFiles, content: LockContent): Promise<boolean> {
  const tmp = `${files.lock}.${content.nonce}.tmp`;
  await mkdir(files.dir, { recursive: true });
  await writeFile(tmp, JSON.stringify(content));
  try {
    await link(tmp, files.lock);
    return true;
  } catch (err) {
    if (isCode(err, "EEXIST")) return false;
    throw new Error(
      `creating the awh live lock at ${files.lock} failed: ${(err as Error).message}`,
      {
        cause: err,
      },
    );
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * One attempt at the lock: link it, or take it over when its holder does
 * not verify, or report the verified holder. Resolves to `"acquired"` once
 * the lock is read back naming `content`.
 */
export async function tryLock(
  files: LiveFiles,
  content: LockContent,
): Promise<"acquired" | { held: LockContent }> {
  for (;;) {
    if (await linkLock(files, content)) {
      const now = await readLock(files);
      if (now !== undefined && now !== "corrupt" && now.nonce === content.nonce) return "acquired";
      continue;
    }
    const current = await readLock(files);
    if (current === undefined) continue;
    if (current !== "corrupt") {
      if (current.nonce === content.nonce) return "acquired";
      if (await verify(current)) return { held: current };
    }
    await takeOverStale(files, content.nonce, current);
  }
}

/**
 * Moves a stale lock aside and deletes it, unless what was moved is no
 * longer the lock judged stale (another taker replaced it in between), in
 * which case it is put back.
 */
async function takeOverStale(
  files: LiveFiles,
  nonce: string,
  judged: LockContent | "corrupt",
): Promise<void> {
  const moved = `${files.lock}.${nonce}.stale`;
  try {
    await rename(files.lock, moved);
  } catch (err) {
    if (isCode(err, "ENOENT")) return;
    throw new Error(
      `moving the stale awh live lock at ${files.lock} failed: ${(err as Error).message}`,
      {
        cause: err,
      },
    );
  }
  const movedContent = await readLock({ ...files, lock: moved });
  const same =
    judged === "corrupt"
      ? movedContent === "corrupt"
      : movedContent !== undefined &&
        movedContent !== "corrupt" &&
        movedContent.nonce === judged.nonce;
  if (!same) {
    try {
      await link(moved, files.lock);
    } catch (err) {
      // A newer lock already took the name; the moved one lost the race and is dropped.
      if (!isCode(err, "EEXIST")) {
        throw new Error(
          `putting back the awh live lock moved to ${moved} failed: ${(err as Error).message}`,
          {
            cause: err,
          },
        );
      }
    }
  }
  await unlink(moved);
}

/**
 * Re-links `content` when the lock file has gone or holds something no
 * holder writes, so commands keep seeing the supervisor (design.md, "The
 * lock", step 5).
 */
export async function relinkLock(files: LiveFiles, content: LockContent): Promise<void> {
  if (await linkLock(files, content)) return;
  if ((await readLock(files)) === "corrupt") {
    await takeOverStale(files, content.nonce, "corrupt");
    await linkLock(files, content);
  }
}

/** Removes the lock when it still names `content`. */
export async function releaseLock(files: LiveFiles, content: LockContent): Promise<void> {
  const now = await readLock(files);
  if (now !== undefined && now !== "corrupt" && now.nonce === content.nonce) {
    await rm(files.lock, { force: true });
  }
}
