/**
 * Launching and quitting Live (design.md, "Live control"): `open -a` to
 * launch, `osascript` to ask the target app to quit by name, and SIGTERM
 * for `--force`.
 */
import { execFile, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { runTool, verify, type Proc } from "./procs.js";

/** The only app with the Extensions SDK (C17). */
export const DEFAULT_TARGET_APP = "/Applications/Ableton Live 12 Beta.app";

export interface TargetApp {
  path: string;
  /** What set it, for AC-28's message. */
  source: "--live" | "AWH_LIVE_APP" | "the default";
}

/** `--live`, else `AWH_LIVE_APP`, else the default, made absolute (not yet resolved). */
export function chooseTargetApp(flag: string | undefined, env: NodeJS.ProcessEnv): TargetApp {
  if (flag !== undefined) return { path: resolve(flag), source: "--live" };
  if (env.AWH_LIVE_APP !== undefined && env.AWH_LIVE_APP !== "") {
    return { path: resolve(env.AWH_LIVE_APP), source: "AWH_LIVE_APP" };
  }
  return { path: DEFAULT_TARGET_APP, source: "the default" };
}

/**
 * The target app resolved through symlinks, so it compares equal to what
 * `ps` reports; a missing app fails naming the path and what set it (AC-28).
 */
export async function resolveTargetApp(app: TargetApp): Promise<string> {
  if (!existsSync(app.path)) {
    throw new Error(
      `The Live application was not found. Checked: ${app.path} (from ${app.source}). ` +
        "Choose one with --live <app> or the AWH_LIVE_APP environment variable.",
    );
  }
  return realpath(app.path);
}

/** Resolves a path that may not exist, for comparing a `--live` flag with a session's app. */
export async function resolveIfPresent(path: string): Promise<string> {
  return existsSync(path) ? realpath(path) : path;
}

/** The name AppleScript addresses: the `.app` file name without `.app` (research.md, U6). */
export const appName = (app: string): string => basename(app).replace(/\.app$/, "");

/** Runs `open -a <app> [set]`. `open` returns no PID; the caller watches the Live scan. */
export async function openApp(
  app: string,
  set: string | undefined,
): Promise<{ code: number; stderr: string }> {
  const out = await runTool("open", ["-a", app, ...(set === undefined ? [] : [set])], 30_000);
  return { code: out.code, stderr: out.stderr.trim() };
}

export type QuitReply =
  | { kind: "ok" }
  | { kind: "cancelled" }
  | { kind: "timeout" }
  | { kind: "error"; detail: string };

/**
 * Asks the app named `name` to quit, with an AppleScript timeout of
 * `seconds`. The name travels as an argument, never in the script text.
 * Exit 0 means the request finished, not that Live exited (U6).
 */
export function askToQuit(
  name: string,
  seconds: number,
): { reply: Promise<QuitReply>; child: ChildProcess } {
  let child: ChildProcess | undefined;
  const reply = new Promise<QuitReply>((resolveReply) => {
    child = execFile(
      "osascript",
      [
        "-e",
        "on run argv",
        "-e",
        "with timeout of (item 2 of argv as integer) seconds",
        "-e",
        "tell application (item 1 of argv) to quit",
        "-e",
        "end timeout",
        "-e",
        "end run",
        name,
        String(seconds),
      ],
      { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } },
      (err, _stdout, stderr) => {
        if (err === null) {
          resolveReply({ kind: "ok" });
          return;
        }
        const number = /\((-?\d+)\)\s*$/m.exec(stderr)?.[1];
        if (number === "-128") resolveReply({ kind: "cancelled" });
        else if (number === "-1712") resolveReply({ kind: "timeout" });
        else {
          resolveReply({
            kind: "error",
            detail:
              number === undefined
                ? `osascript failed: ${stderr.trim() || err.message}`
                : `osascript failed with AppleScript error ${number}: ${stderr.trim()}`,
          });
        }
      },
    );
  });
  if (child === undefined) throw new Error("osascript was not started");
  return { reply, child };
}

/** The AppleScript timeout for a command timeout: 2 s less, so its answer comes first. */
export const appleScriptSeconds = (timeoutMs: number): number => Math.floor(timeoutMs / 1000) - 2;

export type EndOutcome =
  | { ended: true; forced: boolean }
  | { ended: false; reason: "dialog" | "cancelled" | "not-exited" | "error"; message: string };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Asks the verified `live` to quit and waits for its PID to go, within
 * `timeoutMs` (AC-22, AC-23). With `force`, a Live still running
 * `forcePointMs` after the request, while the request is pending or timed
 * out, is ended with SIGTERM (AC-25); a request that already succeeded
 * means Live is closing and is waited for instead, and a cancel is never
 * forced. A probe that fails is logged and the wait goes on, so a failed
 * `ps` is never read as "Live gone".
 */
export async function endLive(params: {
  app: string;
  live: Proc;
  timeoutMs: number;
  force: boolean;
  forcePointMs: number;
  pollMs: number;
  log: (level: "info" | "warn", message: string) => void;
}): Promise<EndOutcome> {
  const { app, live, timeoutMs, force, forcePointMs, pollMs, log } = params;
  const seconds = appleScriptSeconds(timeoutMs);
  const started = Date.now();
  const deadline = started + timeoutMs - 1000;
  const request = askToQuit(appName(app), seconds);
  let reply: QuitReply | undefined;
  void request.reply.then((r) => {
    reply = r;
  });
  log("info", `asked ${appName(app)} (PID ${live.pid}) to quit, AppleScript timeout ${seconds} s`);
  let terminated = false;
  const giveUp = (outcome: EndOutcome): EndOutcome => {
    if (request.child.exitCode === null) request.child.kill();
    return outcome;
  };
  for (;;) {
    let running: boolean;
    try {
      running = await verify(live);
    } catch (err) {
      log(
        "warn",
        `checking whether Live (PID ${live.pid}) still runs failed: ${(err as Error).message}`,
      );
      running = true;
    }
    if (!running) return { ended: true, forced: terminated };
    if (reply?.kind === "cancelled" && !terminated) {
      return giveUp({
        ended: false,
        reason: "cancelled",
        message: "The quit was cancelled in Live.",
      });
    }
    if (reply?.kind === "error")
      return giveUp({ ended: false, reason: "error", message: reply.detail });
    if (reply?.kind === "timeout" && !force) {
      return giveUp({
        ended: false,
        reason: "dialog",
        message:
          `Live did not quit within ${seconds} s; it is probably waiting on a dialog such as "save changes?". ` +
          "Answer it in Live, then run awh live down again.",
      });
    }
    const now = Date.now();
    if (
      force &&
      !terminated &&
      now - started >= forcePointMs &&
      (reply === undefined || reply.kind === "timeout")
    ) {
      log(
        "warn",
        `Live (PID ${live.pid}) has not quit ${forcePointMs} ms after being asked; sending SIGTERM (--force)`,
      );
      try {
        process.kill(live.pid, "SIGTERM");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
          throw new Error(
            `sending SIGTERM to Live (PID ${live.pid}) failed: ${(err as Error).message}`,
            {
              cause: err,
            },
          );
        }
      }
      terminated = true;
    }
    if (now >= deadline) {
      return giveUp({
        ended: false,
        reason: "not-exited",
        message: terminated
          ? `Live (PID ${live.pid}) did not exit after SIGTERM within the timeout.`
          : `Live accepted the quit but did not exit within ${Math.round(timeoutMs / 1000)} s; it may be waiting on a dialog.`,
      });
    }
    await sleep(pollMs);
  }
}
