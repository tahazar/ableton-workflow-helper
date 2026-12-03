/**
 * The commands' side of `awh live` (design.md, "Commands"): finding or
 * starting the supervisor, sending it requests, collecting `status`, and
 * the paths that act without a supervisor, under its lock (AC-27, AC-34).
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GatewayUnreachableError, pingGateway, type PingReply } from "../gateway-client.js";
import { GatewayError } from "../gateway-error.js";
import { OscReplyTimeoutError } from "../osc.js";
import { remotePing } from "../remote.js";
import { findExtensionsCli, stopExtensionsCli, stopProcess } from "./host.js";
import { chooseTargetApp, endLive, resolveIfPresent, resolveTargetApp } from "./live-app.js";
import {
  describeProcess,
  identity,
  parentAndGroup,
  portHolder,
  scanLives,
  verify,
  type LiveScan,
} from "./procs.js";
import {
  deleteRecord,
  lockHolder,
  makeLockContent,
  readLock,
  readRecord,
  recordHasVerifiedProcess,
  releaseLock,
  tryLock,
  writeRecord,
  type LiveFiles,
  type LockContent,
  type RunRecord,
} from "./state.js";
import {
  NEXT_STEPS,
  otherAppMessage,
  sessionMismatch,
  type DownRequest,
  type DownResult,
  type Snapshot,
  type Timings,
  type UpRequest,
  type UpResult,
} from "./supervisor.js";

export interface Io {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `packages/cli`, from `src/live` (tests) and `dist/live` (built) alike. */
const CLI_PACKAGE = fileURLToPath(new URL("../../", import.meta.url));

/** The built CLI the supervisor runs from (design.md, "Shape"). */
export const SUPERVISOR_BIN = join(CLI_PACKAGE, "dist", "bin.js");

/** `AWH_EXTENSION_DIR`, else this checkout's `packages/extension` (design.md, "The extension directory"). */
export function extensionDir(env: NodeJS.ProcessEnv): string {
  return env.AWH_EXTENSION_DIR ?? join(CLI_PACKAGE, "..", "extension");
}

// ---------------------------------------------------------------------------
// The control channel

type Reply =
  | { kind: "reply"; body: Record<string, unknown> }
  | { kind: "timeout" }
  | { kind: "unreachable"; error: Error };

/**
 * Sends one request and resolves with the first `status` or `result`
 * reply, `timeout` when none comes within `timeoutMs`, or `unreachable`
 * when nothing listens on the socket.
 */
export function requestSupervisor(
  files: LiveFiles,
  body: object,
  timeoutMs: number,
): Promise<Reply> {
  return new Promise((resolve) => {
    const socket = connect(files.socket);
    let buffer = "";
    let settled = false;
    const settle = (reply: Reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reply);
    };
    const timer = setTimeout(() => settle({ kind: "timeout" }), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(body)}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch (err) {
          settle({
            kind: "unreachable",
            error: new Error(`the supervisor sent a line that is not JSON: ${line}`, {
              cause: err,
            }),
          });
          return;
        }
        if (
          typeof value === "object" &&
          value !== null &&
          ("status" in value || "result" in value || "error" in value)
        ) {
          settle({ kind: "reply", body: value });
          return;
        }
        newline = buffer.indexOf("\n");
      }
    });
    socket.on("error", (err) => settle({ kind: "unreachable", error: err }));
    socket.on("close", () =>
      settle({
        kind: "unreachable",
        error: new Error("the supervisor closed the connection without a reply"),
      }),
    );
  });
}

export type SupervisorView =
  | { state: "none" }
  | { state: "up" | "busy"; pid: number; snapshot: Snapshot }
  | { state: "unresponsive"; pid: number };

/**
 * The supervisor as the lock and the socket show it (AC-37): `none` when
 * no verified supervisor holds the lock, `unresponsive` when one does but
 * answers no `status` within `unresponsiveMs`. A supervisor that has the
 * lock but is not listening yet is asked again until then.
 */
