import { GatewayError } from "./gateway-error.js";

/**
 * Typed calls to the gateway that more than one command makes
 * (`.groundwork/project-rules.md`, rule 9). `awh ping` and `awh live` both
 * read `GET /ping`.
 */

/** What `GET /ping` answers: the service, the bridge behind it, and its uptime. */
export interface PingReply {
  service?: string;
  bridge: { kind: string; name: string; liveApiVersion?: string };
  uptimeMs: number;
}

/**
 * Nothing usable answered `GET /ping`. `reason` tells apart a refused
 * connection (nothing listens), no answer within the timeout (something
 * holds the port but does not speak HTTP), and an answer that is not a
 * gateway's, so `awh live status` can report `down`, `held` or `unverified`
 * without matching on message text.
 */
export class GatewayUnreachableError extends Error {
  constructor(
    readonly url: string,
    readonly reason: "refused" | "timeout" | "not-a-gateway" | "failed",
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GatewayUnreachableError";
  }
}

function isPingReply(value: unknown): value is PingReply {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const bridge: unknown = v.bridge;
  return (
    typeof bridge === "object" &&
    bridge !== null &&
    "kind" in bridge &&
    typeof bridge.kind === "string" &&
    "name" in bridge &&
    typeof bridge.name === "string" &&
    typeof v.uptimeMs === "number"
  );
}

function errnoCode(err: unknown): string | undefined {
  // fetch wraps the socket error: TypeError("fetch failed", { cause: Error & { code } }).
  const cause = err instanceof Error ? err.cause : undefined;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

const isTimeout = (err: unknown): boolean =>
  err instanceof DOMException && err.name === "TimeoutError";

/**
 * `GET /ping` on the loopback gateway at `port`. Resolves with the reply;
 * throws `GatewayError` when the gateway answers with its error body, and
 * `GatewayUnreachableError` saying why nothing usable answered otherwise,
 * with the underlying error as `cause`.
 */
export async function pingGateway(
  port: number,
  opts: { timeoutMs?: number } = {},
): Promise<PingReply> {
  const url = `http://127.0.0.1:${port}/ping`;
  const hint =
    "Is Live running with the AWH extension loaded (or `awh serve-fake` for offline dev)?";
  const timedOut = (err: unknown) =>
    new GatewayUnreachableError(
      url,
      "timeout",
      `Could not reach the gateway at ${url}: no answer within ${opts.timeoutMs} ms.\n${hint}`,
      { cause: err },
    );
  let res: Response;
  try {
    res = await fetch(url, {
      signal: opts.timeoutMs === undefined ? undefined : AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    if (isTimeout(err)) throw timedOut(err);
    const code = errnoCode(err);
    throw new GatewayUnreachableError(
      url,
      code === "ECONNREFUSED" ? "refused" : "failed",
      `Could not reach the gateway at ${url}${code ? ` (${code})` : ""}.\n${hint}`,
      { cause: err },
    );
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    // The timeout also aborts reading the body: headers came, the rest did not.
    if (isTimeout(err)) throw timedOut(err);
    throw new GatewayUnreachableError(
      url,
      "not-a-gateway",
      `${url} answered with something other than JSON (HTTP ${res.status}); another program may hold the port.`,
      { cause: err },
    );
  }
  if (
    !res.ok &&
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "string"
  ) {
    // The gateway itself answered, and its bridge failed (for example `unavailable`).
    const message =
      "message" in body && typeof body.message === "string" ? body.message : undefined;
    throw new GatewayError(
      res.status,
      body.error,
      `Gateway error ${res.status}: ${body.error}${message === undefined ? "" : ` — ${message}`}`,
    );
  }
  if (!res.ok || !isPingReply(body)) {
    throw new GatewayUnreachableError(
      url,
      "not-a-gateway",
      `${url} answered HTTP ${res.status} without a gateway's ping reply; another program may hold the port.`,
    );
  }
  return body;
}
