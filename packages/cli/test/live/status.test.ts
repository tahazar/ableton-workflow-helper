import { describe, expect, it } from "vitest";
import { createGatewayServer, FakeLiveBridge } from "@awh/core";
import { componentLine, makeLiveRig, type LiveRig } from "./harness.js";
import { asRecord } from "./record.js";

/**
 * `awh live status` (requirements.md AC-18 to AC-21, AC-37): each
 * component's state, the exit code, the fake gateway, the gateway-only
 * check, and a supervisor that is busy or does not answer.
 */

const record = async (rig: LiveRig) => asRecord(await rig.readRecord());

interface StatusJson {
  live: { state: string };
  supervisor: { state: string };
  gateway: { state: string; bridge?: string };
  remote: { state: string; version?: string };
}

const hasState = (v: unknown): boolean =>
  typeof v === "object" && v !== null && "state" in v && typeof v.state === "string";

const isStatusJson = (v: unknown): v is StatusJson =>
  typeof v === "object" &&
  v !== null &&
  "live" in v &&
  hasState(v.live) &&
  "supervisor" in v &&
  hasState(v.supervisor) &&
  "gateway" in v &&
  hasState(v.gateway) &&
  "remote" in v &&
  hasState(v.remote);

async function statusJson(rig: LiveRig): Promise<{ status: number | null; body: StatusJson }> {
  const result = await rig.live("status", [], { global: ["--json"] });
  const body: unknown = JSON.parse(result.stdout);
  if (!isStatusJson(body))
    throw new Error(`status --json printed an unexpected shape: ${result.stdout}`);
  return { status: result.status, body };
}