export async function querySupervisor(
  files: LiveFiles,
  unresponsiveMs: number,
): Promise<SupervisorView> {
  const holder = await lockHolder(files);
  if (holder?.role !== "supervisor") return { state: "none" };
  const deadline = Date.now() + unresponsiveMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return { state: "unresponsive", pid: holder.pid };
    const reply = await requestSupervisor(files, { op: "status" }, left);
    if (reply.kind === "reply" && isSnapshot(reply.body.status)) {
      const snapshot = reply.body.status;
      return { state: snapshot.busy === undefined ? "up" : "busy", pid: holder.pid, snapshot };
    }
    if (reply.kind === "timeout") return { state: "unresponsive", pid: holder.pid };
    await sleep(50);
  }
}

function isSnapshot(value: unknown): value is Snapshot {
  return (
    typeof value === "object" &&
    value !== null &&
    "targetApp" in value &&
    typeof value.targetApp === "string" &&
    "port" in value &&
    typeof value.port === "number" &&
    "record" in value
  );
}

// ---------------------------------------------------------------------------
// Session values (AC-35)

export interface Flags {
  /** `--live`, when given. */
  live?: string;
  /** The global `--port` and whether it was given on the command line. */
  port: number;
  portExplicit: boolean;
}

export interface Session {
  targetApp: string;
  port: number;
  /** Whether a running supervisor or a record with a verified process set the values. */
  fromSession: boolean;
  supervisor: SupervisorView;
  record: RunRecord | undefined;
}

/**
 * The session's target app and port: the running supervisor's, else the
 * run record's while it names a verified process, else the flags and
 * environment. An explicit flag that differs from the session's fails,
 * naming both (AC-35).
 */
export async function resolveSession(
  files: LiveFiles,
  flags: Flags,
  timings: Timings,
  warn: (m: string) => void,
): Promise<Session> {
  const [supervisor, record] = await Promise.all([
    querySupervisor(files, timings.unresponsiveMs),
    readRecord(files, warn),
  ]);
  let session: { targetApp: string; port: number } | undefined;
  if (supervisor.state === "up" || supervisor.state === "busy") session = supervisor.snapshot;
  else if (
    record !== undefined &&
    (supervisor.state === "unresponsive" || (await recordHasVerifiedProcess(record)))
  ) {
    session = record;
  }
  if (session === undefined) {
    const app = chooseTargetApp(flags.live, process.env);
    return {
      targetApp: await resolveIfPresent(app.path),
      port: flags.port,
      fromSession: false,
      supervisor,
      record,
    };
  }
  const asked = {
    targetApp:
      flags.live === undefined
        ? session.targetApp
        : await resolveIfPresent(chooseTargetApp(flags.live, process.env).path),
    port: flags.portExplicit ? flags.port : session.port,
  };
  const mismatch = sessionMismatch(session, asked);
  if (mismatch !== undefined) throw new Error(mismatch);
  return {
    targetApp: session.targetApp,
    port: session.port,
    fromSession: true,
    supervisor,
    record,
  };
}

// ---------------------------------------------------------------------------
// Status (AC-18 to AC-21)

export interface StatusReport {
  live: { state: string; pid?: number; app?: string };
  supervisor: { state: string; pid?: number };
  gateway: { state: string; bridge?: string; port: number; holder?: string };
  remote: { state: string; version?: string };
}

export interface RemoteOpts {
  port: number;
  replyPort: number;
}

/** The AWH Remote device's version, or undefined when it does not answer within 1 s (AC-17). */
export async function remoteVersion(
  remote: RemoteOpts,
  warn: (m: string) => void,
): Promise<string | undefined> {
  try {
    return await remotePing({ port: remote.port, replyPort: remote.replyPort, timeoutMs: 1000 });
  } catch (err) {
    if (!(err instanceof Error && err.cause instanceof OscReplyTimeoutError)) {
      warn(`warning: pinging the AWH Remote device failed: ${(err as Error).message}`);
    }
    return undefined;
  }
}

