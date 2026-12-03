/**
 * The supervisor (design.md, "Supervisor state machine"): the one process
 * that launches and quits Live, starts and stops the extension host, and
 * writes the run record while a session runs. It polls, because nothing
 * notifies a process when another process it did not spawn exits, and
 * answers `status`, `up` and `down` over a Unix socket, one JSON object
 * per line each way.
 */
import type { ChildProcess } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { pingGateway } from "../gateway-client.js";
import { OscReplyTimeoutError } from "../osc.js";
import { remotePing } from "../remote.js";
import {
  findExtensionsCli,
  startExtensionsCli,
  stopExtensionsCli,
  stopProcess,
  type ExtensionsCli,
} from "./host.js";
import { endLive, openApp } from "./live-app.js";
import {
  describeProcess,
  hostExe,
  identity,
  parentAndGroup,
  portHolder,
  scanLives,
  verify,
  type LiveScan,
  type Proc,
} from "./procs.js";
import {
  checkSocketPath,
  deleteRecord,
  makeLockContent,
  readLock,
  readRecord,
  relinkLock,
  releaseLock,
  tryLock,
  writeRecord,
  type LiveFiles,
  type LockContent,
  type RunRecord,
} from "./state.js";

/** Timings; tests shrink them through the hidden `--timings` option (design.md, "Tests"). */
export interface Timings {
  pollMs: number;
  backoffMs: number;
  backoffMaxMs: number;
  forcePointMs: number;
  unresponsiveMs: number;
  stopGraceMs: number;
}

export const DEFAULT_TIMINGS: Timings = {
  pollMs: 500,
  backoffMs: 2000,
  backoffMaxMs: 30_000,
  // An unchanged Set took 4 s to quit (research.md, U4).
  forcePointMs: 10_000,
  unresponsiveMs: 5000,
  // U2: SIGTERM to extensions-cli exits it and takes the host with it.
  stopGraceMs: 2500,
};

export type SupervisorState =
  | "start"
  | "noLive"
  | "launching"
  | "connecting"
  | "attached"
  | "blocked"
  | "quitting"
  | "stopping";

/** What the supervisor answers to `status`. */
export interface Snapshot {
  pid: number;
  state: SupervisorState;
  busy?: "up" | "down";
  targetApp: string;
  port: number;
  attached: boolean;
  record: RunRecord;
}

export interface UpRequest {
  op: "up";
  targetApp: string;
  port: number;
  set?: string;
  requireRemote: boolean;
  remotePort?: number;
  remoteReplyPort?: number;
  timeoutMs: number;
}

export interface DownRequest {
  op: "down";
  targetApp: string;
  port: number;
  quitLive: boolean;
  force: boolean;
  timeoutMs: number;
}

export interface UpResult {
  ok: boolean;
  error?: string;
}

export interface DownResult {
  ok: boolean;
  liveEnded: boolean;
  error?: string;
}

/** The refusal for a request whose target app or port differs from the session's (AC-35, AC-36). */
export function sessionMismatch(
  session: { targetApp: string; port: number },
  asked: { targetApp: string; port: number },
): string | undefined {
  if (asked.targetApp !== session.targetApp) {
    return `The running session uses the Live app ${session.targetApp}, not ${asked.targetApp}. Run awh live down first to change it.`;
  }
  if (asked.port !== session.port) {
    return `The running session uses gateway port ${session.port}, not ${asked.port}. Run awh live down first to change it.`;
  }
  return undefined;
}

/** The AC-12 refusal naming every other app's Live. */
export function otherAppMessage(other: Proc[]): string {
  const named = other.map((p) => `PID ${p.pid} (${p.exe})`).join(", ");
  return (
    `A Live from another app is running: ${named}. With two Lives running, the gateway cannot be shown to reach the target one; ` +
    "quit the other Live first."
  );
}

/** The shortest timeout a quit may have (design.md, "AppleScript timeout"). */
export const MIN_QUIT_MS = 5000;

export const NEXT_STEPS = "Check with `awh live status`; `awh live down` ends the session.";

const sameProc = (a: Proc | undefined, b: Proc | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.pid === b.pid &&
  a.exe === b.exe &&
  a.startTime === b.startTime;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Stops the group of an `extensions-cli` this supervisor spawned but could not record. */
async function stopUnrecorded(pid: number): Promise<void> {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
      throw new Error(
        `stopping the unrecorded extensions-cli group ${pid} failed: ${(err as Error).message}`,
        {
          cause: err,
        },
      );
    }
  }
}

interface UpWaiter {
  req: UpRequest;
  socket: Socket;
  deadline: number;
  remoteOk: boolean;
  /** The Remote ping loop, awaited before answering so its reply port is free again. */
  remotePing?: Promise<void>;
  /** Stops the Remote ping loop. */
  stopRemote: boolean;
  done: boolean;
}

