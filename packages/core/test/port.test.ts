import { describe, expect, it } from "vitest";
import { DEFAULT_GATEWAY_PORT, gatewayPort } from "../src/index.js";

/**
 * The gateway port the extension binds and the CLI checks
 * (requirements.md AC-31; design.md, "The extension").
 */
describe("gatewayPort", () => {
  it("[live-lifecycle AC-31] uses AWH_PORT when it names a TCP port", () => {
    for (const port of [1, 8799, 65535]) {
      expect(gatewayPort({ AWH_PORT: String(port) })).toBe(port);
    }
  });

  it("[live-lifecycle AC-31] falls back to the default when AWH_PORT is unset or empty", () => {
    expect(gatewayPort({})).toBe(DEFAULT_GATEWAY_PORT);
    expect(gatewayPort({ AWH_PORT: "" })).toBe(DEFAULT_GATEWAY_PORT);
  });

  it("[live-lifecycle AC-31] rejects a value that is not a TCP port, naming it", () => {
    for (const bad of ["0", "65536", "-1", "80.5", "eighty", "8720x"]) {
      expect(() => gatewayPort({ AWH_PORT: bad })).toThrow(
        new RegExp(`AWH_PORT.*${bad.replace(".", "\\.")}`),
      );
    }
  });
});