async function pingOrReason(
  port: number,
  warn: (m: string) => void,
): Promise<PingReply | GatewayUnreachableError> {
  try {
    return await pingGateway(port, { timeoutMs: 1000 });
  } catch (err) {
    if (err instanceof GatewayUnreachableError) return err;
    if (err instanceof GatewayError) {
      // The gateway answered, but its bridge failed: no bridge to report, so it counts as not answering.
      warn(`warning: the gateway on port ${port} answered /ping with an error: ${err.message}`);
      return new GatewayUnreachableError(`http://127.0.0.1:${port}/ping`, "failed", err.message, {
        cause: err,
      });
    }
    throw err;
  }
}

const NOT_CHECKED = { state: "not checked" };

export const GATEWAY_ONLY_CAVEAT =
  "An answer does not prove Live is running: the extension host keeps serving its last Set after Live quits (research.md, U2).";

/** Every component's AC-18 state, computed in the order the design's status table gives. */
export async function collectStatus(params: {
  files: LiveFiles;
  session: Session;
  remote: RemoteOpts;
  warn: (m: string) => void;
}): Promise<StatusReport> {
  const { session } = params;
  const port = session.port;
  const sup = session.supervisor;
  const supervisorRuns = sup.state !== "none";
  const [scan, ping, holder, version, verified] = await Promise.all([
    scanLives(session.targetApp),
    pingOrReason(port, params.warn),
    portHolder(port),
    remoteVersion(params.remote, params.warn),
    recordHasVerifiedProcess(session.record),
  ]);
  const answers = !(ping instanceof GatewayUnreachableError);
  const remote = version === undefined ? { state: "absent" } : { state: "up", version };
  if (!supervisorRuns && answers && ping.bridge.kind === "fake") {
    // AC-20: `awh serve-fake`.
    return {
      live: NOT_CHECKED,
      supervisor: NOT_CHECKED,
      gateway: { state: "up", bridge: "fake", port },
      remote,
    };
  }
  const record = sup.state === "up" || sup.state === "busy" ? sup.snapshot.record : session.record;
  return {
    live: await liveState(scan, record),
    supervisor:
      sup.state === "none"
        ? { state: verified ? "dead" : "down" }
        : { state: sup.state, pid: sup.pid },
    gateway: await gatewayState({ sup, record, ping, holder, port }),
    remote,
  };
}

async function liveState(
  scan: LiveScan,
  record: RunRecord | undefined,
): Promise<StatusReport["live"]> {
  const other = scan.other[0];
  if (other !== undefined) return { state: "other app", pid: other.pid, app: other.exe };
  if (record?.live !== undefined && (await verify(record.live))) {
    return { state: "up", pid: record.live.pid, app: record.live.exe };
  }
  const target = scan.target[0];
  if (target !== undefined) return { state: "unverified", pid: target.pid, app: target.exe };
  return { state: "down" };
}

async function gatewayState(p: {
  sup: SupervisorView;
  record: RunRecord | undefined;
  ping: PingReply | GatewayUnreachableError;
  holder: number | "unidentified" | undefined;
  port: number;
}): Promise<StatusReport["gateway"]> {
  const { sup, record, ping, holder, port } = p;
  const answers = !(ping instanceof GatewayUnreachableError);
  const bridge = answers ? ping.bridge.kind : undefined;
  const runs = sup.state !== "none";
  if ((sup.state === "up" || sup.state === "busy") && sup.snapshot.attached && answers)
    return { state: "up", bridge, port };
  // The session's own host also before the supervisor has accepted it: a
  // listener in the recorded extensions-cli's process group.
  const own =
    holder !== undefined &&
    holder !== "unidentified" &&
    (holder === record?.host?.pid ||
      (record?.cli !== undefined && (await parentAndGroup(holder))?.pgid === record.cli.pid));
  if (runs && holder !== undefined && !own) {
    return { state: "blocked", port, holder: await describeProcess(holder) };
  }
  if (runs && own && answers) return { state: "stale", bridge, port };
  if (!runs && answers) return { state: "unverified", bridge, port };
  if (holder !== undefined) return { state: "held", port, holder: await describeProcess(holder) };
  return { state: "down", port };
}