describe("awh live status", { timeout: 30_000 }, () => {
  it("[live-lifecycle AC-18] [live-lifecycle AC-19] reports an attached session as up and exits 0", async () => {
    const rig = await makeLiveRig();
    expect((await rig.live("up")).status).toBe(0);
    const { status, body } = await statusJson(rig);
    expect(status).toBe(0);
    expect(body.live.state).toBe("up");
    expect(body.supervisor.state).toBe("up");
    expect(body.gateway.state).toBe("up");
    expect(body.gateway.bridge).toBe("sdk");
    expect(body.remote.state).toBe("absent");
  });

  it("[live-lifecycle AC-35] without flags, uses the session's port, so another shell with a different AWH_PORT sees the session", async () => {
    const rig = await makeLiveRig();
    expect((await rig.live("up")).status).toBe(0);
    const result = await rig.live("status", [], { env: { AWH_PORT: String(rig.port + 1) } });
    expect(result.status).toBe(0);
    expect(componentLine(result.stdout, "Gateway")).toMatch(/^Gateway\s+up\b/);
  });

  it("[live-lifecycle AC-18] reports a Remote device that answers as up, with its version", async () => {
    const rig = await makeLiveRig();
    await rig.startRemote("3.1");
    const { body } = await statusJson(rig);
    expect(body.remote.state).toBe("up");
    expect(body.remote.version).toBe("3.1");
  });

  it("[live-lifecycle AC-18] [live-lifecycle AC-19] reports everything down and exits non-zero with no session", async () => {
    const rig = await makeLiveRig();
    const { status, body } = await statusJson(rig);
    expect(status).not.toBe(0);
    expect(body.live.state).toBe("down");
    expect(body.supervisor.state).toBe("down");
    expect(body.gateway.state).toBe("down");
  });

  it("[live-lifecycle AC-18] reports a target-app Live outside any session as unverified", async () => {
    const rig = await makeLiveRig();
    await rig.startLive();
    const { body } = await statusJson(rig);
    expect(body.live.state).toBe("unverified");
  });

  it("[live-lifecycle AC-18] reports another app's Live first, a dead supervisor, and a gateway answering without one as unverified", async () => {
    const rig = await makeLiveRig();
    expect((await rig.live("up")).status).toBe(0);
    const rec = await record(rig);
    if (!rec) throw new Error("no record");
    process.kill(rec.supervisor.pid, "SIGKILL");
    await rig.startLive(await rig.makeApp("Other Live"));
    const { status, body } = await statusJson(rig);
    expect(body.live.state).toBe("other app");
    expect(body.supervisor.state).toBe("dead");
    expect(body.gateway.state).toBe("unverified");
    expect(status).not.toBe(0);
  });

  it("[live-lifecycle AC-18] reports a port held by another process while a supervisor runs as blocked", async () => {
    const rig = await makeLiveRig();
    await rig.setBehaviour({ gate: true });
    const up = rig.live("up", ["--timeout", "5"]);
    await rig.waitFor("extensions-cli to start", async () =>
      (await rig.events()).some((e) => e.event === "cli-start") ? true : undefined,
    );
    await rig.occupyPort(true);
    await rig.openGate();
    expect((await up).status).not.toBe(0);
    const state = await rig
      .waitFor("the gateway to read as blocked", async () => {
        const gateway = (await statusJson(rig)).body.gateway.state;
        return gateway === "blocked" ? gateway : undefined;
      })
      .catch(async () => (await statusJson(rig)).body.gateway.state);
    expect(state).toBe("blocked");
  });

  it("[live-lifecycle AC-18] reports a port held by a process that does not answer /ping as held", async () => {
    const rig = await makeLiveRig();
    await rig.occupyPort(false);
    const { body } = await statusJson(rig);
    expect(body.gateway.state).toBe("held");
  });

  it("[live-lifecycle AC-20] reports the fake gateway as up (fake) and exits 0 when no supervisor runs", async () => {
    const rig = await makeLiveRig();
    const server = createGatewayServer(new FakeLiveBridge(), { port: rig.port });
    await server.start();
    try {
      const result = await rig.live("status");
      expect(result.status).toBe(0);
      expect(componentLine(result.stdout, "Gateway")).toMatch(/^Gateway\s+up \(fake\)/);
      expect(componentLine(result.stdout, "Live")).toMatch(/^Live\s+not checked\b/);
      expect(componentLine(result.stdout, "Supervisor")).toMatch(/^Supervisor\s+not checked\b/);
    } finally {
      await server.stop();
    }
  });

  it("[live-lifecycle AC-20] runs on Linux, which up and down refuse", async () => {
    const rig = await makeLiveRig();
    const server = createGatewayServer(new FakeLiveBridge(), { port: rig.port });
    await server.start();
    try {
      const result = await rig.live("status", [], { platform: "linux" });
      expect(result.status).toBe(0);
      expect(componentLine(result.stdout, "Gateway")).toMatch(/^Gateway\s+up \(fake\)/);
    } finally {
      await server.stop();
    }
  });

  it("[live-lifecycle AC-21] --gateway-only reports answers, others not checked, a caveat, and exits 0", async () => {
    const rig = await makeLiveRig();
    await rig.occupyPort(true);
    const result = await rig.live("status", ["--gateway-only"]);
    expect(result.status).toBe(0);
    expect(componentLine(result.stdout, "Gateway")).toMatch(/^Gateway\s+answers\b/);
    expect(componentLine(result.stdout, "Live")).toMatch(/^Live\s+not checked\b/);
    expect(result.stdout).toMatch(/does not prove/i);
  });

  it("[live-lifecycle AC-21] --gateway-only exits non-zero when nothing answers", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("status", ["--gateway-only"]);
    expect(result.status).not.toBe(0);
    expect(componentLine(result.stdout, "Gateway")).toMatch(/^Gateway\s+down\b/);
  });

  it("[live-lifecycle AC-37] reports busy while a down waits on Live, and down --end-supervisor refuses it", async () => {
    const rig = await makeLiveRig();
    expect((await rig.live("up")).status).toBe(0);
    await rig.setBehaviour({ quit: "dialog" });
    const down = rig.live("down", ["--timeout", "6"]);
    await rig.waitFor("the supervisor to be busy", async () =>
      (await statusJson(rig)).body.supervisor.state === "busy" ? true : undefined,
    );
    const end = await rig.live("down", ["--end-supervisor"]);
    expect(end.status).not.toBe(0);
    expect(end.stderr).toMatch(/busy/i);
    expect((await down).status).not.toBe(0);
  });

  it("[live-lifecycle AC-37] reports a stopped supervisor as unresponsive; down names it; --end-supervisor ends it and finishes the cleanup", async () => {
    const rig = await makeLiveRig();
    expect((await rig.live("up")).status).toBe(0);
    const rec = await record(rig);
    if (!rec?.live || !rec.host) throw new Error("no recorded Live and host");
    process.kill(rec.supervisor.pid, "SIGSTOP");
    expect((await statusJson(rig)).body.supervisor.state).toBe("unresponsive");
    const down = await rig.live("down");
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain(String(rec.supervisor.pid));
    const end = await rig.live("down", ["--end-supervisor"]);
    expect(end.status).toBe(0);
    expect(rig.alive(rec.supervisor.pid)).toBe(false);
    expect(rig.alive(rec.host.pid)).toBe(false);
    expect((await rig.events()).some((e) => e.event === "live-quit")).toBe(true);
  });
});
