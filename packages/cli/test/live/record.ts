/**
 * The run record as design.md ("State directory") defines it, for tests to
 * read `session.json`. The cast is at the file boundary: the JSON comes
 * from the supervisor under test, and each test asserts the fields it
 * relies on.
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

export function asRecord(value: unknown): RunRecord | undefined {
  return typeof value === "object" && value !== null && "supervisor" in value
    ? (value as RunRecord)
    : undefined;
}
