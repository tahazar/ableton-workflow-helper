import { Command, Option } from "commander";
import { REMOTE_PORT, REMOTE_REPLY_PORT } from "../remote.js";
import { GatewayUnreachableError, pingGateway } from "../gateway-client.js";
import {
  GATEWAY_ONLY_CAVEAT,
  LiveCommandError,
  collectStatus,
  formatStatus,
  liveDown,
  liveUp,
  resolveSession,
  type Flags,
  type StatusReport,
} from "./client.js";
import { liveFiles } from "./state.js";
import { DEFAULT_TIMINGS, runSupervisor, type Timings } from "./supervisor.js";

/** Output sinks, as `run()` receives them. */
export interface LiveIo {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
}

/**
 * What `awh live` reads from its surroundings that tests replace: the
 * platform, so the macOS-only commands can be checked from Linux CI.
 */
export interface LiveDeps {
  platform: NodeJS.Platform;
}

const FORCE_HELP =
  "End Live without waiting on any dialog if it has not quit 10 s after being asked. " +
  "Unsaved changes are lost, and Live shows a crash-recovery dialog on its next start.";

/** Every command needs at least this long (design.md, "AppleScript timeout"). */
const MIN_TIMEOUT_MS = 5000;

/** `--timings` (hidden): test timings over the defaults; nothing reads them from the environment. */
export function parseTimings(json: string | undefined): Timings {
  if (json === undefined) return DEFAULT_TIMINGS;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (err) {
    throw new LiveCommandError(`--timings must be JSON: ${(err as Error).message}`, { cause: err });
  }
  if (typeof value !== "object" || value === null)
    throw new LiveCommandError("--timings must be a JSON object");
  const timings: Timings = { ...DEFAULT_TIMINGS };
  for (const [key, v] of Object.entries(value)) {
    if (!(key in DEFAULT_TIMINGS) || typeof v !== "number" || !(v > 0)) {
      throw new LiveCommandError(
        `--timings: ${key} must be one of ${Object.keys(DEFAULT_TIMINGS).join(", ")} with a positive number`,
      );
    }
    timings[key as keyof Timings] = v;
  }
  return timings;
}

function parseSeconds(flag: string, value: string): number {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new LiveCommandError(`${flag} must be a positive number of seconds, got "${value}"`);
  }
  const ms = Math.round(seconds * 1000);
  if (ms < MIN_TIMEOUT_MS)
    throw new LiveCommandError(`${flag} must be at least ${MIN_TIMEOUT_MS / 1000} s, got ${value}`);
  return ms;
}

function parsePort(flag: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LiveCommandError(`${flag} must be a port from 1 to 65535, got "${value}"`);
  }
  return port;
}

interface Ctx {
  program: Command;
  io: LiveIo;
  deps: LiveDeps;
  setExit: (code: number) => void;
}

const files = (): ReturnType<typeof liveFiles> => liveFiles(process.env);
const timingsOption = (): Option => new Option("--timings <json>").hideHelp();
const globals = (ctx: Ctx) => ctx.program.opts<{ port: string; json: boolean }>();
const flags = (ctx: Ctx, cmd: { live?: string }): Flags => ({
  live: cmd.live,
  port: parsePort("--port", globals(ctx).port, 0),
  portExplicit: ctx.program.getOptionValueSource("port") === "cli",
});
const macOnly = (ctx: Ctx, name: string): void => {
  if (ctx.deps.platform !== "darwin") {
    throw new LiveCommandError(
      `awh live ${name} runs only on macOS (this is ${ctx.deps.platform}).`,
    );
  }
};

/**
 * Registers `awh live up | status | down` and the hidden `supervise`
 * subcommand (design.md, "Commands").
 */
export function registerLiveCommands(
  program: Command,
  io: LiveIo,
  deps: LiveDeps,
  setExit: (code: number) => void,
): void {
  const ctx: Ctx = { program, io, deps, setExit };
  const live = program
    .command("live")
    .description("Start, check and stop Live and the AWH gateway without Live's GUI")
    .addHelpText(
      "after",
      `\nState directory (run record, lock, socket, log): ${files().dir}\nSet AWH_LIVE_STATE_DIR to use another.`,
    );
  registerUp(live, ctx);
  registerStatus(live, ctx);
  registerDown(live, ctx);
  registerSupervise(live, ctx);
}

function registerUp(live: Command, ctx: Ctx): void {
  live
    .command("up")
    .description("Start Live and the gateway, or report them as already up")
    .option("--live <app>", "the Live application (default: AWH_LIVE_APP, then the beta)")
    .option("--set <file>", "open this Set when Live starts")
    .option("--timeout <seconds>", "how long to wait for the gateway", "60")
    .option("--require-remote", "also wait for the AWH Remote device", false)
    .option("--remote-port <port>", "AWH Remote OSC port")
    .option("--remote-reply-port <port>", "port the AWH Remote replies on")
    .addOption(timingsOption())
    .action(
      async (cmd: {
        live?: string;
        set?: string;
        timeout: string;
        requireRemote: boolean;
        remotePort?: string;
        remoteReplyPort?: string;
        timings?: string;
      }) => {
        macOnly(ctx, "up");
        const code = await liveUp(
          files(),
          {
            flags: flags(ctx, cmd),
            timeoutMs: parseSeconds("--timeout", cmd.timeout),
            set: cmd.set,
            requireRemote: cmd.requireRemote,
            remote: {
              port: parsePort("--remote-port", cmd.remotePort, REMOTE_PORT),
              replyPort: parsePort("--remote-reply-port", cmd.remoteReplyPort, REMOTE_REPLY_PORT),
            },
            timings: parseTimings(cmd.timings),
            json: globals(ctx).json,
          },
          ctx.io,
        );
        ctx.setExit(code);
      },
    );
}