/** One line per component, each starting with its name (design.md, `awh live up`, "Output"). */
export function formatStatus(report: StatusReport): string {
  const live = report.live;
  const gateway = report.gateway;
  const lines = [
    [
      "Live",
      `${live.state}${live.pid === undefined ? "" : ` (PID ${live.pid}${live.app ? `, ${live.app}` : ""})`}`,
    ],
    [
      "Supervisor",
      `${report.supervisor.state}${report.supervisor.pid === undefined ? "" : ` (PID ${report.supervisor.pid})`}`,
    ],
    [
      "Gateway",
      gateway.state === "not checked"
        ? gateway.state
        : `${gateway.state}${gateway.bridge === undefined ? "" : ` (${gateway.bridge})`} on port ${gateway.port}` +
          (gateway.holder === undefined ? "" : `, held by ${gateway.holder}`),
    ],
    [
      "AWH Remote",
      `${report.remote.state}${report.remote.version === undefined ? "" : ` (version ${report.remote.version})`}`,
    ],
  ];
  return `${lines.map(([name, value]) => `${(name ?? "").padEnd(11)} ${value}`).join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// up (design.md, "awh live up")

export interface UpOptions {
  flags: Flags;
  timeoutMs: number;
  set?: string;
  requireRemote: boolean;
  remote: RemoteOpts;
  timings: Timings;
  json: boolean;
}

export class LiveCommandError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LiveCommandError";
  }
}

export async function liveUp(files: LiveFiles, opts: UpOptions, io: Io): Promise<number> {
  const deadline = Date.now() + opts.timeoutMs;
  const warn = (m: string) => io.stderr.write(`${m}\n`);
  // Step 2 (step 1, the platform, is the caller's).
  let session = await resolveSession(files, opts.flags, opts.timings, warn);
  // Step 3.
  if (session.supervisor.state === "unresponsive") {
    throw new LiveCommandError(
      `The awh live supervisor (PID ${session.supervisor.pid}) did not answer within ${opts.timings.unresponsiveMs} ms. ` +
        "End it with `awh live down --end-supervisor`.",
    );
  }
  // Step 4.
  if (
    session.supervisor.state === "none" &&
    (await waitForCommandLock(files, deadline, opts.timings))
  ) {
    session = await resolveSession(files, opts.flags, opts.timings, warn);
  }
  // Steps 5 to 7.
  const targetApp = session.fromSession
    ? session.targetApp
    : await resolveTargetApp(chooseTargetApp(opts.flags.live, process.env));
  await findExtensionsCli();
  const extDir =
    session.record !== undefined && session.fromSession
      ? session.record.extensionDir
      : extensionDir(process.env);
  checkExtensionBuilt(extDir);
  // Step 8.
  const scan = await scanLives(targetApp);
  if (scan.other.length > 0) throw new LiveCommandError(otherAppMessage(scan.other));
  const sup = session.supervisor;
  // Step 9.
  if (
    (sup.state === "up" || sup.state === "busy") &&
    sup.snapshot.attached &&
    opts.set === undefined
  ) {
    const remoteFine =
      !opts.requireRemote || (await remoteVersion(opts.remote, warn)) !== undefined;
    if (remoteFine) {
      await printStatus(files, { ...session, targetApp }, opts, io);
      return 0;
    }
  }
  // Step 10.
  if (opts.set !== undefined && scan.target.length > 0) {
    throw new LiveCommandError(
      `Live is already running, so --set cannot open ${opts.set}: opening a Set in a running Live can stop on a "save changes?" dialog. ` +
        "Run `awh live down` first.",
    );
  }
  // Step 11.
  if (sup.state === "none") await checkPortForNewSession(session.port, session.record);
  // Steps 12 and 13.
  if (sup.state === "none")
    await startSupervisor(files, { targetApp, port: session.port, extDir, opts, deadline });
  const request: UpRequest = {
    op: "up",
    targetApp,
    port: session.port,
    set: opts.set,
    requireRemote: opts.requireRemote,
    remotePort: opts.remote.port,
    remoteReplyPort: opts.remote.replyPort,
    timeoutMs: Math.max(0, deadline - Date.now()),
  };
  const reply = await requestSupervisor(files, request, request.timeoutMs + 10_000);
  const result = upResult(reply);
  await printStatus(
    files,
    await sessionAfter(files, targetApp, session.port, opts.timings, warn),
    opts,
    io,
  );
  if (!result.ok) {
    io.stderr.write(`${result.error ?? "awh live up failed"}\n`);
    return 1;
  }
  return 0;
}

/** The session as it stands after a request, for the status lines: this session's values, looked up afresh. */
async function sessionAfter(
  files: LiveFiles,
  targetApp: string,
  port: number,
  timings: Timings,
  warn: (m: string) => void,
): Promise<Session> {
  const [supervisor, record] = await Promise.all([
    querySupervisor(files, timings.unresponsiveMs),
    readRecord(files, warn),
  ]);
  return { targetApp, port, fromSession: true, supervisor, record };
}

function upResult(reply: Reply): UpResult {
  if (reply.kind === "timeout")
    return {
      ok: false,
      error: `The supervisor did not answer the up request in time. ${NEXT_STEPS}`,
    };
  if (reply.kind === "unreachable")
    return {
      ok: false,
      error: `Sending the up request failed: ${reply.error.message}. ${NEXT_STEPS}`,
    };
  const result = reply.body.result as UpResult | undefined;
  if (result === undefined || typeof result.ok !== "boolean") {
    return {
      ok: false,
      error: `The supervisor refused the request: ${JSON.stringify(reply.body)}`,
    };
  }
  return result;
}

async function printStatus(
  files: LiveFiles,
  session: Session,
  opts: { remote: RemoteOpts; json: boolean },
  io: Io,
): Promise<StatusReport> {
  const report = await collectStatus({
    files,
    session,
    remote: opts.remote,
    warn: (m) => io.stderr.write(`${m}\n`),
  });
  io.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatStatus(report));
  return report;
}

/** The extension directory must hold a built extension (design.md, `up` step 7). */
function checkExtensionBuilt(dir: string): void {
  const missing = ["manifest.json", join("dist", "main.js")]
    .map((f) => join(dir, f))
    .filter((f) => !existsSync(f));
  if (missing.length > 0) {
    throw new LiveCommandError(
      `The extension in ${dir} is not built (missing ${missing.join(", ")}). Run \`pnpm build:extension\`, ` +
        "or set AWH_EXTENSION_DIR to a built extension.",
    );
  }
}

