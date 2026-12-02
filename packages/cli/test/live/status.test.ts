import { describe, expect, it } from "vitest";
import { createGatewayServer, FakeLiveBridge } from "@awh/core";
import { makeLiveRig, type LiveRig } from "./harness.js";
import { asRecord } from "./record.js";

/**
 * `awh live status` (requirements.md AC-18 to AC-21, AC-37): the state of
 * each component, the exit code, the fake gateway, the gateway-only
 * check, and a supervisor that is busy or does not answer.
 */

const record = async (rig: LiveRig) => asRecord(await rig.readRecord());

interface StatusJson {
  live: { state: string };
  supervisor: { state: string };
  gateway: { state: string; bridge?: string };
  remote: { state: string };
}

async function statusJson(
  rig: LiveRig,
  args: string[] = [],
): Promise<{ status: number | null; body: StatusJson }> {
  const result = await rig.live("status", ["--remote-port", String(rig.remotePort), ...args], {
    global: ["--json"],
  });
  return { status: result.status, body: JSON.parse(result.stdout) as StatusJson };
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

  it("[live-lifecycle AC-18] [live-lifecycle AC-19] reports everything down and exits non-zero with no session", async () => {
    const rig = await makeLiveRig();
    const { status, body } = await statusJson(rig);
    expect(status).not.toBe(0);
    expect(body.live.state).toBe("down");
    expect(body.supervisor.state).toBe("down");
    expect(body.gateway.state).toBe("down");
  });

  it("[live-lifecycle AC-18] reports another app's Live first, and a gateway that answers without a supervisor as unverified", async () => {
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
      expect(result.stdout).toMatch(/gateway\b.*\bup \(fake\)/i);
      expect(result.stdout).toMatch(/Live\b.*\bnot checked\b/i);
      expect(result.stdout).toMatch(/supervisor\b.*\bnot checked\b/i);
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
      expect(result.stdout).toMatch(/up \(fake\)/);
    } finally {
      await server.stop();
    }
  });

  it("[live-lifecycle AC-21] --gateway-only reports answers, others not checked, a caveat, and exits 0", async () => {
    const rig = await makeLiveRig();
    await rig.occupyPort(true);
    const result = await rig.live("status", ["--gateway-only"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/gateway\b.*\banswers\b/i);
    expect(result.stdout).toMatch(/Live\b.*\bnot checked\b/i);
    expect(result.stdout).toMatch(/does not prove/i);
  });

  it("[live-lifecycle AC-21] --gateway-only exits non-zero when nothing answers", async () => {
    const rig = await makeLiveRig();
    const result = await rig.live("status", ["--gateway-only"]);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toMatch(/gateway\b.*\bdown\b/i);
  });

  it("[live-lifecycle AC-37] reports busy while a down waits on Live, and down --end-supervisor refuses it", async () => {
    const rig = await makeLiveRig();
    expect((await rig.live("up")).status).toBe(0);
    await rig.setBehaviour({ quit: "dialog" });
    const down = rig.live("down", ["--timeout", "6"]);
    await rig.waitFor("the supervisor to be busy", async () => {
      const { body } = await statusJson(rig);
      return body.supervisor.state === "busy" ? true : undefined;
    });
    const end = await rig.live("down", ["--end-supervisor"]);
    expect(end.status).not.toBe(0);
    expect(end.stderr).toMatch(/busy/i);
    expect((await down).status).not.toBe(0);
  });

  it("[live-lifecycle AC-37] reports a stopped supervisor as unresponsive; down names it and --end-supervisor ends it", async () => {
    const rig = await makeLiveRig();
    expect((await rig.live("up")).status).toBe(0);
    const rec = await record(rig);
    if (!rec) throw new Error("no record");
    process.kill(rec.supervisor.pid, "SIGSTOP");
    const { body } = await statusJson(rig);
    expect(body.supervisor.state).toBe("unresponsive");
    const down = await rig.live("down");
    expect(down.status).not.toBe(0);
    expect(down.stderr).toContain(String(rec.supervisor.pid));
    const end = await rig.live("down", ["--end-supervisor"]);
    expect(rig.alive(rec.supervisor.pid)).toBe(false);
    expect(end.stderr).not.toMatch(/busy/i);
  });
});
