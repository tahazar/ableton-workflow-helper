import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { componentLine, makeLiveRig, type LiveRig } from "./harness.js";

/**
 * The supervisor when its probes are slow or fail: waiting `up` requests
 * still get their AC-16 answer, and a down that fails part way leaves a
 * supervisor that takes the next down and says whether Live quit.
 */

const REAL_LSOF = ["/usr/sbin/lsof", "/usr/bin/lsof", "/bin/lsof"].find((p) => existsSync(p));
const REAL_PS = ["/bin/ps", "/usr/bin/ps"].find((p) => existsSync(p));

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

/**
 * A PATH whose `ps` sleeps `seconds` when the supervisor calls it while
 * the file `flag` exists, and is otherwise the rig's own fake `ps`.
 */
async function slowPsForSupervisor(rig: LiveRig, flag: string, seconds: number): Promise<string> {
  if (REAL_PS === undefined) throw new Error("these tests need ps");
  const dir = join(rig.dir, "slow-ps");
  await mkdir(dir);
  const path = join(dir, "ps");
  await writeFile(
    path,
    `#!/bin/sh\nif [ -e "${flag}" ]; then\n  case "$("${REAL_PS}" -o command= -p $PPID)" in\n    *" live supervise "*) sleep ${seconds} ;;\n  esac\nfi\nexec "${join(rig.dir, "bin", "ps")}" "$@"\n`,
  );
  await chmod(path, 0o755);
  return `${dir}:${rig.env.PATH ?? ""}`;
}

/**
 * A PATH whose `ps -axo pid=,pgid=,comm=` (the process table that stopping
 * the extension host reads, and nothing before it) sleeps `seconds` when
 * the supervisor calls it.
 */
async function slowProcessTableForSupervisor(rig: LiveRig, seconds: number): Promise<string> {
  if (REAL_PS === undefined) throw new Error("these tests need ps");
  const dir = join(rig.dir, "slow-table");
  await mkdir(dir);
  const path = join(dir, "ps");
  await writeFile(
    path,
    `#!/bin/sh\nif [ "$*" = "-axo pid=,pgid=,comm=" ]; then\n  case "$("${REAL_PS}" -o command= -p $PPID)" in\n    *" live supervise "*) sleep ${seconds} ;;\n  esac\nfi\nexec "${join(rig.dir, "bin", "ps")}" "$@"\n`,
  );
  await chmod(path, 0o755);
  return `${dir}:${rig.env.PATH ?? ""}`;
}

/**
 * A PATH whose process table (`ps -axo pid=,pgid=,comm=`) also lists a
 * phantom Extension Host in the group named in the file `flag`: a member
 * that never goes, as one stuck in the kernel would after SIGKILL.
 */
async function phantomHostInGroup(rig: LiveRig, flag: string): Promise<string> {
  const dir = join(rig.dir, "phantom");
  await mkdir(dir);
  const path = join(dir, "ps");
  const host = join(rig.app, "Contents", "Helpers", "ExtensionHost", "node");
  await writeFile(
    path,
    `#!/bin/sh\n"${join(rig.dir, "bin", "ps")}" "$@"\nstatus=$?\nif [ "$*" = "-axo pid=,pgid=,comm=" ] && [ -e "${flag}" ]; then\n  echo "999999 $(cat "${flag}") ${host}"\nfi\nexit $status\n`,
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

  it("takes a second down after the first failed on a probe", async () => {
    const rig = await makeLiveRig();
    const flag = join(rig.dir, "slow-ps-on");
    const path = await slowPsForSupervisor(rig, flag, 3);
    const up = await rig.live("up", [], { env: { PATH: path } });
    expect(up.stderr).toBe("");
    expect(up.status).toBe(0);
    // The down's first look at Live overruns the 1 s probe timeout.
    await writeFile(flag, "");
    const failed = await rig.live("down", [], { env: { PATH: path } });
    expect(failed.status).not.toBe(0);
    await rm(flag);
    const second = await rig.live("down", [], { env: { PATH: path } });
    expect(second.stderr).toBe("");
    expect(second.status).toBe(0);
    expect(rig.supervisorPids().filter((pid) => rig.alive(pid))).toEqual([]);
  });

  it("says Live quit and keeps answering when stopping the host fails after the quit", async () => {
    const rig = await makeLiveRig();
    const path = await slowProcessTableForSupervisor(rig, 3);
    const up = await rig.live("up", [], { env: { PATH: path } });
    expect(up.status).toBe(0);
    const down = await rig.live("down", [], { env: { PATH: path } });
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain("Live quit, but ending the session failed");
    const status = await rig.live("status", [], { env: { PATH: path } });
    expect(componentLine(status.stdout, "Supervisor")).toMatch(/up/);
  });

  it("keeps the host recorded and fails the down when its group outlives SIGKILL", async () => {
    const rig = await makeLiveRig();
    const flag = join(rig.dir, "phantom-group");
    const path = await phantomHostInGroup(rig, flag);
    const up = await rig.live("up", [], { env: { PATH: path } });
    expect(up.status).toBe(0);
    const cli = (await rig.readRecord()) as { cli?: { pid: number } } | undefined;
    if (cli?.cli === undefined) throw new Error("no recorded extensions-cli");
    await writeFile(flag, String(cli.cli.pid));
    const down = await rig.live("down", [], { env: { PATH: path } });
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain("still running after SIGKILL");
    // After a few polls, so the record read is one the supervisor rewrote.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const after = (await rig.readRecord()) as { cli?: { pid: number } } | undefined;
    expect(after?.cli?.pid).toBe(cli.cli.pid);
  });

  it("does not report a quit Live as up while its host outlives SIGKILL", async () => {
    const rig = await makeLiveRig();
    const flag = join(rig.dir, "phantom-group");
    const path = await phantomHostInGroup(rig, flag);
    expect((await rig.live("up", [], { env: { PATH: path } })).status).toBe(0);
    const rec = (await rig.readRecord()) as { cli?: { pid: number } } | undefined;
    if (rec?.cli === undefined) throw new Error("no recorded extensions-cli");
    await writeFile(flag, String(rec.cli.pid));
    expect((await rig.live("down", [], { env: { PATH: path } })).status).not.toBe(0);
    const up = await rig.live("up", ["--timeout", "5"], { env: { PATH: path } });
    expect(up.status).not.toBe(0);
    expect(up.stderr).not.toContain("Live is up");
  });
});