/**
 * Step 4 (AC-34): while a verified command holds the lock, wait for it
 * within the timeout, then fail naming it. True when it waited.
 */
async function waitForCommandLock(
  files: LiveFiles,
  deadline: number,
  timings: Timings,
): Promise<boolean> {
  let waited = false;
  for (;;) {
    const holder = await lockHolder(files);
    if (holder?.role !== "command") return waited;
    if (Date.now() >= deadline) {
      throw new LiveCommandError(
        `Another awh command (PID ${holder.pid}, ${holder.exe}) holds the awh live lock and did not release it in time. ` +
          "Try again once it has finished.",
      );
    }
    waited = true;
    await sleep(timings.pollMs);
  }
}

/** Step 11 (AC-13, AC-14): with no supervisor, the port is free or held by the recorded session's host. */
async function checkPortForNewSession(port: number, record: RunRecord | undefined): Promise<void> {
  const holder = await portHolder(port);
  if (holder === undefined) return;
  if (holder !== "unidentified" && record !== undefined) {
    if (record.host?.pid === holder && (await verify(record.host))) return;
    if (record.cli !== undefined && (await parentAndGroup(holder))?.pgid === record.cli.pid) return;
  }
  throw new LiveCommandError(
    `Gateway port ${port} is held by ${await describeProcess(holder)}, which is not an AWH session's extension host. ` +
      "Stop it, or choose another port with --port.",
  );
}

