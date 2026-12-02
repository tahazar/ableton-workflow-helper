// Fake Extension Host, run by `<app>/Contents/Helpers/ExtensionHost/node`
// (a link to the node binary). It serves the real gateway with a bridge
// that reports kind "sdk" on AWH_PORT. Like the real host it keeps
// serving after Live exits (research.md, U2), and keeps running without a
// gateway when the port is taken (AC-3). argv: [exe, this script,
// core dist URL].
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const log = (event, extra = {}) =>
  appendFileSync(
    join(here, "events.log"),
    `${JSON.stringify({ event, at: Date.now(), pid: process.pid, ppid: process.ppid, ...extra })}\n`,
  );

const { createGatewayServer, FakeLiveBridge } = await import(process.argv[2]);

class SdkBridge extends FakeLiveBridge {
  describe() {
    return Promise.resolve({ kind: "sdk", name: "fake Extension Host" });
  }
}

const port = Number(process.env.AWH_PORT);
log("host-start", { port });
try {
  await createGatewayServer(new SdkBridge(), { port }).start();
  log("host-listening", { port });
} catch (err) {
  log("host-bind-failed", { port, message: String(err) });
}
setInterval(() => {}, 1 << 30);
