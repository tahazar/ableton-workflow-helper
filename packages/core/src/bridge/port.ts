import { DEFAULT_GATEWAY_PORT } from "./server.js";

/**
 * The gateway port: `AWH_PORT` when it names a valid TCP port, else
 * `DEFAULT_GATEWAY_PORT`. The extension and the CLI both call it, so a
 * session started with `AWH_PORT` binds and checks the same port.
 */
export function gatewayPort(env: Readonly<Record<string, string | undefined>>): number {
  void env;
  throw new Error(`gatewayPort is not implemented yet (default ${DEFAULT_GATEWAY_PORT})`);
}
