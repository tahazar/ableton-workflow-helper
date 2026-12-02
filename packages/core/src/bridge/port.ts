import { DEFAULT_GATEWAY_PORT } from "./server.js";

/**
 * The gateway port: `AWH_PORT` when set, else `DEFAULT_GATEWAY_PORT`. A
 * value that is not a TCP port (1 to 65535) is an error naming it, rather
 * than a silent fall back to the default. The extension calls it. The
 * CLI's `-p` default still reads `AWH_PORT` as given, so the two agree
 * on any valid port and differ only on an empty or malformed one.
 */
export function gatewayPort(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.AWH_PORT;
  if (raw === undefined || raw === "") return DEFAULT_GATEWAY_PORT;
  // Digits only: Number() would accept "1e3", " 80" and "0x50", none of
  // which a person setting a port means.
  const port = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(port >= 1 && port <= 65535)) {
    throw new Error(`AWH_PORT must be a TCP port from 1 to 65535, got "${raw}"`);
  }
  return port;
}
