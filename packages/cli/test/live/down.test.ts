import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { makeLiveRig, type LiveRig } from "./harness.js";
import { asRecord } from "./record.js";

/**
 * `awh live down` (requirements.md AC-22 to AC-27, AC-30, AC-35, AC-38):
 * which Live it quits, how, what it leaves running when Live will not
 * quit, and cleaning up after a supervisor that died.
 */

const record = async (rig: LiveRig) => asRecord(await rig.readRecord());
const has = async (rig: LiveRig, event: string) =>
  (await rig.events()).some((e) => e.event === event);

async function launched(rig: LiveRig): Promise<NonNullable<Awaited<ReturnType<typeof record>>>> {
  expect((await rig.live("up")).status).toBe(0);
  const rec = await record(rig);
  if (!rec?.live || !rec.host) throw new Error("no recorded Live and host");
  return rec;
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
    expect(rig.alive(rec.host?.pid ?? -1)).toBe(false);
    expect(rig.alive(rec.supervisor.pid)).toBe(false);
    expect(await rig.ping()).toBeUndefined();
  });

  it("[live-lifecycle AC-35] a successful down removes the run record, so a later up may use another port", async () => {
    const rig = await makeLiveRig();
    await launched(rig);
    expect((await rig.live("down")).status).toBe(0);
    expect(existsSync(join(rig.stateDir, "session.json"))).toBe(false);
  });

  it("[live-lifecycle AC-23] leaves everything running and says Live is probably on a dialog when the quit times out", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    await rig.setBehaviour({ quit: "dialog" });
    const result = await rig.live("down", ["--timeout", "5"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/dialog/i);
    expect(rig.alive(rec.live?.pid ?? -1)).toBe(true);
    expect(rig.alive(rec.host?.pid ?? -1)).toBe(true);
    expect((await rig.ping())?.bridge?.kind).toBe("sdk");
  });

  it("[live-lifecycle AC-23] leaves everything running and says the quit was cancelled", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    await rig.setBehaviour({ quit: "cancel" });
    const result = await rig.live("down");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/cancel/i);
    expect(rig.alive(rec.live?.pid ?? -1)).toBe(true);
    expect(rig.alive(rec.host?.pid ?? -1)).toBe(true);
  });

  it("[live-lifecycle AC-24] leaves a Live it adopted running and stops only the host", async () => {
    const rig = await makeLiveRig();
    const pid = await rig.startLive();
    expect((await rig.live("up")).status).toBe(0);
    const host = (await record(rig))?.host?.pid ?? -1;
    const result = await rig.live("down");
    expect(result.status).toBe(0);
    expect(rig.alive(pid)).toBe(true);
    expect(rig.alive(host)).toBe(false);
    expect(await has(rig, "osascript")).toBe(false);
  });

  it("[live-lifecycle AC-24] with --quit-live quits an adopted Live too", async () => {
    const rig = await makeLiveRig();
    const pid = await rig.startLive();
    expect((await rig.live("up")).status).toBe(0);
    const result = await rig.live("down", ["--quit-live"]);
    expect(result.status).toBe(0);
    expect(rig.alive(pid)).toBe(false);
    expect(await has(rig, "live-quit")).toBe(true);
  });

  it("[live-lifecycle AC-25] --force ends Live at the force point when it sits on a dialog", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    await rig.setBehaviour({ quit: "dialog" });
    const result = await rig.live("down", ["--force", "--timeout", "15"]);
    expect(result.status).toBe(0);
    expect(await has(rig, "live-terminated")).toBe(true);
    expect(rig.alive(rec.live?.pid ?? -1)).toBe(false);
  });

  it("[live-lifecycle AC-25] --force never overrides a quit cancelled in Live", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    await rig.setBehaviour({ quit: "cancel" });
    const result = await rig.live("down", ["--force", "--timeout", "15"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/cancel/i);
    expect(await has(rig, "live-terminated")).toBe(false);
    expect(rig.alive(rec.live?.pid ?? -1)).toBe(true);
  });

  it("[live-lifecycle AC-25] --force with a timeout too short to reach the force point fails before acting", async () => {
    const rig = await makeLiveRig();
    const rec = await launched(rig);
    const result = await rig.live("down", ["--force", "--timeout", "5"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/timeout/i);
    expect(await has(rig, "osascript")).toBe(false);
    expect(rig.alive(rec.live?.pid ?? -1)).toBe(true);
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
    expect(rig.alive(rec.live?.pid ?? -1)).toBe(false);
    expect(rig.alive(rec.host?.pid ?? -1)).toBe(false);
  });

  it("[live-lifecycle AC-27] with no supervisor and no record, stops nothing and names the process holding the port", async () => {
    const rig = await makeLiveRig();
    const holder = await rig.occupyPort(false);
    const result = await rig.live("down");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(String(holder.pid));
    expect(rig.alive(holder.pid)).toBe(true);
  });

  it("[live-lifecycle AC-27] never acts on a Live found by name alone", async () => {
    const rig = await makeLiveRig();
    const pid = await rig.startLive();
    const result = await rig.live("down", ["--quit-live"]);
    expect(rig.alive(pid)).toBe(true);
    expect(await has(rig, "osascript")).toBe(false);
    expect(result.status).not.toBe(0);
  });

  it("[live-lifecycle AC-38] --force on an adopted Live without --quit-live exits non-zero and says why", async () => {
    const rig = await makeLiveRig();
    const pid = await rig.startLive();
    expect((await rig.live("up")).status).toBe(0);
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
    expect(rig.alive(rec.live?.pid ?? -1)).toBe(true);
  });
});
