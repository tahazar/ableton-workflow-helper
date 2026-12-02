import { describe, expect, it } from "vitest";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  componentLine,
  makeLiveRig,
  oldNodeOnPath,
  spawnSleeper,
  type Identity,
  type LiveRig,
} from "./harness.js";
import { asRecord, lastResult } from "./record.js";

/**
 * `awh live up` (requirements.md AC-1, AC-7 to AC-17, AC-28 to AC-30,
 * AC-34 to AC-37), against fakes of Live, open, osascript, extensions-cli
 * and ps (design.md, "Tests").
 */

const record = async (rig: LiveRig) => asRecord(await rig.readRecord());
const count = async (rig: LiveRig, event: string) =>
  (await rig.events()).filter((e) => e.event === event).length;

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
    const result = await rig.live("up", ["--set", set]);
    expect(result.status).toBe(0);
    expect(componentLine(result.stdout, "Live")).toMatch(/^Live\s+up\b/);
    expect(componentLine(result.stdout, "Supervisor")).toMatch(/^Supervisor\s+up\b/);
    expect(componentLine(result.stdout, "Gateway")).toMatch(/^Gateway\s+up\b/);
    expect(componentLine(result.stdout, "AWH Remote")).toMatch(/^AWH\sRemote\s+absent\b/);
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
    expect(await count(rig, "live-start")).toBe(1);
  });

  it("[live-lifecycle AC-9] starts nothing when the session is already attached", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const before = await count(rig, "cli-start");
    const again = await rig.live("up");
    expect(again.status).toBe(0);
    expect(componentLine(again.stdout, "Gateway")).toMatch(/^Gateway\s+up\b/);
    expect(await count(rig, "cli-start")).toBe(before);
    expect(await count(rig, "live-start")).toBe(1);
  });

  it("[live-lifecycle AC-7] [live-lifecycle AC-10] with --require-remote, waits for a Remote device that answers and reports its version", async () => {
    const rig = await makeLiveRig();
    await rig.startRemote("3.1");
    const result = await rig.live("up", ["--require-remote"]);
    expect(result.status).toBe(0);
    expect(componentLine(result.stdout, "AWH Remote")).toMatch(/^AWH\sRemote\s+up\b.*\b3\.1\b/);
  });

  it("[live-lifecycle AC-10] waits for a running session to attach rather than starting another", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connectMs: 1500 });
    const first = rig.live("up");
    await rig.waitFor("the supervisor's socket", async () =>
      (await rig.request({ op: "status" }).catch(() => [])).length > 0 ? true : undefined,
    );
    const second = await rig.live("up");
    expect(second.status).toBe(0);
    expect((await first).status).toBe(0);
    expect(await count(rig, "cli-start")).toBe(1);
  });

  it("[live-lifecycle AC-11] refuses --set while Live is running and opens nothing", async () => {
    const rig = await makeLiveRig();
    await rig.startLive();
    const result = await rig.live("up", ["--set", join(rig.dir, "Other.als")]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/awh live down/);
    expect(await count(rig, "live-start")).toBe(1);
    expect(await count(rig, "cli-start")).toBe(0);
  });

  it("[live-lifecycle AC-12] refuses while a Live from another app runs, naming it, even with a session attached", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const suite = await rig.makeApp("Other Live");
    const otherPid = await rig.startLive(suite);
    const clisBefore = await count(rig, "cli-start");
    const result = await rig.live("up");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${suite}/Contents/MacOS/Live`);
    expect(result.stderr).toContain(String(otherPid));
    expect(await count(rig, "cli-start")).toBe(clisBefore);
    expect(await count(rig, "live-start")).toBe(2);
  });

  it("[live-lifecycle AC-13] [live-lifecycle AC-8] stops a host left by a dead supervisor and keeps the launched flag", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const rec = await record(rig);
    if (!rec?.host) throw new Error("no recorded host");
    process.kill(rec.supervisor.pid, "SIGKILL");
    const oldHost = rec.host.pid;
    const result = await rig.live("up");
    expect(result.status).toBe(0);
    expect(rig.alive(oldHost)).toBe(false);
    const after = await record(rig);
    expect(after?.host?.pid).not.toBe(oldHost);
    expect(after?.live?.launched).toBe(true);
  });

  it.each([
    [
      "a start time that does not match",
      (id: { startTime: string; exe: string }) => ({
        ...id,
        startTime: "Thu Jan  1 00:00:00 1970",
      }),
    ],
    [
      "an executable that does not match",
      (id: { startTime: string; exe: string }) => ({ ...id, exe: "/elsewhere/node" }),
    ],
  ])(
    "[live-lifecycle AC-13] never signals a recorded host whose PID now belongs to another process (%s)",
    async (_case, alter) => {
      const rig = await makeLiveRig();
      const sleeper = spawnSleeper();
      const identity = alter(rig.identityOf(sleeper.pid ?? -1));
      await writeFile(
        join(rig.stateDir, "session.json"),
        JSON.stringify({
          version: 1,
          targetApp: rig.app,
          port: rig.port,
          extensionDir: rig.extensionDir,
          timeoutMs: 60_000,
          supervisor: identity,
          cli: identity,
          host: { ...identity, forLive: identity },
        }),
      );
      const result = await rig.live("up");
      expect(result.status).toBe(0);
      expect(rig.alive(sleeper.pid ?? -1)).toBe(true);
    },
  );

  it("[live-lifecycle AC-14] refuses when an unrelated process holds the gateway port, naming it and its command line", async () => {
    const rig = await makeLiveRig();
    const holder = await rig.occupyPort(false);
    const result = await rig.live("up");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(new RegExp(`\\b${holder.pid}\\b`));
    expect(result.stderr).toContain(holder.marker);
    expect(rig.alive(holder.pid)).toBe(true);
    expect(await count(rig, "cli-start")).toBe(0);
  });

  it("[live-lifecycle AC-15] times out naming the gateway and its log, and leaves the session running", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connect: "never" });
    const result = await rig.live("up", ["--timeout", "5"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/gateway/i);
    expect(result.stderr).toContain("supervisor.log");
    const rec = await record(rig);
    expect(rec && rig.alive(rec.supervisor.pid)).toBe(true);
    expect(rec?.live && rig.alive(rec.live.pid)).toBe(true);
    const later = await count(rig, "cli-start");
    await rig.waitFor("the supervisor to keep retrying", async () =>
      (await count(rig, "cli-start")) > later ? true : undefined,
    );
  });

  it("[live-lifecycle AC-16] a timeout blames a start-up dialog, points at status and down, and never suggests --force", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ connect: "never" });
    const result = await rig.live("up", ["--timeout", "5"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/dialog/i);
    expect(result.stderr).toContain("awh live status");
    expect(result.stderr).toContain("awh live down");
    expect(result.stderr).not.toContain("--force");
  });

  it("[live-lifecycle AC-16] a timeout while the port is blocked names the holder instead", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ gate: true });
    const up = rig.live("up", ["--timeout", "5"]);
    await rig.waitFor("extensions-cli to start", async () =>
      (await count(rig, "cli-start")) > 0 ? true : undefined,
    );
    const holder = await rig.occupyPort(true);
    await rig.openGate();
    const result = await up;
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(new RegExp(`\\b${holder.pid}\\b`));
    expect(result.stderr).toContain(holder.marker);
    expect(result.stderr).not.toMatch(/dialog/i);
    expect(result.stderr).toContain("awh live status");
    expect(result.stderr).toContain("awh live down");
    expect(result.stderr).not.toContain("--force");
  });

  it("[live-lifecycle AC-15] [live-lifecycle AC-16] with --require-remote, a silent Remote device fails up and is named", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("up", ["--require-remote", "--timeout", "5"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/AWH Remote/);
    expect(result.stderr).toMatch(/device/i);
    expect(result.stderr).not.toMatch(/dialog/i);
    expect(result.stderr).toContain("awh live status");
    expect(result.stderr).not.toContain("--force");
    expect((await rig.ping())?.bridge?.kind).toBe("sdk");
  });

  it("[live-lifecycle AC-17] [live-lifecycle AC-7] without --set opens Live's default Set; a silent Remote device is absent and no error", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("up");
    expect(result.status).toBe(0);
    expect((await rig.events()).find((e) => e.event === "live-start")?.set).toBeNull();
    expect(componentLine(result.stdout, "AWH Remote")).toMatch(/^AWH\sRemote\s+absent\b/);
  });

  it("[live-lifecycle AC-1] two up calls at once leave one supervisor and one extension host", async () => {
    const rig = await makeLiveRig();
    const [a, b] = await Promise.all([rig.live("up"), rig.live("up")]);
    expect(a.status).toBe(0);
    expect(b.status).toBe(0);
    await rig.waitFor("the losing supervisor to exit", async () =>
      rig.supervisorPids().length === 1 ? true : undefined,
    );
    expect(await count(rig, "cli-start")).toBe(1);
    expect(await count(rig, "live-start")).toBe(1);
  });

  async function writeLock(rig: LiveRig, identity: Identity): Promise<void> {
    await writeFile(
      join(rig.stateDir, "supervisor.lock"),
      JSON.stringify({ ...identity, nonce: "stale", role: "supervisor" }),
    );
  }

  it("[live-lifecycle AC-1] a lock left by a supervisor that died does not stop a new session", async () => {
    const rig = await makeLiveRig();
    const holder = spawnSleeper();
    const identity = rig.identityOf(holder.pid ?? -1);
    holder.kill("SIGKILL");
    await rig.waitFor("the holder to exit", async () =>
      rig.alive(identity.pid) ? undefined : true,
    );
    await writeLock(rig, identity);
    const result = await rig.live("up");
    expect(result.status).toBe(0);
    expect((await record(rig))?.supervisor.pid).not.toBe(identity.pid);
  });

  it("[live-lifecycle AC-1] a lock naming a reused PID with another start time counts as stale, and that process is left alone", async () => {
    const rig = await makeLiveRig();
    const holder = spawnSleeper();
    const identity = rig.identityOf(holder.pid ?? -1);
    await writeLock(rig, { ...identity, startTime: "Thu Jan  1 00:00:00 1970" });
    const result = await rig.live("up");
    expect(result.status).toBe(0);
    expect((await record(rig))?.supervisor.pid).not.toBe(identity.pid);
    expect(rig.alive(identity.pid)).toBe(true);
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
    expect(await count(rig, "cli-start")).toBe(0);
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
    expect(await count(rig, "cli-start")).toBe(1);
  });

  it("[live-lifecycle AC-35] an explicit --live that differs from the session's fails naming both", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const other = await rig.makeApp("Other Live");
    const result = await rig.live("up", ["--live", other]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(other);
    expect(result.stderr).toContain(rig.app);
  });

  it("[live-lifecycle AC-36] the supervisor re-checks for another app's Live when a request arrives", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const other = await rig.makeApp("Other Live");
    await rig.startLive(other);
    const sentAt = Date.now();
    const result = lastResult(
      await rig.request({
        op: "up",
        targetApp: rig.app,
        port: rig.port,
        requireRemote: false,
        remotePort: rig.remotePort,
        timeoutMs: 8000,
      }),
    );
    // Refused on arrival, not after waiting out the request's timeout.
    expect(Date.now() - sentAt).toBeLessThan(1500);
    expect(result?.ok).toBe(false);
    expect(result?.error).toContain(other);
  });

  it("[live-lifecycle AC-36] the supervisor re-checks the port of each request, naming both", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const result = lastResult(
      await rig.request({
        op: "up",
        targetApp: rig.app,
        port: rig.port + 1,
        requireRemote: false,
        remotePort: rig.remotePort,
        timeoutMs: 2000,
      }),
    );
    expect(result?.ok).toBe(false);
    expect(result?.error).toContain(String(rig.port + 1));
    expect(result?.error).toContain(String(rig.port));
  });

  it("[live-lifecycle AC-36] the supervisor refuses an up --set while its Live is running", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const result = lastResult(
      await rig.request({
        op: "up",
        targetApp: rig.app,
        port: rig.port,
        set: join(rig.dir, "B.als"),
        requireRemote: false,
        remotePort: rig.remotePort,
        timeoutMs: 2000,
      }),
    );
    expect(result?.ok).toBe(false);
    expect(await count(rig, "live-start")).toBe(1);
  });

  it("[live-lifecycle AC-37] exits at once, naming it, when the supervisor does not answer", async () => {
    const rig = await makeLiveRig();
    await upAttached(rig);
    const rec = await record(rig);
    if (!rec) throw new Error("no record");
    process.kill(rec.supervisor.pid, "SIGSTOP");
    const started = Date.now();
    const result = await rig.live("up", ["--timeout", "30"]);
    expect(result.status).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.stderr).toContain(String(rec.supervisor.pid));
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
    await rm(join(rig.dir, "bin", "extensions-cli"));
    const result = await rig.live("up", [], {
      env: { PATH: `${join(rig.dir, "bin")}:/usr/bin:/bin` },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("pnpm setup:sdk");
    expect(await rig.events()).toHaveLength(0);
  });

  it("[live-lifecycle AC-29] refuses a node older than 24 for extensions-cli, naming the version", async () => {
    const rig = await makeLiveRig();
    const path = await oldNodeOnPath(rig, "v22.20.0");
    const result = await rig.live("up", [], { env: { PATH: path } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("v22.20.0");
    expect(result.stderr).toMatch(/\b24\b/);
    expect(await rig.events()).toHaveLength(0);
  });

  it("refuses an extension that is not built, naming the path and the build command (design.md, up step 7)", async () => {
    const rig = await makeLiveRig();
    await rm(join(rig.extensionDir, "dist"), { recursive: true });
    const result = await rig.live("up");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(rig.extensionDir);
    expect(result.stderr).toContain("pnpm build:extension");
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
    const start = (await rig.events()).find((e) => e.event === "cli-start");
    expect(start?.cwd).toBe(rig.extensionDir);
    const args = Array.isArray(start?.args) ? start.args.map(String) : [];
    const valueOf = (flag: string) => args[args.indexOf(flag) + 1];
    expect(args[0]).toBe("run");
    expect(valueOf("--live")).toBe(rig.app);
    expect(valueOf("--storage-directory")).toBe(".dev/storage");
    expect(valueOf("--temp-directory")).toBe(".dev/temp");
    expect(start?.port).toBe(String(rig.port));
  });
});
