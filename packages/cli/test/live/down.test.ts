import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TEST_TIMINGS, makeLiveRig, spawnSleeper, type LiveRig } from "./harness.js";
import { asRecord, type RunRecord } from "./record.js";

/**
 * `awh live down` (requirements.md AC-22 to AC-27, AC-30, AC-32, AC-35,
 * AC-38): which Live it quits and how, what it leaves running when Live
 * will not quit, and cleaning up after a supervisor that died.
 */

const record = async (rig: LiveRig) => asRecord(await rig.readRecord());
const eventAt = async (rig: LiveRig, event: string) =>
  (await rig.events()).find((e) => e.event === event)?.at;
const has = async (rig: LiveRig, event: string) => (await eventAt(rig, event)) !== undefined;

async function launched(
  rig: LiveRig,
): Promise<RunRecord & Required<Pick<RunRecord, "live" | "host">>> {
  expect((await rig.live("up")).status).toBe(0);
  const rec = await record(rig);
  if (!rec?.live || !rec.host) throw new Error("no recorded Live and host");
  return { ...rec, live: rec.live, host: rec.host };
}

async function adopted(rig: LiveRig): Promise<number> {
  const pid = await rig.startLive();
  expect((await rig.live("up")).status).toBe(0);
  return pid;
}

describe("awh live down", { timeout: 30_000 }, () => {
  it("[live-lifecycle AC-22] quits a Live that up launched normally, by its app name, then stops the host", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    const result = await rig.live("down");
    expect(result.status).toBe(0);
    expect(await has(rig, "live-quit")).toBe(true);
    expect(await has(rig, "live-terminated")).toBe(false);
    const osa = (await rig.events()).find((e) => e.event === "osascript");
    expect(osa?.name).toBe("Fake Live");
    expect(Number(osa?.seconds)).toBeLessThan(60);
    expect(rig.alive(rec.host.pid)).toBe(false);
    await rig.waitFor("the supervisor to exit", async () =>
      rig.alive(rec.supervisor.pid) ? undefined : true,
    );
    expect(await rig.ping()).toBeUndefined();
  });

  it("[live-lifecycle AC-22] with --quit-live, quits an adopted Live too", async () => {
    const rig = await makeLiveRig();
    const pid = await adopted(rig);
    const result = await rig.live("down", ["--quit-live"]);
    expect(result.status).toBe(0);
    expect(rig.alive(pid)).toBe(false);
    expect(await has(rig, "live-quit")).toBe(true);
  });

  it("[live-lifecycle AC-35] a successful down removes the run record", async () => {
    const rig = await makeLiveRig();
    await launched(rig);
    expect((await rig.live("down")).status).toBe(0);
    expect(existsSync(join(rig.stateDir, "session.json"))).toBe(false);
  });

  it("[live-lifecycle AC-23] when the quit times out, leaves everything running and says Live is probably on a dialog", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    await rig.setBehaviour({ quit: "dialog" });
    const result = await rig.live("down", ["--timeout", "5"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/dialog/i);
    expect(result.stderr).not.toMatch(/cancel/i);
    expect(rig.alive(rec.live.pid)).toBe(true);
    expect(rig.alive(rec.host.pid)).toBe(true);
    expect((await rig.ping())?.bridge?.kind).toBe("sdk");
  });

  it("[live-lifecycle AC-23] when the quit is cancelled, leaves everything running and says so", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    await rig.setBehaviour({ quit: "cancel" });
    const result = await rig.live("down");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/cancel/i);
    expect(result.stderr).not.toMatch(/dialog/i);
    expect(rig.alive(rec.live.pid)).toBe(true);
    expect(rig.alive(rec.host.pid)).toBe(true);
  });

  it("[live-lifecycle AC-24] leaves a Live it adopted running and stops only the host", async () => {
    const rig = await makeLiveRig();
    const pid = await adopted(rig);
    const host = (await record(rig))?.host?.pid ?? -1;
    const result = await rig.live("down");
    expect(result.status).toBe(0);
    expect(rig.alive(pid)).toBe(true);
    expect(rig.alive(host)).toBe(false);
    expect(await has(rig, "osascript")).toBe(false);
  });

  it("[live-lifecycle AC-24] ends the session and exits 0 when the session's Live has already gone", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    process.kill(rec.live.pid, "SIGKILL");
    await rig.waitFor("the host to stop", async () => (rig.alive(rec.host.pid) ? undefined : true));
    const result = await rig.live("down");
    expect(result.status).toBe(0);
    await rig.waitFor("the supervisor to exit", async () =>
      rig.alive(rec.supervisor.pid) ? undefined : true,
    );
    expect(await has(rig, "osascript")).toBe(false);
  });

  it("[live-lifecycle AC-25] --force asks for a normal quit first and ends Live only at the force point", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    await rig.setBehaviour({ quit: "dialog" });
    const result = await rig.live("down", ["--force", "--timeout", "15"]);
    expect(result.status).toBe(0);
    const osa = (await rig.events()).find((e) => e.event === "osascript");
    const ended = await eventAt(rig, "live-terminated");
    if (osa === undefined || ended === undefined)
      throw new Error("no quit request, or Live not ended");
    // Ended at the force point: not at once, and not at the AppleScript timeout.
    // osascript logs once it has started, up to a few hundred ms after the
    // supervisor spawned it and began timing the force point.
    expect(ended - osa.at).toBeGreaterThanOrEqual(TEST_TIMINGS.forcePointMs - 500);
    expect(ended - osa.at).toBeLessThan(TEST_TIMINGS.forcePointMs + 1500);
    // The quit request was still pending at the force point.
    expect(Number(osa.seconds) * 1000).toBeGreaterThan(TEST_TIMINGS.forcePointMs);
    expect(rig.alive(rec.live.pid)).toBe(false);
  });

  it.each([
    ["at once", { quit: "exit" as const }],
    ["slowly, past the force point, after accepting", { quit: "slow" as const, slowQuitMs: 2500 }],
  ])(
    "[live-lifecycle AC-25] --force never forces a Live that quits normally %s",
    async (_case, behaviour) => {
      const rig = await makeLiveRig();
      await launched(rig);
      await rig.setBehaviour(behaviour);
      const result = await rig.live("down", ["--force", "--timeout", "15"]);
      expect(result.status).toBe(0);
      expect(await has(rig, "live-quit")).toBe(true);
      expect(await has(rig, "live-terminated")).toBe(false);
    },
  );

  it("[live-lifecycle AC-25] --force never overrides a quit cancelled in Live", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    await rig.setBehaviour({ quit: "cancel" });
    const result = await rig.live("down", ["--force", "--timeout", "15"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/cancel/i);
    expect(await has(rig, "live-terminated")).toBe(false);
    expect(rig.alive(rec.live.pid)).toBe(true);
  });

  it("[live-lifecycle AC-25] --force with a timeout too short for the force point fails before acting", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    // The force point is 1 s under test timings, so --force needs at least 6 s.
    const result = await rig.live("down", ["--force", "--timeout", "5"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/timeout/i);
    expect(await has(rig, "osascript")).toBe(false);
    expect(rig.alive(rec.live.pid)).toBe(true);
  });

  it("[live-lifecycle AC-26] --force's help says unsaved changes are lost and crash recovery follows", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("down", ["--help"]);
    const help = result.stdout.replace(/\s+/g, " ");
    expect(help).toMatch(/unsaved changes are lost/i);
    expect(help).toMatch(/crash-recovery dialog on its next start/i);
  });

  it("[live-lifecycle AC-27] with no supervisor, quits the recorded launched Live by the record's app name and stops its host", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    process.kill(rec.supervisor.pid, "SIGKILL");
    const other = await rig.makeApp("Different Live");
    const result = await rig.live("down", [], { env: { AWH_LIVE_APP: other } });
    expect(result.status).toBe(0);
    const osa = (await rig.events()).find((e) => e.event === "osascript");
    expect(osa?.name).toBe("Fake Live");
    expect(rig.alive(rec.live.pid)).toBe(false);
    expect(rig.alive(rec.host.pid)).toBe(false);
  });

  it.each([
    ["times out on a dialog", { quit: "dialog" as const }, /dialog/i, /cancel/i],
    ["is cancelled", { quit: "cancel" as const }, /cancel/i, /dialog/i],
  ])(
    "[live-lifecycle AC-27] with no supervisor, when the quit %s, leaves Live running but still stops the host",
    async (_case, behaviour, says, notSays) => {
      const rig = await makeLiveRig();
      const rec = await launched(rig);
      process.kill(rec.supervisor.pid, "SIGKILL");
      await rig.setBehaviour(behaviour);
      const result = await rig.live("down", ["--timeout", "5"]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(says);
      expect(result.stderr).not.toMatch(notSays);
      expect(await has(rig, "osascript")).toBe(true);
      expect(rig.alive(rec.live.pid)).toBe(true);
      expect(rig.alive(rec.host.pid)).toBe(false);
    },
  );

  it("[live-lifecycle AC-27] with no supervisor and no record, stops nothing and names the process holding the port", async () => {
    const rig = await makeLiveRig();
    const holder = await rig.occupyPort(false);
    const result = await rig.live("down");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(String(holder.pid));
    expect(rig.alive(holder.pid)).toBe(true);
  });

  it("[live-lifecycle AC-27] [live-lifecycle AC-38] never acts on a Live found by name alone, and says it is not verified", async () => {
    const rig = await makeLiveRig();
    const pid = await rig.startLive();
    const result = await rig.live("down", ["--quit-live"]);
    expect(rig.alive(pid)).toBe(true);
    expect(await has(rig, "osascript")).toBe(false);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/not verified/i);
  });

  it("[live-lifecycle AC-27] never signals a recorded Live or host whose PID now belongs to another process", async () => {
    const rig = await makeLiveRig();
    const sleeper = spawnSleeper();
    const reused = { ...rig.identityOf(sleeper.pid ?? -1), startTime: "Thu Jan  1 00:00:00 1970" };
    await writeFile(
      join(rig.stateDir, "session.json"),
      JSON.stringify({
        version: 1,
        targetApp: rig.app,
        port: rig.port,
        extensionDir: rig.extensionDir,
        timeoutMs: 60_000,
        supervisor: reused,
        live: { ...reused, launched: true },
        cli: reused,
        host: { ...reused, forLive: reused },
      }),
    );
    await rig.live("down", ["--force", "--timeout", "15"]);
    expect(rig.alive(sleeper.pid ?? -1)).toBe(true);
    expect(await has(rig, "osascript")).toBe(false);
  });

  it("[live-lifecycle AC-32] warns about a corrupt run record, names it, and treats it as missing", async () => {
    const rig = await makeLiveRig();
    const file = join(rig.stateDir, "session.json");
    await writeFile(file, "{not json");
    const result = await rig.live("down");
    expect(result.stderr).toMatch(/warning/i);
    expect(result.stderr).toContain(file);
    expect(result.status).toBe(0);
  });

  it("[live-lifecycle AC-38] --force on an adopted Live without --quit-live exits non-zero and says why", async () => {
    const rig = await makeLiveRig();
    const pid = await adopted(rig);
    const result = await rig.live("down", ["--force", "--timeout", "15"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/--quit-live/);
    expect(rig.alive(pid)).toBe(true);
  });

  it("[live-lifecycle AC-30] fails on a platform other than macOS and stops nothing", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    const result = await rig.live("down", [], { platform: "linux" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/macOS/);
    expect(rig.alive(rec.supervisor.pid)).toBe(true);
    expect(rig.alive(rec.live.pid)).toBe(true);
  });
});
