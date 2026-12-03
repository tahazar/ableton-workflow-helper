import { describe, expect, it, onTestFinished } from "vitest";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { GatewayUnreachableError, pingGateway } from "../src/gateway-client.js";
import { GatewayError } from "../src/gateway-error.js";
import { startFakeGateway } from "./helpers.js";

/**
 * `pingGateway` (design.md, "Reuse"): the typed `GET /ping` that `awh ping`
 * and `awh live` share, and the reasons it gives when nothing usable
 * answers.
 */

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.close();
  });
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  const err: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof GatewayUnreachableError))
    throw new Error(`expected a GatewayUnreachableError, got ${String(err)}`);
  return err.reason;
}

describe("pingGateway", () => {
  it("returns the fake gateway's bridge", async () => {
    const { port } = await startFakeGateway();
    const reply = await pingGateway(port);
    expect(reply.bridge.kind).toBe("fake");
    expect(typeof reply.uptimeMs).toBe("number");
  });

  it("says refused when nothing listens", async () => {
    // A port that was just free and is closed again (fetch refuses port 1 itself as "bad port").
    const server = createServer();
    const port = await listen(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await reasonOf(pingGateway(port))).toBe("refused");
  });

  it("says timeout when the port's holder never answers", async () => {
    const port = await listen(createServer(() => {}));
    expect(await reasonOf(pingGateway(port, { timeoutMs: 200 }))).toBe("timeout");
  });

  it("says timeout when the headers come and the body never does", async () => {
    const server = createHttpServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.flushHeaders();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    expect(await reasonOf(pingGateway(port, { timeoutMs: 200 }))).toBe("timeout");
  });

  it("throws the gateway's own error when its bridge fails", async () => {
    const server = createHttpServer((_req, res) => {
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "unavailable", message: "Live is not connected" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const err: unknown = await pingGateway(port).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).code).toBe("unavailable");
    expect((err as GatewayError).message).toBe(
      "Gateway error 503: unavailable — Live is not connected",
    );
  });

  it("says not-a-gateway for an HTTP answer without a ping reply", async () => {
    const server = createHttpServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ hello: "world" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    expect(await reasonOf(pingGateway(port))).toBe("not-a-gateway");
  });
});
