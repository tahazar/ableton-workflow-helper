import { describe, expect, it } from "vitest";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLiveRig, type LiveRig } from "./harness.js";
import { asRecord } from "./record.js";

/**
 * What the supervisor does on its own between commands (requirements.md
 * AC-2 to AC-6, AC-32): restarting the extension host, refusing a port
 * someone else holds, following Live's exits and starts, and keeping the
 * run record.
 */

const record = async (rig: LiveRig) => asRecord(await rig.readRecord());
const count = async (rig: LiveRig, event: string) =>
  (await rig.events()).filter((e) => e.event === event).length;

async function attached(rig: LiveRig): Promise<void> {
  const result = await rig.live("up");
  expect(result.status).toBe(0);
}

describe("live supervisor", { timeout: 30_000 }, () => {
  it("[live-lifecycle AC-2] restarts extensions-cli after it exits while Live runs, and logs the restart", async () => {
    const rig = await makeLiveRig();
    await attached(rig);
    const rec = await record(rig);
    if (!rec?.cli) throw new Error("no recorded extensions-cli");
    process.kill(rec.cli.pid, "SIGKILL");
    await rig.waitFor("a second extensions-cli", async () =>
      (await count(rig, "cli-start")) >= 2 ? true : undefined,
    );
    await rig.waitFor("the gateway to answer again", async () =>
      (await rig.ping())?.bridge?.kind === "sdk" ? true : undefined,
    );
    const log = await readFile(join(rig.stateDir, "supervisor.log"), "utf8");
    expect(log).toMatch(/warn/i);
    expect(log).toContain("Connected to Live");
  });

  it("[live-lifecycle AC-2] does not start extensions-cli before Live runs, and backs off between failed attempts", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connect: "never", connectMs: 50 });
    const up = await rig.live("up", ["--timeout", "4"]);
    expect(up.status).not.toBe(0);
    const events = await rig.events();
    const liveStart = events.findIndex((e) => e.event === "live-start");
    const firstCli = events.findIndex((e) => e.event === "cli-start");
    expect(liveStart).toBeGreaterThanOrEqual(0);
    expect(firstCli).toBeGreaterThan(liveStart);
    // 4 s with a 50 ms connect time would allow dozens of attempts without backoff.
    expect(await count(rig, "cli-start")).toBeLessThan(12);
  });

  it("[live-lifecycle AC-3] stops its host and logs the holder when another process takes the port", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connectMs: 600 });
    const up = rig.live("up", ["--timeout", "4"]);
    await rig.waitFor("Live to start", async () =>
      (await count(rig, "live-start")) > 0 ? true : undefined,
    );
    const holder = await rig.occupyPort(true);
    await up;
    await rig.waitFor("the supervisor's log to name the holder", async () => {
      const log = await readFile(join(rig.stateDir, "supervisor.log"), "utf8").catch(() => "");
      return log.includes(String(holder.pid)) ? true : undefined;
    });
    const hosts = (await rig.events()).filter((e) => e.event === "host-start");
    await rig.waitFor("its own host to be stopped", async () =>
      hosts.every((h) => typeof h.pid === "number" && !rig.alive(h.pid)) ? true : undefined,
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
      "the gateway to stop answering",
      async () => ((await rig.ping()) === undefined ? true : undefined),
      5000,
    );
    expect(Date.now() - killedAt).toBeLessThanOrEqual(5000);
    expect(rig.alive(rec.host.pid)).toBe(false);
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
    const status = await rig.request({ op: "status" });
    expect(status.length).toBeGreaterThan(0);
    expect(rig.alive(rec.supervisor.pid)).toBe(true);
  });

  it("[live-lifecycle AC-32] a corrupt run record warns, names the file, and counts as missing", async () => {
    const rig = await makeLiveRig();
    const file = join(rig.stateDir, "session.json");
    await writeFile(file, "{not json");
    const result = await rig.live("status");
    expect(result.stderr).toMatch(/warning/i);
    expect(result.stderr).toContain(file);
    expect(result.stdout).toMatch(/supervisor\b.*\bdown\b/i);
  });
});
