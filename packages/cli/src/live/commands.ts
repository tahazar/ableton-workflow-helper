import { Command, Option } from "commander";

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

/**
 * Registers `awh live up | status | down` and the hidden `supervise`
 * subcommand (design.md, "Commands"). The actions are not implemented
 * yet; each reports that and exits 1.
 */
export function registerLiveCommands(
  program: Command,
  io: LiveIo,
  deps: LiveDeps,
  setExit: (code: number) => void,
): void {
  const live = program
    .command("live")
    .description("Start, check and stop Live and the AWH gateway without Live's GUI");

  const notImplemented = (name: string) => (): void => {
    io.stderr.write(`awh live ${name}: not implemented (platform ${deps.platform})\n`);
    setExit(1);
  };
  const timings = (): Option => new Option("--timings <json>").hideHelp();

  live
    .command("up")
    .description("Start Live and the gateway, or report them as already up")
    .option("--live <app>", "the Live application (default: AWH_LIVE_APP, then the beta)")
    .option("--set <file>", "open this Set when Live starts")
    .option("--timeout <seconds>", "how long to wait for the gateway", "60")
    .option("--require-remote", "also wait for the AWH Remote device", false)
    .option("--remote-port <port>", "AWH Remote OSC port")
    .option("--remote-reply-port <port>", "port the AWH Remote replies on")
    .addOption(timings())
    .action(notImplemented("up"));

  live
    .command("status")
    .description("Report Live, the supervisor, the gateway and the AWH Remote device")
    .option("--live <app>", "the Live application")
    .option("--gateway-only", "check only that the gateway answers (works through a tunnel)", false)
    .option("--remote-port <port>", "AWH Remote OSC port")
    .option("--remote-reply-port <port>", "port the AWH Remote replies on")
    .addOption(timings())
    .action(notImplemented("status"));

  live
    .command("down")
    .description("End the session: quit a Live that `up` launched, and stop the gateway")
    .option("--live <app>", "the Live application")
    .option("--quit-live", "also quit a Live that `up` did not launch", false)
    .option("--force", FORCE_HELP, false)
    .option("--end-supervisor", "end a supervisor that does not answer", false)
    .option("--timeout <seconds>", "how long to wait for Live to quit", "60")
    .addOption(timings())
    .action(notImplemented("down"));

  live
    .command("supervise", { hidden: true })
    .addOption(timings())
    .action(notImplemented("supervise"));
}