export interface SupervisorOptions {
  files: LiveFiles;
  targetApp: string;
  port: number;
  extensionDir: string;
  timeoutMs: number;
  timings: Timings;
}

/** Runs the supervisor until a `down` ends it, or until it is not the lock's holder. Never returns normally. */
export async function runSupervisor(opts: SupervisorOptions): Promise<number> {
  const supervisor = new Supervisor(opts);
  return supervisor.run();
}

class Supervisor {
  private readonly files: LiveFiles;
  private readonly t: Timings;
  private readonly logFd: number;
  private state: SupervisorState = "start";
  private record!: RunRecord;
  private lock!: LockContent;
  private server: Server | undefined;
  private cliChild: ChildProcess | undefined;
  private cliExit: string | undefined;
  private extensionsCli: ExtensionsCli | undefined;
  private backoffMs: number;
  private backoffUntil = 0;
  private waiters = new Set<UpWaiter>();
  private ending = false;
  /** The poll in progress, so a down can wait for it before cleaning up. */
  private pollIteration: Promise<boolean> = Promise.resolve(true);
  private polling = false;
  /** Set during a down: Live has exited, and row 7 has removed the socket. */
  private downLiveEnded = false;
  private socketGone = false;
  private blockedBy: number | "unidentified" | undefined;
  private launch:
    | { snapshot: Proc[]; at: number; set?: string; open?: { code: number; stderr: string } }
    | undefined;
  private lastScan: LiveScan = { target: [], other: [] };
  private warnedExtraLive = new Set<number>();
  private warnedOther = new Set<number>();
  private exitCode: ((code: number) => void) | undefined;
  /** Resolves once the start rows have run; a `down` waits for it, so it never races them. */
  private started: Promise<void> = Promise.resolve();

  constructor(private readonly opts: SupervisorOptions) {
    this.files = opts.files;
    this.t = opts.timings;
    this.backoffMs = opts.timings.backoffMs;
    this.logFd = openSync(opts.files.log, "a");
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    writeSync(
      this.logFd,
      `${new Date().toISOString()} ${level} [supervisor ${process.pid}] ${message}\n`,
    );
  }

  async run(): Promise<number> {
    process.on("unhandledRejection", (err) => {
      this.log(
        "error",
        `unhandled rejection: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    });
    const self = await identity(process.pid);
    if (self === undefined)
      throw new Error(`ps does not list the supervisor's own PID ${process.pid}`);
    this.lock = makeLockContent(self, "supervisor");
    this.record = {
      version: 1,
      targetApp: this.opts.targetApp,
      port: this.opts.port,
      extensionDir: this.opts.extensionDir,
      timeoutMs: this.opts.timeoutMs,
      supervisor: self,
    };
    if (!(await this.acquire())) return this.finish(0);
    const done = new Promise<number>((resolve) => {
      this.exitCode = resolve;
    });
    let markStarted: () => void = () => {};
    this.started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    checkSocketPath(this.files.socket);
    // Confirm after one poll, so two takers of a stale lock in the same
    // instant settle before either acts (design.md, "The lock", step 4).
    // Only the confirmed holder touches the socket path: closing a listener
    // unlinks the path, which by then may be the winner's.
    await sleep(this.t.pollMs);
    const confirmed = await readLock(this.files);
    if (confirmed === undefined || confirmed === "corrupt" || confirmed.nonce !== this.lock.nonce) {
      this.log("info", "another process took the lock while this supervisor started; exiting");
      return this.finish(0);
    }
    await rm(this.files.socket, { force: true });
    await this.listen();
    this.log("info", `supervising ${this.record.targetApp} on gateway port ${this.record.port}`);
    await this.startRows();
    markStarted();
    void this.pollLoop();
    return done;
  }

  private finish(code: number): number {
    closeSync(this.logFd);
    return code;
  }

  /** Rows 2 to 4: take the lock, or exit when a supervisor holds it, or wait for a command. */
  private async acquire(): Promise<boolean> {
    const started = Date.now();
    for (;;) {
      const result = await tryLock(this.files, this.lock);
      if (result === "acquired") return true;
      const holder = result.held;
      if (holder.role === "supervisor") {
        this.log("info", `supervisor PID ${holder.pid} already holds the lock; exiting`);
        return false;
      }
      if (Date.now() - started >= this.opts.timeoutMs) {
        this.log(
          "warn",
          `awh command PID ${holder.pid} held the lock for the whole timeout; exiting`,
        );
        return false;
      }
      await sleep(this.t.pollMs);
    }
  }

  /** Rows 5 and 6: adopt a running target Live or wait for one; stop whatever the last session left. */
  private async startRows(): Promise<void> {
    const previous = await readRecord(this.files, (m) => this.log("warn", m));
    if (previous !== undefined) {
      await this.stopRecordedHost(previous);
    }
    const scan = await scanLives(this.record.targetApp);
    this.lastScan = scan;
    const live = scan.target[0];
    if (live !== undefined) {
      // Row 5: the launched flag survives only for the earlier session's own, verified Live (AC-8).
      const prev = previous?.live;
      const launched =
        prev !== undefined && sameProc(prev, live) && (await verify(prev)) && prev.launched;
      this.record.live = { ...live, launched };
      this.log("info", `adopted Live PID ${live.pid} (launched: ${this.record.live.launched})`);
      this.state = "connecting";
    } else {
      this.state = "noLive";
    }
    await writeRecord(this.files, this.record);
  }

  /** Stops a verified extension host an earlier session left (AC-13), and never a reused PID. */
  private async stopRecordedHost(previous: RunRecord): Promise<void> {
    const outcome = await stopExtensionsCli(previous.cli, previous.targetApp, this.t.stopGraceMs);
    if (outcome === "lingering")
      this.log(
        "warn",
        `the extension host the last session left (group ${previous.cli?.pid}) outlived SIGKILL`,
      );
    if (outcome === "stopped")
      this.log(
        "info",
        `stopped the extension host the last session left (group ${previous.cli?.pid})`,
      );
    if (outcome === "reused")
      this.log(
        "warn",
        `the recorded extensions-cli PID ${previous.cli?.pid} now belongs to another process; left alone`,
      );
    if (previous.host !== undefined && (await stopProcess(previous.host, this.t.stopGraceMs))) {
      this.log(
        "warn",
        `stopped the recorded Extension Host PID ${previous.host.pid}, which ran outside its group`,
      );
    }
  }

  private listen(): Promise<void> {
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", (err) =>
        reject(
          new Error(`listening on ${this.files.socket} failed: ${err.message}`, { cause: err }),
        ),
      );
      server.listen(this.files.socket, () => resolve());
    });
  }