function registerStatus(live: Command, ctx: Ctx): void {
  live
    .command("status")
    .description("Report Live, the supervisor, the gateway and the AWH Remote device")
    .option("--live <app>", "the Live application")
    .option("--gateway-only", "check only that the gateway answers (works through a tunnel)", false)
    .option("--remote-port <port>", "AWH Remote OSC port")
    .option("--remote-reply-port <port>", "port the AWH Remote replies on")
    .addOption(timingsOption())
    .action(
      async (cmd: {
        live?: string;
        gatewayOnly: boolean;
        remotePort?: string;
        remoteReplyPort?: string;
        timings?: string;
      }) => {
        const json = globals(ctx).json;
        const print = (report: StatusReport, extra?: string) =>
          ctx.io.stdout.write(
            json
              ? `${JSON.stringify(extra === undefined ? report : { ...report, note: extra }, null, 2)}\n`
              : `${formatStatus(report)}${extra === undefined ? "" : `${extra}\n`}`,
          );
        if (cmd.gatewayOnly) {
          // AC-21: one check, from anywhere, through a tunnel if need be.
          const port = flags(ctx, cmd).port;
          const answers = await pingGateway(port, { timeoutMs: 1000 }).catch((err: unknown) => {
            if (err instanceof GatewayUnreachableError) return undefined;
            throw err;
          });
          const notChecked = { state: "not checked" };
          print(
            {
              live: notChecked,
              supervisor: notChecked,
              gateway: { state: answers ? "answers" : "down", bridge: answers?.bridge.kind, port },
              remote: notChecked,
            },
            GATEWAY_ONLY_CAVEAT,
          );
          ctx.setExit(answers ? 0 : 1);
          return;
        }
        const timings = parseTimings(cmd.timings);
        const warn = (m: string) => ctx.io.stderr.write(`${m}\n`);
        const session = await resolveSession(files(), flags(ctx, cmd), timings, warn);
        const report = await collectStatus({
          files: files(),
          session,
          remote: {
            port: parsePort("--remote-port", cmd.remotePort, REMOTE_PORT),
            replyPort: parsePort("--remote-reply-port", cmd.remoteReplyPort, REMOTE_REPLY_PORT),
          },
          warn,
        });
        print(report);
        ctx.setExit(report.gateway.state === "up" ? 0 : 1);
      },
    );
}

function registerDown(live: Command, ctx: Ctx): void {
  live
    .command("down")
    .description("End the session: quit a Live that `up` launched, and stop the gateway")
    .option("--live <app>", "the Live application")
    .option("--quit-live", "also quit a Live that `up` did not launch", false)
    .option("--force", FORCE_HELP, false)
    .option("--end-supervisor", "end a supervisor that does not answer, then clean up", false)
    .option("--timeout <seconds>", "how long to wait for Live to quit", "60")
    .addOption(timingsOption())
    .action(
      async (cmd: {
        live?: string;
        quitLive: boolean;
        force: boolean;
        endSupervisor: boolean;
        timeout: string;
        timings?: string;
      }) => {
        macOnly(ctx, "down");
        const timings = parseTimings(cmd.timings);
        const timeoutMs = parseSeconds("--timeout", cmd.timeout);
        if (cmd.force && timeoutMs < timings.forcePointMs + MIN_TIMEOUT_MS) {
          // AC-25: the quit request must still be pending when force fires.
          throw new LiveCommandError(
            `--force needs a --timeout of at least ${(timings.forcePointMs + MIN_TIMEOUT_MS) / 1000} s, ` +
              `so a cancel made in Live before the ${timings.forcePointMs / 1000} s force point is seen; got ${cmd.timeout} s.`,
          );
        }
        const code = await liveDown(
          files(),
          {
            flags: flags(ctx, cmd),
            timeoutMs,
            quitLive: cmd.quitLive,
            force: cmd.force,
            endSupervisor: cmd.endSupervisor,
            timings,
          },
          ctx.io,
        );
        ctx.setExit(code);
      },
    );
}

function registerSupervise(live: Command, ctx: Ctx): void {
  live
    .command("supervise", { hidden: true })
    .requiredOption("--live <app>", "the resolved target app")
    .requiredOption("--extension-dir <dir>", "the extension directory")
    .requiredOption("--timeout <seconds>", "the starting up's timeout")
    .addOption(timingsOption())
    .action(
      async (cmd: { live: string; extensionDir: string; timeout: string; timings?: string }) => {
        const code = await runSupervisor({
          files: files(),
          targetApp: cmd.live,
          port: parsePort("--port", globals(ctx).port, 0),
          extensionDir: cmd.extensionDir,
          timeoutMs: Number(cmd.timeout) * 1000,
          timings: parseTimings(cmd.timings),
        });
        // Child processes and sockets the supervisor left would keep it alive.
        process.exit(code);
      },
    );
}
