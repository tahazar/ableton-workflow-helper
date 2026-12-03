/**
 * Process inspection for `awh live` (design.md, "Process identity"):
 * identity by PID, executable path and start time, the scan for Live
 * processes, and the gateway port's holder. `ps` and `lsof` are reached
 * through PATH, so tests can replace them, and run with `LC_ALL=C` and
 * `TZ=UTC`, so `lstart` reads the same in every shell.
 */
import { execFile } from "node:child_process";
import { connect } from "node:net";

/** A process as the run record and the lock name it. */
export interface Proc {
  pid: number;
  exe: string;
  startTime: string;
}

/** Every probe gives up after this long, so one stuck call cannot stall polling (AC-4, AC-6). */
export const PROBE_TIMEOUT_MS = 1000;

interface ToolResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** A probe that could not run or timed out. It names the call and keeps its cause. */
export class ProbeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProbeError";
  }
}

/**
 * Runs a tool and resolves with its exit code and output. Only a failure
 * to run it, or the timeout, rejects; a non-zero exit is the caller's to
 * read, since `ps -p` and `lsof` use exit 1 for "no such process".
 */
export function runTool(
  file: string,
  args: string[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const failure = err as NodeJS.ErrnoException & { killed?: boolean; code?: unknown };
        if (failure.killed === true) {
          reject(
            new ProbeError(`${file} ${args.join(" ")} did not finish within ${timeoutMs} ms`, {
              cause: err,
            }),
          );
        } else if (typeof failure.code === "number") {
          resolve({ code: failure.code, stdout, stderr });
        } else {
          reject(
            new ProbeError(`running ${file} ${args.join(" ")} failed: ${err.message}`, {
              cause: err,
            }),
          );
        }
      },
    );
  });
}

// `lstart` in the C locale is a fixed 24 characters ("Tue Dec  1 19:34:19 2026");
// on macOS `comm` is the full executable path, spaces included.
const LSTART_COMM = /^\s*(\S.{23})\s+(\S.*?)\s*$/;
const PID_LSTART_COMM = /^\s*(\d+)\s+(\S.{23})\s+(\S.*?)\s*$/;

/** The identity of `pid`, or undefined when no such process exists. */
export async function identity(pid: number): Promise<Proc | undefined> {
  const out = await runTool("ps", ["-o", "lstart=,comm=", "-p", String(pid)]);
  const line = out.stdout.split("\n").find((l) => l.trim() !== "");
  if (line === undefined) {
    if (out.code === 1 || out.code === 0) return undefined;
    throw new ProbeError(`ps -p ${pid} exited ${out.code}: ${out.stderr.trim()}`);
  }
  const match = LSTART_COMM.exec(line);
  if (match === null) throw new ProbeError(`ps -p ${pid} printed an unexpected line: ${line}`);
  return { pid, startTime: match[1] ?? "", exe: match[2] ?? "" };
}

/** True when `proc`'s PID is alive with the same executable and start time (Terms, "Verified"). */
export async function verify(proc: Proc | undefined): Promise<boolean> {
  if (proc === undefined) return false;
  const now = await identity(proc.pid);
  return now !== undefined && now.exe === proc.exe && now.startTime === proc.startTime;
}

/** `pid`'s command line, for messages that name a process (AC-3, AC-14, AC-27). */
export async function commandLine(pid: number): Promise<string | undefined> {
  const out = await runTool("ps", ["-o", "command=", "-p", String(pid)]);
  const line = out.stdout.trim();
  return line === "" ? undefined : line;
}

/** Parent PID and process group of `pid`, or undefined when it is gone. */
export async function parentAndGroup(
  pid: number,
): Promise<{ ppid: number; pgid: number } | undefined> {
  const out = await runTool("ps", ["-o", "ppid=,pgid=", "-p", String(pid)]);
  const fields = out.stdout.trim().split(/\s+/).map(Number);
  if (fields.length < 2 || !fields.every(Number.isInteger)) return undefined;
  return { ppid: fields[0] ?? 0, pgid: fields[1] ?? 0 };
}

/** Every process as PID, process group and executable, for stopping a group. */
export async function processTable(): Promise<{ pid: number; pgid: number; exe: string }[]> {
  const out = await runTool("ps", ["-axo", "pid=,pgid=,comm="]);
  if (out.code !== 0) throw new ProbeError(`ps -axo exited ${out.code}: ${out.stderr.trim()}`);
  const rows: { pid: number; pgid: number; exe: string }[] = [];
  for (const line of out.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), pgid: Number(match[2]), exe: match[3] ?? "" });
  }
  return rows;
}

const LIVE_SUFFIX = ".app/Contents/MacOS/Live";

/** The executable of the target app's Live. */
export const liveExe = (app: string): string => `${app}/Contents/MacOS/Live`;

/** The executable of the target app's Extension Host (research.md, U9). */
export const hostExe = (app: string): string => `${app}/Contents/Helpers/ExtensionHost/node`;

/** Live processes, split into the target app's and every other app's (AC-12). */
export interface LiveScan {
  target: Proc[];
  other: Proc[];
}

export async function scanLives(targetApp: string): Promise<LiveScan> {
  const out = await runTool("ps", ["-axo", "pid=,lstart=,comm="]);
  if (out.code !== 0) throw new ProbeError(`ps -axo exited ${out.code}: ${out.stderr.trim()}`);
  const scan: LiveScan = { target: [], other: [] };
  for (const line of out.stdout.split("\n")) {
    const match = PID_LSTART_COMM.exec(line);
    if (!match) continue;
    const exe = match[3] ?? "";
    if (!exe.endsWith(LIVE_SUFFIX)) continue;
    const proc = { pid: Number(match[1]), startTime: match[2] ?? "", exe };
    (exe === liveExe(targetApp) ? scan.target : scan.other).push(proc);
  }
  return scan;
}

/**
 * The process listening on the gateway port: its PID, `"unidentified"`
 * when something accepts connections that `lsof` cannot see (another
 * user's socket, without root), or undefined when the port is free.
 */
export async function portHolder(port: number): Promise<number | "unidentified" | undefined> {
  const out = await runTool("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]);
  const pid = /^p(\d+)$/m.exec(out.stdout)?.[1];
  if (pid !== undefined) return Number(pid);
  if (out.code !== 1 || out.stdout.trim() !== "") {
    throw new ProbeError(`lsof -iTCP:${port} exited ${out.code}: ${out.stderr.trim()}`);
  }
  // lsof found no listener it may see; a connect decides whether someone else holds the port.
  return (await accepts(port)) ? "unidentified" : undefined;
}

function accepts(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host: "127.0.0.1" });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(
        new ProbeError(
          `connecting to 127.0.0.1:${port} did not finish within ${PROBE_TIMEOUT_MS} ms`,
        ),
      );
    }, PROBE_TIMEOUT_MS);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === "ECONNREFUSED") resolve(false);
      else
        reject(
          new ProbeError(`connecting to 127.0.0.1:${port} failed: ${err.message}`, { cause: err }),
        );
    });
  });
}

/** True when `pid` exists (signal 0); EPERM means it exists but is not ours. */
export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A process as one line for messages: PID, and its command line when `ps` gives one. */
export async function describeProcess(pid: number | "unidentified"): Promise<string> {
  if (pid === "unidentified") {
    return "an unidentified process (lsof cannot see it; it may belong to another user)";
  }
  let command: string | undefined;
  try {
    command = await commandLine(pid);
  } catch (err) {
    return `PID ${pid} (its command line could not be read: ${(err as Error).message})`;
  }
  return command === undefined ? `PID ${pid} (no longer running)` : `PID ${pid} (${command})`;
}
