/**
 * The run record as design.md ("State directory") defines it, for tests to
 * read `session.json`. `asRecord` checks the fields the design requires
 * before the cast, so a record of the wrong shape reads as no record.
 */
export interface Proc {
  pid: number;
  exe: string;
  startTime: string;
}

export interface RunRecord {
  version: number;
  targetApp: string;
  port: number;
  extensionDir: string;
  timeoutMs: number;
  supervisor: Proc;
  live?: Proc & { launched: boolean };
  cli?: Proc;
  host?: Proc & { forLive: Proc };
}

const isProc = (value: unknown): value is Proc =>
  typeof value === "object" &&
  value !== null &&
  "pid" in value &&
  typeof value.pid === "number" &&
  "exe" in value &&
  typeof value.exe === "string" &&
  "startTime" in value &&
  typeof value.startTime === "string";

export function asRecord(value: unknown): RunRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const ok =
    "targetApp" in value &&
    typeof value.targetApp === "string" &&
    "port" in value &&
    typeof value.port === "number" &&
    "extensionDir" in value &&
    typeof value.extensionDir === "string" &&
    "supervisor" in value &&
    isProc(value.supervisor) &&
    (!("live" in value) ||
      (isProc(value.live) &&
        "launched" in value.live &&
        typeof value.live.launched === "boolean")) &&
    (!("cli" in value) || isProc(value.cli)) &&
    (!("host" in value) ||
      (isProc(value.host) && "forLive" in value.host && isProc(value.host.forLive)));
  return ok ? (value as RunRecord) : undefined;
}

/** The `result` of the last reply to a socket request. */
export function lastResult(
  replies: Record<string, unknown>[],
): { ok?: boolean; error?: string } | undefined {
  const result = replies.at(-1)?.result;
  return typeof result === "object" && result !== null
    ? {
        ok: "ok" in result && typeof result.ok === "boolean" ? result.ok : undefined,
        error: "error" in result && typeof result.error === "string" ? result.error : undefined,
      }
    : undefined;
}