/** Step 13: starts `awh live supervise` detached, with its output in the log, and waits for its socket. */
async function startSupervisor(
  files: LiveFiles,
  p: { targetApp: string; port: number; extDir: string; opts: UpOptions; deadline: number },
): Promise<void> {
  await mkdir(files.dir, { recursive: true });
  const logFd = openSync(files.log, "a");
  let exited: string | undefined;
  try {
    const child = spawn(
      process.execPath,
      [
        SUPERVISOR_BIN,
        "-p",
        String(p.port),
        "live",
        "supervise",
        "--live",
        p.targetApp,
        "--extension-dir",
        p.extDir,
        "--timeout",
        String(p.opts.timeoutMs / 1000),
        "--timings",
        JSON.stringify(p.opts.timings),
      ],
      { detached: true, stdio: ["ignore", logFd, logFd], env: process.env },
    );
    child.on("exit", (code, signal) => {
      exited = signal === null ? `exit code ${code}` : `signal ${signal}`;
    });
    child.on("error", (err) => {
      exited = `failed to start: ${err.message}`;
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }
  for (;;) {
    const view = await querySupervisor(files, Math.min(1000, Math.max(1, p.deadline - Date.now())));
    if (view.state === "up" || view.state === "busy") return;
    if (exited !== undefined && view.state === "none") {
      const holder = await lockHolder(files);
      if (holder === undefined) {
        throw new LiveCommandError(
          `The awh live supervisor exited (${exited}) before it answered. Its log is ${files.log}.`,
        );
      }
      if (holder.role === "command") {
        throw new LiveCommandError(
          `Another awh command (PID ${holder.pid}) holds the awh live lock; try again once it has finished.`,
        );
      }
    }
    if (Date.now() >= p.deadline) {
      throw new LiveCommandError(
        `The awh live supervisor did not answer within the timeout. Its log is ${files.log}.`,
      );
    }
    await sleep(p.opts.timings.pollMs);
  }
}

// ---------------------------------------------------------------------------
// down (design.md, "awh live down")

export interface DownOptions {
  flags: Flags;
  timeoutMs: number;
  quitLive: boolean;
  force: boolean;
  endSupervisor: boolean;
  timings: Timings;
}

export async function liveDown(files: LiveFiles, opts: DownOptions, io: Io): Promise<number> {
  const warn = (m: string) => io.stderr.write(`${m}\n`);
  const session = await resolveSession(files, opts.flags, opts.timings, warn);
  const sup = session.supervisor;
  if (opts.endSupervisor) {
    if (sup.state === "busy") {
      throw new LiveCommandError(
        `The supervisor (PID ${sup.pid}) is busy handling ${sup.snapshot.busy}; --end-supervisor only ends one that does not answer.`,
      );
    }
    if (sup.state === "up") {
      throw new LiveCommandError(
        `The supervisor (PID ${sup.pid}) answers; run \`awh live down\` without --end-supervisor.`,
      );
    }
    if (sup.state === "unresponsive") await endSupervisor(files, sup.pid, opts.timings);
    return downWithoutSupervisor(files, session, opts, io);
  }
  if (sup.state === "unresponsive") {
    throw new LiveCommandError(
      `The awh live supervisor (PID ${sup.pid}) did not answer within ${opts.timings.unresponsiveMs} ms. ` +
        "End it and clean up with `awh live down --end-supervisor`.",
    );
  }
  if (sup.state === "busy" && sup.snapshot.busy === "down") {
    throw new LiveCommandError(`A down is already running in the supervisor (PID ${sup.pid}).`);
  }
  if (sup.state === "none") return downWithoutSupervisor(files, session, opts, io);
  // Rows 6 to 10.
  const record = sup.snapshot.record;
  const request: DownRequest = {
    op: "down",
    targetApp: session.targetApp,
    port: session.port,
    quitLive: opts.quitLive,
    force: opts.force,
    timeoutMs: opts.timeoutMs,
  };
  const reply = await requestSupervisor(files, request, opts.timeoutMs + 10_000);
  const result = downResult(reply);
  if (!result.ok) {
    io.stderr.write(`${result.error ?? "awh live down failed"}\n`);
    return 1;
  }
  io.stdout.write(
    `Session ended${result.liveEnded ? "; Live quit" : ""}; the extension host is stopped.\n`,
  );
  return leftLiveCheck(session.targetApp, record, opts, io);
}

function downResult(reply: Reply): DownResult {
  if (reply.kind === "timeout")
    return {
      ok: false,
      liveEnded: false,
      error: `The supervisor did not answer the down request in time. ${NEXT_STEPS}`,
    };
  if (reply.kind === "unreachable")
    return {
      ok: false,
      liveEnded: false,
      error: `Sending the down request failed: ${reply.error.message}`,
    };
  const result = reply.body.result as DownResult | undefined;
  if (result === undefined || typeof result.ok !== "boolean") {
    return {
      ok: false,
      liveEnded: false,
      error: `The supervisor refused the request: ${JSON.stringify(reply.body)}`,
    };
  }
  return result;
}

/**
 * AC-38: with `--quit-live` or `--force`, a target-app Live still running
 * at the end is an error that says why it was not ended.
 */
async function leftLiveCheck(
  targetApp: string,
  record: RunRecord | undefined,
  opts: DownOptions,
  io: Io,
): Promise<number> {
  if (!opts.quitLive && !opts.force) return 0;
  const running = (await scanLives(targetApp)).target;
  if (running.length === 0) return 0;
  const recorded = record?.live;
  const pids = running.map((p) => p.pid).join(", ");
  let reason: string;
  if (
    recorded !== undefined &&
    running.some((p) => p.pid === recorded.pid) &&
    !recorded.launched &&
    !opts.quitLive
  ) {
    reason =
      "the session adopted it rather than launching it, and --force without --quit-live never ends an adopted Live";
  } else if (recorded === undefined || !running.some((p) => p.pid === recorded.pid)) {
    reason =
      "it is not verified as the session's Live, and awh live down never acts on a Live found by name alone";
  } else {
    reason = "the quit failed";
  }
  io.stderr.write(`Live (PID ${pids}) is still running: ${reason}.\n`);
  return 1;
}

/** Row 3: SIGTERM a verified, unresponsive supervisor (resumed so it can act on it), then SIGKILL after 5 s. */
async function endSupervisor(files: LiveFiles, pid: number, timings: Timings): Promise<void> {
  const holder = await lockHolder(files);
  if (holder === undefined || holder.pid !== pid || holder.role !== "supervisor") return;
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(pid, sig);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
        throw new LiveCommandError(
          `sending ${sig} to the supervisor (PID ${pid}) failed: ${(err as Error).message}`,
          {
            cause: err,
          },
        );
      }
    }
  };
  signal("SIGTERM");
  // A stopped process acts on SIGTERM only once it runs again.
  signal("SIGCONT");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!(await verify(holder))) return;
    await sleep(timings.pollMs);
  }
  signal("SIGKILL");
  while (await verify(holder)) await sleep(50);
}

