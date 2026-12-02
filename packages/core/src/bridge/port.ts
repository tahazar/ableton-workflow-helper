import { DEFAULT_GATEWAY_PORT } from "./server.js";

/**
 * The gateway port: `AWH_PORT` when set, else `DEFAULT_GATEWAY_PORT`. A
 * value that is not a TCP port (1 to 65535) is an error naming it, rather
 * than a silent fall back to the default. The extension and the CLI both
 * call it, so a session started with `AWH_PORT` binds and checks the same
 * port.
 */
export function gatewayPort(env: Readonly<Record<string, string | undefined>>): number {
  void env;
  throw new Error(`gatewayPort is not implemented yet (default ${DEFAULT_GATEWAY_PORT})`);
}
