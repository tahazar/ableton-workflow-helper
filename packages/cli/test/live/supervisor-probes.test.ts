import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLiveRig, type LiveRig } from "./harness.js";

/**
 * The supervisor when its probes are slow or fail: waiting `up` requests
 * still get their AC-16 answer.
 */

const REAL_LSOF = ["/usr/sbin/lsof", "/usr/bin/lsof", "/bin/lsof"].find((p) => existsSync(p));

/**
 * A PATH whose `lsof` sleeps `seconds` before answering when the
 * supervisor calls it, and answers at once for anything else (the `up`
 * command's own port check).
 */
async function slowLsofForSupervisor(rig: LiveRig, seconds: number): Promise<string> {
  if (REAL_LSOF === undefined) throw new Error("these tests need lsof");
  const dir = join(rig.dir, "slow-lsof");
  await mkdir(dir);
  const path = join(dir, "lsof");
  await writeFile(
    path,
    `#!/bin/sh\ncase "$(ps -o command= -p $PPID)" in\n  *" live supervise "*) sleep ${seconds} ;;\nesac\nexec "${REAL_LSOF}" "$@"\n`,
  );
  await chmod(path, 0o755);
  return `${dir}:${rig.env.PATH ?? ""}`;
}

describe("live supervisor with slow probes", { timeout: 40_000 }, () => {
  it("answers a waiting up with its timeout message while every poll fails", async () => {
    const rig = await makeLiveRig();
    // Past the 1 s probe timeout, so every poll that looks at the port fails.
    const path = await slowLsofForSupervisor(rig, 5);
    const up = await rig.live("up", ["--timeout", "5"], { env: { PATH: path } });
    expect(up.status).not.toBe(0);
    expect(up.stderr).toContain("did not attach within 5 s");
    expect(up.stderr).not.toContain("did not answer the up request");
  });
});