/** Rows 11 to 15 (AC-27): act on the run record's verified processes, under the lock (AC-34). */
async function downWithoutSupervisor(
  files: LiveFiles,
  session: Session,
  opts: DownOptions,
  io: Io,
): Promise<number> {
  const self = await identity(process.pid);
  if (self === undefined)
    throw new LiveCommandError(`ps does not list this command's own PID ${process.pid}`);
  const lock = makeLockContent(self, "command");
  await takeCommandLock(files, lock, Date.now() + opts.timeoutMs, opts.timings);
  try {
    const record = await readRecord(files, (m) => io.stderr.write(`${m}\n`));
    const port = record?.port ?? session.port;
    const app = record?.targetApp ?? session.targetApp;
    let failure: string | undefined;
    const live = record?.live;
    if (
      record !== undefined &&
      live !== undefined &&
      (live.launched || opts.quitLive) &&
      (await verify(live))
    ) {
      await confirmLock(files, lock);
      const outcome = await endLive({
        app: record.targetApp,
        live,
        timeoutMs: opts.timeoutMs,
        force: opts.force,
        forcePointMs: opts.timings.forcePointMs,
        pollMs: opts.timings.pollMs,
        log: (level, message) => {
          if (level === "warn") io.stderr.write(`${message}\n`);
        },
      });
      if (!outcome.ended)
        failure = `${outcome.message} Live was left running; the extension host was stopped.`;
    }
    // With no supervisor left, a running host would serve a stale Set once Live exits (U2).
    if (record !== undefined) {
      await confirmLock(files, lock);
      if (
        (await stopExtensionsCli(record.cli, record.targetApp, opts.timings.stopGraceMs)) ===
        "lingering"
      ) {
        io.stderr.write(
          `warning: extensions-cli group ${record.cli?.pid} was sent SIGKILL and has not exited yet.\n`,
        );
      }
      if (record.host !== undefined) await stopProcess(record.host, opts.timings.stopGraceMs);
    }
    const holder = await portHolder(port);
    let code = 0;
    if (failure !== undefined) {
      io.stderr.write(`${failure}\n`);
      code = 1;
    }
    if (holder !== undefined) {
      io.stderr.write(`Gateway port ${port} is still held by ${await describeProcess(holder)}.\n`);
      code = 1;
    }
    if (failure === undefined && (await leftLiveCheck(app, record, opts, io)) !== 0) code = 1;
    if (code === 0) {
      await deleteRecord(files);
      io.stdout.write("Session cleaned up.\n");
    } else if (record !== undefined) {
      // Keep each process that still runs, so the next down can find it.
      const keep = async <P extends { pid: number; exe: string; startTime: string }>(
        p: P | undefined,
      ) => (p !== undefined && (await verify(p)) ? p : undefined);
      await writeRecord(files, {
        ...record,
        live: await keep(record.live),
        cli: await keep(record.cli),
        host: await keep(record.host),
      });
    }
    return code;
  } finally {
    await releaseLock(files, lock);
  }
}

async function takeCommandLock(
  files: LiveFiles,
  lock: LockContent,
  deadline: number,
  timings: Timings,
): Promise<void> {
  for (;;) {
    const result = await tryLock(files, lock);
    if (result === "acquired") return;
    const holder = result.held;
    if (holder.role === "supervisor") {
      throw new LiveCommandError(
        `A supervisor (PID ${holder.pid}) started meanwhile; run \`awh live down\` again.`,
      );
    }
    if (Date.now() >= deadline) {
      throw new LiveCommandError(
        `Another awh command (PID ${holder.pid}, ${holder.exe}) holds the awh live lock and did not release it in time.`,
      );
    }
    await sleep(timings.pollMs);
  }
}

/** Before each signal or quit, the command checks it still holds the lock (design.md, "The lock"). */
async function confirmLock(files: LiveFiles, lock: LockContent): Promise<void> {
  const now = await readLock(files);
  if (now === undefined || now === "corrupt" || now.nonce !== lock.nonce) {
    throw new LiveCommandError(
      "This command lost the awh live lock to another process; nothing more was done.",
    );
  }
}
