import { describe, expect, it } from "vitest";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { componentLine, makeLiveRig, type LiveRig } from "./harness.js";
import { asRecord } from "./record.js";

/**
 * What the supervisor does on its own between commands (requirements.md
 * AC-2 to AC-6): restarting the extension host with backoff, refusing a
 * port someone else holds, following Live's exits and starts, and keeping
 * the run record. Also AC-32, a corrupt record, for status.
 */

const record = async (rig: LiveRig) => asRecord(await rig.readRecord());
const starts = async (rig: LiveRig) =>
  (await rig.events()).filter((e) => e.event === "cli-start").map((e) => e.at);
const log = (rig: LiveRig) =>
  readFile(join(rig.stateDir, "supervisor.log"), "utf8").catch(() => "");

async function attached(rig: LiveRig): Promise<void> {
  const result = await rig.live("up");
  expect(result.status).toBe(0);
}

describe("live supervisor", { timeout: 30_000 }, () => {
  it("[live-lifecycle AC-2] after extensions-cli exits, stops the host it left, starts a new one, and logs the restart at warn level", async () => {
    const rig = await makeLiveRig();
    await attached(rig);
    const rec = await record(rig);
    if (!rec?.cli || !rec.host) throw new Error("no recorded extensions-cli and host");
    const oldHost = rec.host.pid;
    process.kill(rec.cli.pid, "SIGKILL");
    const fresh = await rig.waitFor("a new recorded host that answers", async () => {
      const now = await record(rig);
      return now?.host && now.host.pid !== oldHost && (await rig.ping())?.bridge?.kind === "sdk"
        ? now.host.pid
        : undefined;
    });
    expect(rig.alive(oldHost)).toBe(false);
    expect(rig.alive(fresh)).toBe(true);
    const lines = (await log(rig)).split("\n");
    expect(lines.some((l) => /warn/i.test(l) && /extensions-cli/.test(l))).toBe(true);
    expect(lines.some((l) => l.includes("Connected to Live"))).toBe(true);
  });

  // Waits of 400, 800 and 1600 ms, then the 1600 ms cap: wide enough that
  // poll quantization and process start-up on a loaded runner cannot blur
  // doubling into a fixed wait.
  const BACKOFF = { backoffMs: 400, backoffMaxMs: 1600 };

  it("[live-lifecycle AC-2] does not start extensions-cli before Live runs, and doubles the wait between failed attempts up to the cap", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connect: "never", connectMs: 20 });
    const up = await rig.live("up", ["--timeout", "10"], { timings: BACKOFF });
    expect(up.status).not.toBe(0);
    const liveAt = (await rig.events()).find((e) => e.event === "live-start")?.at ?? Infinity;
    const at = await starts(rig);
    expect(at[0]).toBeGreaterThanOrEqual(liveAt);
    const gaps = at.slice(1).map((t, i) => t - (at[i] ?? t));
    // Each gap also holds a fixed overhead (the connect time, start-up, a
    // poll); differences between gaps cancel it.
    const waits = [400, 800, 1600, 1600];
    expect(gaps.length).toBeGreaterThanOrEqual(waits.length);
    waits.forEach((wait, i) => expect(gaps[i] ?? 0).toBeGreaterThanOrEqual(wait * 0.9));
    expect((gaps[1] ?? 0) - (gaps[0] ?? 0)).toBeGreaterThanOrEqual(200);
    expect((gaps[2] ?? 0) - (gaps[1] ?? 0)).toBeGreaterThanOrEqual(400);
    expect(Math.abs((gaps[3] ?? 0) - (gaps[2] ?? 0))).toBeLessThan(600);
  });

  it("[live-lifecycle AC-2] resets the wait to its start once the gateway has attached", async () => {
    const rig = await makeLiveRig();
    // Fail until the wait reaches its cap, then connect.
    await rig.setBehaviour({ connect: "never", connectMs: 20 });
    const up = rig.live("up", ["--timeout", "20"], { timings: BACKOFF });
    await rig.waitFor(
      "the wait to reach its cap",
      async () => ((await starts(rig)).length >= 4 ? true : undefined),
      15_000,
    );
    await rig.setBehaviour({ connectMs: 20 });
    expect((await up).status).toBe(0);
    const rec = await record(rig);
    if (!rec?.cli) throw new Error("no recorded extensions-cli");
    const before = (await starts(rig)).length;
    const killedAt = Date.now();
    process.kill(rec.cli.pid, "SIGKILL");
    await rig.waitFor("a restart", async () =>
      (await starts(rig)).length > before ? true : undefined,
    );
    // A reset wait (400 ms) plus the stop grace and a few polls stays well
    // under the 1600 ms a wait left at the cap would take.
    expect(((await starts(rig)).at(-1) ?? 0) - killedAt).toBeLessThan(1300);
  });

  it("[live-lifecycle AC-3] stops its host and logs the holder's command line when another process holds the port", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ gate: true });
    const up = rig.live("up", ["--timeout", "5"]);
    await rig.waitFor("extensions-cli to start", async () =>
      (await starts(rig)).length > 0 ? true : undefined,
    );
    const holder = await rig.occupyPort(true);
    await rig.openGate();
    await up;
    const pidWord = new RegExp(`\\b${holder.pid}\\b`);
    await rig.waitFor("a warn line naming the holder and its command line", async () =>
      (await log(rig))
        .split("\n")
        .some((l) => /warn/i.test(l) && pidWord.test(l) && l.includes(holder.marker))
        ? true
        : undefined,
    );
    const clis = (await rig.events()).filter((e) => e.event === "cli-start");
    expect(clis.length).toBeGreaterThan(0);
    await rig.waitFor("its own extensions-cli processes to be stopped", async () =>
      clis.every((c) => typeof c.pid === "number" && !rig.alive(c.pid)) ? true : undefined,
    );
    expect(rig.alive(holder.pid)).toBe(true);
  });

  it("[live-lifecycle AC-4] stops the extension host within 5 s of Live exiting", async () => {
    const rig = await makeLiveRig();
    await attached(rig);
    const rec = await record(rig);
    if (!rec?.live || !rec.host) throw new Error("no recorded Live and host");
    process.kill(rec.live.pid, "SIGKILL");
    const killedAt = Date.now();
    await rig.waitFor(
      "the host to exit",
      async () => (rig.alive(rec.host?.pid ?? -1) ? undefined : true),
      5000,
    );
    expect(Date.now() - killedAt).toBeLessThanOrEqual(5000);
    expect(await rig.ping()).toBeUndefined();
  });

  it("[live-lifecycle AC-5] attaches to a Live that starts again, recording it as not launched", async () => {
    const rig = await makeLiveRig();
    await attached(rig);
    const first = await record(rig);
    if (!first?.live) throw new Error("no recorded Live");
    process.kill(first.live.pid, "SIGKILL");
    await rig.waitFor("the gateway to go down", async () =>
      (await rig.ping()) === undefined ? true : undefined,
    );
    const again = await rig.startLive();
    await rig.waitFor("the gateway to answer for the new Live", async () => {
      const rec = await record(rig);
      return rec?.live?.pid === again && rec.host?.forLive.pid === again && (await rig.ping())
        ? true
        : undefined;
    });
    expect((await record(rig))?.live?.launched).toBe(false);
  });

  it("[live-lifecycle AC-6] rewrites a deleted or corrupt run record within 5 s", async () => {
    const rig = await makeLiveRig();
    await attached(rig);
    const file = join(rig.stateDir, "session.json");
    await rm(file);
    await rig.waitFor(
      "the record to come back",
      async () => (await record(rig)) ?? undefined,
      5000,
    );
    await writeFile(file, "{not json");
    await rig.waitFor(
      "the record to be repaired",
      async () => (await record(rig)) ?? undefined,
      5000,
    );
    expect((await record(rig))?.port).toBe(rig.port);
  });

  it("[live-lifecycle AC-6] keeps running when Live exits and no command ends it", async () => {
    const rig = await makeLiveRig();
    await attached(rig);
    const rec = await record(rig);
    if (!rec?.live) throw new Error("no recorded Live");
    process.kill(rec.live.pid, "SIGKILL");
    await rig.waitFor("the gateway to go down", async () =>
      (await rig.ping()) === undefined ? true : undefined,
    );
    expect((await rig.request({ op: "status" })).length).toBeGreaterThan(0);
    expect(rig.alive(rec.supervisor.pid)).toBe(true);
  });

  it("[live-lifecycle AC-32] status warns about a corrupt run record, names it, and treats it as missing", async () => {
    const rig = await makeLiveRig();
    const file = join(rig.stateDir, "session.json");
    await writeFile(file, "{not json");
    const result = await rig.live("status");
    expect(result.stderr).toMatch(/warning/i);
    expect(result.stderr).toContain(file);
    expect(componentLine(result.stdout, "Supervisor")).toMatch(/^Supervisor\s+down\b/);
  });
});