  private serve(socket: Socket): void {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", (err) => this.log("warn", `a control connection failed: ${err.message}`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        this.handle(line, socket);
        newline = buffer.indexOf("\n");
      }
    });
  }

  private reply(socket: Socket, body: object): void {
    if (!socket.destroyed) socket.write(`${JSON.stringify(body)}\n`);
  }

  private handle(line: string, socket: Socket): void {
    let req: unknown;
    try {
      req = JSON.parse(line);
    } catch (err) {
      this.reply(socket, { error: `a request that is not JSON: ${(err as Error).message}` });
      return;
    }
    const op = typeof req === "object" && req !== null && "op" in req ? req.op : undefined;
    if (op === "status") this.reply(socket, { status: this.snapshot() });
    else if (op === "up")
      void this.handleUp(req as UpRequest, socket).catch((err: unknown) =>
        this.failRequest(socket, "up", err),
      );
    else if (op === "down")
      void this.handleDown(req as DownRequest, socket).catch((err: unknown) =>
        this.failRequest(socket, "down", err),
      );
    else this.reply(socket, { error: `unknown request op ${JSON.stringify(op)}` });
  }

  private failRequest(socket: Socket, op: string, err: unknown): void {
    const message = `the supervisor failed handling ${op}: ${err instanceof Error ? err.message : String(err)}`;
    this.log("error", message);
    this.reply(socket, { result: { ok: false, liveEnded: false, error: message } });
  }

  private snapshot(): Snapshot {
    return {
      pid: process.pid,
      state: this.state,
      busy: this.ending ? "down" : this.waiters.size > 0 ? "up" : undefined,
      targetApp: this.record.targetApp,
      port: this.record.port,
      attached: this.state === "attached",
      record: this.record,
    };
  }

  // -------------------------------------------------------------------------
  // Requests

  /** Each `up` re-applies AC-35, AC-12 and AC-11 on arrival (AC-36), then waits for its condition. */
  private async handleUp(req: UpRequest, socket: Socket): Promise<void> {
    const refuse = (error: string) =>
      this.reply(socket, { result: { ok: false, error } satisfies UpResult });
    if (this.ending) return refuse("failed: session ending");
    const mismatch = sessionMismatch(this.record, req);
    if (mismatch !== undefined) return refuse(mismatch);
    const scan = await scanLives(this.record.targetApp);
    // Again after the scan: a down that began during it has answered every
    // waiter already.
    if (this.endingNow()) return refuse("failed: session ending");
    if (scan.other.length > 0) return refuse(otherAppMessage(scan.other));
    if (req.set !== undefined) {
      if (this.state === "launching" && this.launch?.set !== req.set) {
        return refuse(
          `Live is already being opened with ${this.launch?.set ?? "its default Set"}; run awh live down first.`,
        );
      }
      if (this.state !== "launching" && scan.target.length > 0) {
        return refuse(
          `Live is already running, so --set cannot open ${req.set}; run awh live down first.`,
        );
      }
    }
    const waiter: UpWaiter = {
      req,
      socket,
      deadline: Date.now() + req.timeoutMs,
      remoteOk: false,
      stopRemote: false,
      done: false,
    };
    this.waiters.add(waiter);
    socket.on("close", () => {
      waiter.done = true;
      waiter.stopRemote = true;
      this.waiters.delete(waiter);
    });
    if (req.requireRemote) this.watchRemote(waiter);
  }

  /** Row 22: run `open` and watch the Live scan for the new Live. */
  private async startLaunch(set: string | undefined): Promise<void> {
    const snapshot = (await scanLives(this.record.targetApp)).target;
    // A down that arrived during the scan has answered the up this was for.
    if (this.ending) return;
    this.launch = { snapshot, at: Date.now(), set };
    this.state = "launching";
    this.log(
      "info",
      `launching ${this.record.targetApp}${set === undefined ? "" : ` with ${set}`}`,
    );
    const launch = this.launch;
    void openApp(this.record.targetApp, set).then(
      (result) => {
        launch.open = result;
      },
      (err: unknown) => {
        launch.open = { code: -1, stderr: err instanceof Error ? err.message : String(err) };
      },
    );
  }

  private watchRemote(waiter: UpWaiter): void {
    const loop = async (): Promise<void> => {
      while (!waiter.stopRemote && !waiter.remoteOk) {
        try {
          await remotePing({
            port: waiter.req.remotePort,
            replyPort: waiter.req.remoteReplyPort,
            timeoutMs: 1000,
          });
          waiter.remoteOk = true;
        } catch (err) {
          // Silent until the waiter's timeout; the failure message names the device then (AC-16).
          if (!(err instanceof Error && err.cause instanceof OscReplyTimeoutError)) {
            this.log("warn", `pinging the AWH Remote device failed: ${(err as Error).message}`);
            await sleep(this.t.pollMs);
          }
        }
      }
    };
    waiter.remotePing = loop();
  }

  private async answerUp(waiter: UpWaiter, result: UpResult): Promise<void> {
    if (waiter.done) return;
    waiter.done = true;
    waiter.stopRemote = true;
    this.waiters.delete(waiter);
    await waiter.remotePing;
    this.reply(waiter.socket, { result });
  }

  /** The AC-16 message for an `up` that timed out, chosen from the current state. */
  private async upFailure(waiter: UpWaiter): Promise<string> {
    const seconds = Math.round(waiter.req.timeoutMs / 1000);
    if (this.lastScan.other.length > 0)
      return `${otherAppMessage(this.lastScan.other)} ${NEXT_STEPS}`;
    if (this.state === "launching" || this.state === "noLive") {
      return `Live did not start within ${seconds} s. The supervisor's log is ${this.files.log}. ${NEXT_STEPS}`;
    }
    if (this.state === "blocked") {
      const holder =
        this.blockedBy === undefined ? "another process" : await describeProcess(this.blockedBy);
      return (
        `The gateway did not come up: port ${this.record.port} is held by ${holder}, so the extension cannot serve it. ` +
        `Stop that process, or use another port. ${NEXT_STEPS}`
      );
    }
    if (this.state === "attached" && waiter.req.requireRemote && !waiter.remoteOk) {
      return (
        `The AWH Remote device did not answer on port ${waiter.req.remotePort ?? "9720"} within ${seconds} s. ` +
        `Check that the device is in the Set and enabled. ${NEXT_STEPS}`
      );
    }
    return (
      `The gateway did not attach within ${seconds} s. Live is up, so a start-up dialog such as crash recovery is the likeliest cause: ` +
      `answer it in Live. The extension's output is in the supervisor's log, ${this.files.log}. ${NEXT_STEPS}`
    );
  }

  private async answerWaitingUps(error: string): Promise<void> {
    await Promise.all([...this.waiters].map((w) => this.answerUp(w, { ok: false, error })));
  }

  /** `down`: rows 16 to 18, then quitting (rows 8 to 15) or stopping (row 7). */
  private async handleDown(req: DownRequest, socket: Socket): Promise<void> {
    const answer = (result: DownResult) => this.reply(socket, { result });
    await this.started;
    if (this.ending)
      return answer({ ok: false, liveEnded: false, error: "failed: session ending" });
    const mismatch = sessionMismatch(this.record, req);
    if (mismatch !== undefined) return answer({ ok: false, liveEnded: false, error: mismatch });
    this.ending = true;
    let ended: boolean;
    try {
      ended = await this.endSession(req, answer, socket);
    } catch (err) {
      // Once the socket is gone no command could reach a resumed supervisor.
      if (this.socketGone) return this.abandon(socket, err);
      const liveEnded = this.downLiveEnded;
      this.resume();
      if (!liveEnded) throw err;
      const message = err instanceof Error ? err.message : String(err);
      this.log("error", `ending the session failed after Live quit: ${message}`);
      return answer({
        ok: false,
        liveEnded: true,
        error: `Live quit, but ending the session failed: ${message}`,
      });
    }
    // A refusal leaves the session as it was.
    if (!ended) this.resume();
  }

  /**
   * Row 7 failed after removing the socket, so resuming would leave a
   * supervisor no command can reach. Answer the
   * down, release what is left, and exit; the next command finds the
   * record's processes and cleans up as after a crashed supervisor.
   */
  private async abandon(socket: Socket, err: unknown): Promise<void> {
    const reason = err instanceof Error ? err.message : String(err);
    const message = `${this.downLiveEnded ? "Live quit, but " : ""}ending the session failed: ${reason}`;
    this.log("error", `${message}; the supervisor exits`);
    try {
      await releaseLock(this.files, this.lock);
    } catch (releaseErr) {
      this.log("warn", `releasing the lock failed: ${(releaseErr as Error).message}`);
    }
    const result: DownResult = { ok: false, liveEnded: this.downLiveEnded, error: message };
    socket.end(`${JSON.stringify({ result })}\n`, () => {
      this.server?.close();
      this.exitCode?.(this.finish(1));
    });
  }

  /** The down itself; true once the session has ended and the reply is sent. */
  private async endSession(
    req: DownRequest,
    answer: (result: DownResult) => void,
    socket: Socket,
  ): Promise<boolean> {
    const deadline = Date.now() + req.timeoutMs;
    await this.answerWaitingUps("failed: session ending");
    // A poll that began before the down could still start a launch or a
    // host, or rewrite the record; later polls only settle a launch (see
    // poll). Waited for before row 16 and again after it.
    await this.pollIteration;
    // Row 16: let a launch settle, so the Live it opens is recorded first.
    const launching = this.state === "launching";
    while (this.state === "launching" && Date.now() < deadline) await sleep(this.t.pollMs);
    await this.pollIteration;
    const live = this.record.live;
    let liveEnded = false;
    if (live !== undefined && (live.launched || req.quitLive) && (await verify(live))) {
      const left = deadline - Date.now();
      const needed = req.force ? this.t.forcePointMs + MIN_QUIT_MS : MIN_QUIT_MS;
      if (launching && left < needed) {
        // The launch took the time the quit needed (AC-25's minimum, checked again here).
        answer({
          ok: false,
          liveEnded: false,
          error:
            `Live was still starting when the down arrived, and ${Math.max(0, Math.round(left / 1000))} s of the timeout ` +
            `were left, less than the ${needed / 1000} s a quit${req.force ? " with --force" : ""} needs. Run awh live down again.`,
        });
        return false;
      }
      const previous = this.state;
      this.state = "quitting";
      const outcome = await endLive({
        app: this.record.targetApp,
        live,
        timeoutMs: Math.max(0, deadline - Date.now()),
        force: req.force,
        forcePointMs: this.t.forcePointMs,
        pollMs: this.t.pollMs,
        log: (level, message) => this.log(level, message),
      });
      if (!outcome.ended) {
        // Rows 9, 10, 12, 14, 15: leave Live and the host running and resume.
        this.log("warn", `down failed: ${outcome.message}`);
        this.state = previous;
        answer({
          ok: false,
          liveEnded: false,
          error: `${outcome.message} Live and the gateway were left running.`,
        });
        return false;
      }
      liveEnded = true;
      this.downLiveEnded = true;
      this.log("info", `Live PID ${live.pid} exited${outcome.forced ? " after SIGTERM" : ""}`);
    }
    // Row 7.
    this.state = "stopping";
    await this.stopHost();
    await deleteRecord(this.files);
    this.socketGone = true;
    await rm(this.files.socket, { force: true });
    await releaseLock(this.files, this.lock);
    this.log("info", "session ended by awh live down");
    socket.end(
      `${JSON.stringify({ result: { ok: true, liveEnded } satisfies DownResult })}\n`,
      () => {
        this.server?.close();
        this.exitCode?.(this.finish(0));
      },
    );
    return true;
  }

  /** `ending`, read through a call so a check after an await is not narrowed away. */
  private endingNow(): boolean {
    return this.ending;
  }

  /** Back to supervising after a down that did not end the session. */
  private resume(): void {
    this.ending = false;
    this.downLiveEnded = false;
    if (this.state === "quitting" || this.state === "stopping") this.state = "connecting";
    if (!this.polling) void this.pollLoop();
  }

  // -------------------------------------------------------------------------
  // Host control

  private async startHost(): Promise<void> {
    if (this.record.live === undefined) return;
    if (this.extensionsCli === undefined) {
      try {
        this.extensionsCli = await findExtensionsCli();
      } catch (err) {
        this.log("warn", `cannot start extensions-cli: ${(err as Error).message}`);
        this.setBackoff();
        return;
      }
    }
    let logFd: number | undefined;
    try {
      logFd = openSync(this.files.log, "a");
      const child = startExtensionsCli({
        cli: this.extensionsCli,
        targetApp: this.record.targetApp,
        port: this.record.port,
        extensionDir: this.record.extensionDir,
        logFd,
      });
      this.cliChild = child;
      this.cliExit = undefined;
      child.on("exit", (code, signal) => {
        if (this.cliChild === child)
          this.cliExit = signal === null ? `exit code ${code}` : `signal ${signal}`;
      });
      child.on("error", (err) => {
        if (this.cliChild === child) this.cliExit = `spawn error: ${err.message}`;
      });
      const pid = child.pid;
      let id: Proc | undefined;
      try {
        id = pid === undefined ? undefined : await identity(pid);
      } catch (err) {
        // Unrecorded, the group could never be stopped later: stop it now.
        if (pid !== undefined) await stopUnrecorded(pid);
        this.cliChild = undefined;
        this.setBackoff();
        throw new Error(`recording extensions-cli PID ${pid} failed`, { cause: err });
      }
      if (id === undefined) {
        this.log(
          "warn",
          `extensions-cli PID ${pid} exited before it could be recorded; see its output above`,
        );
        this.cliChild = undefined;
        this.setBackoff();
        return;
      }
      this.record.cli = id;
      delete this.record.host;
      await writeRecord(this.files, this.record);
      this.log("info", `started extensions-cli PID ${id.pid} for Live PID ${this.record.live.pid}`);
    } finally {
      if (logFd !== undefined) closeSync(logFd);
    }
  }

  /**
   * Stops the recorded host. When its group outlives SIGKILL the record
   * keeps it and this throws, so the caller's next attempt stops it again
   * rather than taking its dying host for another process.
   */
  private async stopHost(): Promise<void> {
    const cli = this.record.cli;
    if (
      cli !== undefined &&
      (await stopExtensionsCli(cli, this.record.targetApp, this.t.stopGraceMs)) === "lingering"
    ) {
      throw new Error(`extensions-cli group ${cli.pid} is still running after SIGKILL`);
    }
    this.cliChild = undefined;
    this.cliExit = undefined;
    delete this.record.cli;
    delete this.record.host;
  }

  private setBackoff(): void {
    this.backoffUntil = Date.now() + this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.t.backoffMaxMs);
  }

  // -------------------------------------------------------------------------
  // Polling

  private async pollLoop(): Promise<void> {
    this.polling = true;
    try {
      for (;;) {
        if (this.state === "stopping") return;
        this.pollIteration = this.pollOnce();
        if (!(await this.pollIteration)) return;
        await sleep(this.t.pollMs);
      }
    } finally {
      this.polling = false;
    }
  }

  /** One turn of the loop; false when the supervisor is to stop polling. */
  private async pollOnce(): Promise<boolean> {
    let polled = false;
    try {
      if (!(await this.keepLock())) return false;
      await this.poll();
      polled = true;
      await this.keepRecord();
    } catch (err) {
      // A failed probe is not an event: the state stays, and the next poll looks again.
      this.log("warn", `poll failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      // Apart from the poll, so waiters still get their AC-16 answer while probes keep failing.
      await this.answerUps(polled);
    } catch (err) {
      this.log(
        "warn",
        `answering waiting ups failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return true;
  }

  /** Step 5 of the lock: re-link it when gone; row 1 when another verified holder owns it. */
  private async keepLock(): Promise<boolean> {
    if (this.state === "stopping") return false;
    // A down owns the lock and record until it ends or fails.
    if (this.ending) return true;
    const now = await readLock(this.files);
    if (now === undefined) {
      this.log("warn", `the lock ${this.files.lock} was missing; re-linked it`);
      await relinkLock(this.files, this.lock);
      return true;
    }
    if (now === "corrupt") {
      this.log("warn", `the lock ${this.files.lock} was corrupt; replaced it`);
      await relinkLock(this.files, this.lock);
      return true;
    }
    if (now.nonce === this.lock.nonce) return true;
    if (await verify(now)) {
      this.log(
        "warn",
        `${now.role} PID ${now.pid} holds the lock; stopping what this supervisor started and exiting`,
      );
      await this.stopHost();
      this.server?.close();
      this.exitCode?.(this.finish(0));
      return false;
    }
    return true;
  }

  /** AC-6: rewrites the record when it is missing, corrupt or different from the supervisor's. */
  private async keepRecord(): Promise<void> {
    if (this.state === "stopping" || this.ending) return;
    const want = `${JSON.stringify(this.record, null, 2)}\n`;
    let have: string | undefined;
    try {
      have = await readFile(this.files.record, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (have !== want) {
      if (have === undefined)
        this.log("warn", `the run record ${this.files.record} was missing; rewrote it`);
      else
        this.log(
          "warn",
          `the run record ${this.files.record} differed from the supervisor's; rewrote it`,
        );
      await writeRecord(this.files, this.record);
    }
  }

  /** `polled`: this turn's poll finished, so `attached` is current, not left from before a failed probe. */
  private async answerUps(polled: boolean): Promise<void> {
    const now = Date.now();
    for (const waiter of this.waiters) {
      if (polled && this.state === "attached" && (!waiter.req.requireRemote || waiter.remoteOk)) {
        await this.answerUp(waiter, { ok: true });
      } else if (now >= waiter.deadline) {
        waiter.stopRemote = true;
        await waiter.remotePing;
        await this.answerUp(waiter, { ok: false, error: await this.upFailure(waiter) });
      }
    }
  }

  /** One poll of the state machine; rows are checked in table order, first match wins. */
  private async poll(): Promise<void> {
    if (this.state === "quitting" || this.state === "stopping" || this.state === "start") return;
    // During a down only a launch still settles (row 16); nothing may start a host.
    if (this.ending && this.state !== "launching") return;
    const scan = await scanLives(this.record.targetApp);
    this.lastScan = scan;
    for (const other of scan.other) {
      if (!this.warnedOther.has(other.pid)) {
        this.warnedOther.add(other.pid);
        this.log(
          "warn",
          `a Live from another app runs: PID ${other.pid} (${other.exe}); no extension host while it runs`,
        );
      }
    }
    if (this.state === "launching") return this.pollLaunching(scan);
    if (this.state === "noLive") return this.pollNoLive(scan);
    return this.pollSession(scan);
  }

  private async pollLaunching(scan: LiveScan): Promise<void> {
    const launch = this.launch;
    if (launch === undefined) {
      this.state = "noLive";
      return;
    }
    const fresh = scan.target.filter((p) => !launch.snapshot.some((s) => sameProc(s, p)));
    const first = fresh[0];
    if (first !== undefined) {
      // Row 25 (Terms, "Launched"): exactly one new target Live and none before.
      const launched =
        launch.snapshot.length === 0 && fresh.length === 1 && scan.target.length === 1;
      this.record.live = { ...first, launched };
      this.launch = undefined;
      this.state = "connecting";
      this.log("info", `Live PID ${first.pid} started (launched: ${launched})`);
      await writeRecord(this.files, this.record);
      return;
    }
    if (launch.open !== undefined && launch.open.code !== 0) {
      // Row 24.
      const error = `open -a ${this.record.targetApp} failed (exit ${launch.open.code}): ${launch.open.stderr} ${NEXT_STEPS}`;
      this.log("warn", error);
      this.launch = undefined;
      this.state = "noLive";
      await this.answerWaitingUps(error);
      return;
    }
    if (Date.now() - launch.at >= this.record.timeoutMs) {
      // Row 26; a Live that appears later is recorded by row 23 as not launched.
      this.launch = undefined;
      this.state = "noLive";
      await this.answerWaitingUps(
        `Live did not start within ${Math.round(this.record.timeoutMs / 1000)} s. ${NEXT_STEPS}`,
      );
    }
  }

  private async pollNoLive(scan: LiveScan): Promise<void> {
    if (this.record.cli !== undefined) {
      // Left by row 19 when its group outlived SIGKILL; throws until it goes.
      await this.stopHost();
      await writeRecord(this.files, this.record);
    }
    const live = scan.target[0];
    const waiting = [...this.waiters][0];
    if (live === undefined) {
      // Row 22: an `up` waits and no Live runs.
      if (waiting !== undefined) await this.startLaunch(waiting.req.set);
      return;
    }
    // Row 23 (AC-5).
    this.record.live = { ...live, launched: false };
    this.state = "connecting";
    this.log("info", `Live PID ${live.pid} started outside the session; recorded as not launched`);
    await writeRecord(this.files, this.record);
  }

  /** Rows 19 to 21 and 27 to 33, for `connecting`, `attached` and `blocked`. */
  private async pollSession(scan: LiveScan): Promise<void> {
    const live = this.record.live;
    if (live === undefined || !(await verify(live))) {
      // Row 19 (AC-4).
      this.log("info", `Live PID ${live?.pid} exited; stopping the extension host`);
      try {
        await this.stopHost();
      } finally {
        // Live is gone either way; a host that outlived SIGKILL stays
        // recorded, and pollNoLive stops it again.
        delete this.record.live;
        this.state = "noLive";
        await writeRecord(this.files, this.record);
      }
      return;
    }
    for (const extra of scan.target) {
      if (extra.pid !== live.pid && !this.warnedExtraLive.has(extra.pid)) {
        // Row 20: logged, never recorded.
        this.warnedExtraLive.add(extra.pid);
        this.log(
          "warn",
          `a second Live from the target app runs (PID ${extra.pid}); it is not part of the session`,
        );
      }
    }
    if (scan.other.length > 0) {
      // Row 21 (AC-12).
      if (this.record.cli !== undefined) await this.stopHost();
      this.state = "connecting";
      return;
    }
    if (this.state === "blocked") {
      if ((await portHolder(this.record.port)) === undefined) {
        // Row 33.
        this.log("info", `the process holding port ${this.record.port} has gone`);
        this.blockedBy = undefined;
        this.setBackoff();
        this.state = "connecting";
      }
      return;
    }
    const cli = this.record.cli;
    if (cli !== undefined && this.cliExit !== undefined) {
      // Row 30 (AC-2).
      this.log(
        "warn",
        `extensions-cli PID ${cli.pid} exited (${this.cliExit}); restarting it in ${this.backoffMs} ms`,
      );
      await this.stopHost();
      this.setBackoff();
      this.state = "connecting";
      await writeRecord(this.files, this.record);
      return;
    }
    const holder = await portHolder(this.record.port);
    if (this.state === "attached") return this.pollAttached(holder);
    if (holder !== undefined) {
      const inGroup =
        cli !== undefined &&
        holder !== "unidentified" &&
        (await parentAndGroup(holder))?.pgid === cli.pid;
      if (!inGroup) {
        // Row 29 (AC-3).
        this.log(
          "warn",
          `gateway port ${this.record.port} is held by ${await describeProcess(holder)}, not by this session's Extension Host; stopping extensions-cli`,
        );
        await this.stopHost();
        this.blockedBy = holder;
        this.state = "blocked";
        await writeRecord(this.files, this.record);
        return;
      }
      if (this.record.host === undefined) {
        await this.acceptHost(holder, cli);
        return;
      }
      if (this.record.host.pid === holder && (await this.attachedNow())) {
        // Row 27.
        this.backoffMs = this.t.backoffMs;
        this.state = "attached";
        this.log("info", `gateway attached on port ${this.record.port}`);
      }
      return;
    }
    if (cli === undefined && Date.now() >= this.backoffUntil) {
      // Row 31.
      await this.startHost();
    }
  }

  /** Row 28: the listener is the recorded cli's child, in its group, running the target app's host executable. */
  private async acceptHost(holder: number, cli: Proc | undefined): Promise<void> {
    const live = this.record.live;
    if (cli === undefined || live === undefined) return;
    const [id, family] = await Promise.all([identity(holder), parentAndGroup(holder)]);
    if (id === undefined || family === undefined) return;
    if (
      id.exe !== hostExe(this.record.targetApp) ||
      family.ppid !== cli.pid ||
      family.pgid !== cli.pid
    )
      return;
    this.record.host = {
      ...id,
      forLive: { pid: live.pid, exe: live.exe, startTime: live.startTime },
    };
    this.log("info", `accepted Extension Host PID ${id.pid}`);
    await writeRecord(this.files, this.record);
  }

  /** Attached (design.md, "Accepting the host"): sdk ping, the recorded host listening and verified, for the recorded Live. */
  private async attachedNow(): Promise<boolean> {
    const { host, live } = this.record;
    if (host === undefined || live === undefined || !sameProc(host.forLive, live)) return false;
    if (!(await verify(host))) return false;
    try {
      return (await pingGateway(this.record.port, { timeoutMs: 1000 })).bridge.kind === "sdk";
    } catch (err) {
      this.log("info", `the gateway does not answer yet: ${(err as Error).message}`);
      return false;
    }
  }

  /** Row 32. */
  private async pollAttached(holder: number | "unidentified" | undefined): Promise<void> {
    const ok =
      this.record.host !== undefined &&
      holder === this.record.host.pid &&
      (await this.attachedNow());
    if (ok) return;
    this.log(
      "warn",
      `the gateway is no longer attached (listener ${holder === undefined ? "none" : String(holder)}); restarting the extension host in ${this.backoffMs} ms`,
    );
    await this.stopHost();
    this.setBackoff();
    this.state = "connecting";
    await writeRecord(this.files, this.record);
  }
}
