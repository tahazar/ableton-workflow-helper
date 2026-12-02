import { describe, expect, it, onTestFinished } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import setup, { nodeCopy, removeStaleCopies } from "./node-copy.js";

/**
 * The live rig's node copy (node-copy.ts): made once per run on first use,
 * removed by the teardown, and leftovers from killed runs cleaned up.
 */

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "awh-node-copy-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A PID that no process has: one that just exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  return child.pid;
}

describe("live rig node copy", () => {
  it("removes leftovers of dead runs from any node version, and keeps a running one's", () => {
    const dir = tempDir();
    const dead = deadPid();
    for (const name of [`awh-live-node-v22.1.0-${dead}`, `awh-live-node-v24.0.0-${dead}`]) {
      mkdirSync(join(dir, name, "bin"), { recursive: true });
    }
    const running = join(dir, `awh-live-node-v24.0.0-${process.pid}`);
    mkdirSync(running);
    writeFileSync(join(dir, "unrelated"), "");
    const removed = removeStaleCopies(dir);
    expect(removed).toHaveLength(2);
    expect(existsSync(running)).toBe(true);
    expect(existsSync(join(dir, "unrelated"))).toBe(true);
  });

  // Root can remove anything, so the failure cannot be set up as root.
  it.skipIf(process.getuid?.() === 0)("warns and goes on when a leftover cannot be removed", () => {
    const dir = tempDir();
    const parent = join(dir, `awh-live-node-v24.0.0-${deadPid()}`);
    mkdirSync(join(parent, "bin"), { recursive: true });
    spawnSync("chmod", ["a-w", parent]);
    onTestFinished(() => {
      spawnSync("chmod", ["u+w", parent]);
    });
    const warnings: string[] = [];
    expect(removeStaleCopies(dir, (m) => warnings.push(m))).toEqual([]);
    expect(warnings[0]).toContain(parent);
  });

  it("makes the copy on first use and the teardown removes its directory", async () => {
    let provided: string | undefined;
    const teardown = await setup({
      provide: (key: string, value: string) => {
        if (key === "awhLiveNodeDir") provided = value;
      },
    } as unknown as Parameters<typeof setup>[0]);
    if (provided === undefined) throw new Error("setup provided no directory");
    expect(existsSync(join(provided, "bin", "node"))).toBe(false);
    const copy = await nodeCopy(provided);
    expect(spawnSync(copy, ["--version"], { encoding: "utf8" }).stdout.trim()).toBe(
      process.version,
    );
    teardown();
    expect(existsSync(provided)).toBe(false);
  });
});
