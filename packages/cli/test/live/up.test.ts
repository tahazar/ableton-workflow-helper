import { describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EXTENSION_DIR, makeLiveRig, spawnSleeper, type LiveRig } from "./harness.js";
import { asRecord } from "./record.js";

/**
 * `awh live up` (requirements.md AC-1, AC-7 to AC-17, AC-28 to AC-30,
 * AC-34 to AC-36), against fakes of Live, open, osascript, extensions-cli
 * and ps (design.md, "Tests").
 */

const record = async (rig: LiveRig) => asRecord(await rig.readRecord());
const cliStarts = async (rig: LiveRig) =>
  (await rig.events()).filter((e) => e.event === "cli-start");

async function upAttached(rig: LiveRig, args: string[] = []): Promise<void> {
  const result = await rig.live("up", args);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

describe("awh live up", { timeout: 30_000 }, () => {
  it("[live-lifecycle AC-7] launches the target app with --set, records it as launched, and reports each component", async () => {
    const rig = await makeLiveRig();
    const set = join(rig.dir, "Song.als");
    await writeFile(set, "");
    const result = await rig.live("up", ["--set", set, "--remote-port", String(rig.remotePort)]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Live\b.*\bup\b/i);
    expect(result.stdout).toMatch(/supervisor\b.*\bup\b/i);
    expect(result.stdout).toMatch(/gateway\b.*\bup\b/i);
    expect(result.stdout).toMatch(/AWH Remote\b.*\babsent\b/i);
    const starts = (await rig.events()).filter((e) => e.event === "live-start");
    expect(starts).toHaveLength(1);
    expect(starts[0]?.set).toBe(set);
    expect((await record(rig))?.live?.launched).toBe(true);
    expect((await rig.ping())?.bridge?.kind).toBe("sdk");
  });

  it("[live-lifecycle AC-8] adopts a Live the owner started and records it as not launched", async () => {
    const rig = await makeLiveRig();
    const pid = await rig.startLive();
    await upAttached(rig);
    const rec = await record(rig);
    expect(rec?.live?.pid).toBe(pid);
    expect(rec?.live?.launched).toBe(false);
    expect((await rig.events()).filter((e) => e.event === "live-start")).toHaveLength(1);
  });

  it("[live-lifecycle AC-9] starts nothing when the session is already attached", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const before = await cliStarts(rig);
    const again = await rig.live("up");
    expect(again.status).toBe(0);
    expect(again.stdout).toMatch(/gateway\b.*\bup\b/i);
    expect(await cliStarts(rig)).toHaveLength(before.length);
    expect((await rig.events()).filter((e) => e.event === "live-start")).toHaveLength(1);
  });

  it("[live-lifecycle AC-10] waits for a running session to attach rather than starting another", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connectMs: 1500 });
    const first = rig.live("up");
    await rig.waitFor("the supervisor's socket", async () =>
      (await rig.request({ op: "status" }).catch(() => undefined))?.length ? true : undefined,
    );
    const second = await rig.live("up");
    expect(second.status).toBe(0);
    expect((await first).status).toBe(0);
    expect(await cliStarts(rig)).toHaveLength(1);
  });

  it("[live-lifecycle AC-11] refuses --set while Live is running and opens nothing", async () => {
    const rig = await makeLiveRig();
    await rig.startLive();
    const result = await rig.live("up", ["--set", join(rig.dir, "Other.als")]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/awh live down/);
    expect((await rig.events()).filter((e) => e.event === "live-start")).toHaveLength(1);
    expect(await cliStarts(rig)).toHaveLength(0);
  });

  it("[live-lifecycle AC-12] refuses while a Live from another app runs, naming it, even with a session attached", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const suite = await rig.makeApp("Other Live");
    const otherPid = await rig.startLive(suite);
    const result = await rig.live("up");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${suite}/Contents/MacOS/Live`);
    expect(result.stderr).toContain(String(otherPid));
  });

  it("[live-lifecycle AC-13] stops an extension host left by a dead supervisor before continuing", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const rec = await record(rig);
    if (!rec?.supervisor || !rec.host) throw new Error("no recorded supervisor and host");
    process.kill(rec.supervisor.pid, "SIGKILL");
    const oldHost = rec.host.pid;
    const result = await rig.live("up");
    expect(result.status).toBe(0);
    expect(rig.alive(oldHost)).toBe(false);
    expect((await record(rig))?.host?.pid).not.toBe(oldHost);
  });

  it("[live-lifecycle AC-14] refuses when an unrelated process holds the gateway port, naming it", async () => {
    const rig = await makeLiveRig();
    const holder = await rig.occupyPort(false);
    const result = await rig.live("up");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(String(holder.pid));
    expect(rig.alive(holder.pid)).toBe(true);
    expect(await cliStarts(rig)).toHaveLength(0);
  });

  it("[live-lifecycle AC-15] times out naming the gateway and its log, and leaves the session running", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connect: "never" });
    const result = await rig.live("up", ["--timeout", "3"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/gateway/i);
    expect(result.stderr).toContain("supervisor.log");
    const rec = await record(rig);
    expect(rec?.supervisor && rig.alive(rec.supervisor.pid)).toBe(true);
    expect(rec?.live && rig.alive(rec.live.pid)).toBe(true);
    const later = (await cliStarts(rig)).length;
    await rig.waitFor("the supervisor to keep retrying", async () =>
      (await cliStarts(rig)).length > later ? true : undefined,
    );
  });

  it("[live-lifecycle AC-16] a timeout blames a start-up dialog, points at status and down, and never suggests --force", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connect: "never" });
    const result = await rig.live("up", ["--timeout", "3"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/dialog/i);
    expect(result.stderr).toContain("awh live status");
    expect(result.stderr).toContain("awh live down");
    expect(result.stderr).not.toContain("--force");
  });

  it("[live-lifecycle AC-16] a timeout while the port is blocked names the holder instead", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connectMs: 400 });
    const up = rig.live("up", ["--timeout", "4"]);
    await rig.waitFor("Live to start", async () =>
      (await rig.events()).some((e) => e.event === "live-start") ? true : undefined,
    );
    const holder = await rig.occupyPort(true);
    const result = await up;
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(String(holder.pid));
    expect(result.stderr).not.toMatch(/dialog/i);
  });

  it("[live-lifecycle AC-17] a silent Remote device is reported absent and is no error", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("up", ["--remote-port", String(rig.remotePort)]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/AWH Remote\b.*\babsent\b/i);
  });

  it("[live-lifecycle AC-10] with --require-remote a silent Remote device fails up as a timeout", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("up", [
      "--require-remote",
      "--remote-port",
      String(rig.remotePort),
      "--timeout",
      "3",
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/AWH Remote/);
  });

  it("[live-lifecycle AC-1] two up calls at once leave one supervisor and one extension host", async () => {
    const rig = await makeLiveRig();
    const [a, b] = await Promise.all([rig.live("up"), rig.live("up")]);
    expect(a.status).toBe(0);
    expect(b.status).toBe(0);
    expect(await cliStarts(rig)).toHaveLength(1);
    expect((await rig.events()).filter((e) => e.event === "live-start")).toHaveLength(1);
  });

  it("[live-lifecycle AC-1] a lock left by a crashed supervisor does not stop a new session", async () => {
    const rig = await makeLiveRig();
    const dead = spawnSleeper();
    const identity = rig.identityOf(dead.pid ?? -1);
    dead.kill("SIGKILL");
    await rig.waitFor("the sleeper to exit", async () =>
      rig.alive(identity.pid) ? undefined : true,
    );
    await writeFile(
      join(rig.stateDir, "supervisor.lock"),
      JSON.stringify({ ...identity, nonce: "stale", role: "supervisor" }),
    );
    const result = await rig.live("up");
    expect(result.status).toBe(0);
    expect((await record(rig))?.supervisor.pid).not.toBe(identity.pid);
  });

  it("[live-lifecycle AC-34] waits for a command holding the lock, then fails naming it", async () => {
    const rig = await makeLiveRig();
    const holder = spawnSleeper();
    await writeFile(
      join(rig.stateDir, "supervisor.lock"),
      JSON.stringify({ ...rig.identityOf(holder.pid ?? -1), nonce: "held", role: "command" }),
    );
    const started = Date.now();
    const result = await rig.live("up", ["--timeout", "5"]);
    expect(result.status).not.toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4000);
    expect(result.stderr).toContain(String(holder.pid));
    expect(await cliStarts(rig)).toHaveLength(0);
  });

  it("[live-lifecycle AC-35] an explicit --port that differs from the session's fails naming both", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const other = rig.port + 1;
    const result = await rig.live("up", [], { global: ["-p", String(other)] });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(String(rig.port));
    expect(result.stderr).toContain(String(other));
  });

  it("[live-lifecycle AC-35] without flags, the session's port wins over AWH_PORT", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const result = await rig.live("up", [], { env: { AWH_PORT: String(rig.port + 1) } });
    expect(result.status).toBe(0);
    expect(await cliStarts(rig)).toHaveLength(1);
  });

  it("[live-lifecycle AC-36] the supervisor re-checks the port and app of each request", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const replies = await rig.request({
      op: "up",
      targetApp: rig.app,
      port: rig.port + 1,
      requireRemote: false,
      remotePort: rig.remotePort,
      timeoutMs: 2000,
    });
    const result = replies.at(-1) as { result?: { ok?: boolean; error?: string } };
    expect(result.result?.ok).toBe(false);
    expect(result.result?.error).toContain(String(rig.port + 1));
  });

  it("[live-lifecycle AC-36] the supervisor refuses an up --set while its Live is running", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const replies = await rig.request({
      op: "up",
      targetApp: rig.app,
      port: rig.port,
      set: join(rig.dir, "B.als"),
      requireRemote: false,
      remotePort: rig.remotePort,
      timeoutMs: 2000,
    });
    const result = replies.at(-1) as { result?: { ok?: boolean } };
    expect(result.result?.ok).toBe(false);
    expect((await rig.events()).filter((e) => e.event === "live-start")).toHaveLength(1);
  });

  it("[live-lifecycle AC-28] names every path checked when the target app is missing", async () => {
    const rig = await makeLiveRig();
    const missing = join(rig.dir, "Missing.app");
    const result = await rig.live("up", [], { env: { AWH_LIVE_APP: missing } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(missing);
    expect(result.stderr).toContain("--live");
    expect(result.stderr).toContain("AWH_LIVE_APP");
    expect(await rig.events()).toHaveLength(0);
  });

  it("[live-lifecycle AC-29] says how to install extensions-cli when it is missing", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("up", [], { env: { PATH: "/usr/bin:/bin" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("pnpm setup:sdk");
    expect(await rig.events()).toHaveLength(0);
  });

  it("[live-lifecycle AC-29] refuses a node older than 24 for extensions-cli, naming the version", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("up", [], { env: { AWH_FAKE_NODE_VERSION: "v22.20.0" } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("v22.20.0");
    expect(result.stderr).toMatch(/24/);
    expect(await rig.events()).toHaveLength(0);
  });

  it("[live-lifecycle AC-30] fails on a platform other than macOS and starts nothing", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("up", [], { platform: "linux" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/macOS/);
    expect(await rig.events()).toHaveLength(0);
  });

  it("[live-lifecycle AC-2] runs extensions-cli from the extension directory with the storage and temp directories", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const start = (await cliStarts(rig))[0];
    expect(start?.cwd).toBe(EXTENSION_DIR);
    expect(start?.args).toEqual(
      expect.arrayContaining(["run", "--live", rig.app, "--storage-directory", "--temp-directory"]),
    );
    expect(start?.port).toBe(String(rig.port));
  });
});
