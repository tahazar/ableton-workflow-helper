import { onTestFinished } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { run } from "../../src/index.js";
import type { CliResult } from "../helpers.js";

/**
 * A test rig for `awh live`: a temp directory holding fake Live apps, the
 * fakes of every process boundary the design names (design.md, "Tests")
 * first on PATH, a state directory, and free ports. Commands run
 * in-process through `run()`; the supervisor they start runs as a real
 * child process from the built CLI.
 */

const FAKES = fileURLToPath(new URL("./fakes/", import.meta.url));
const CORE_URL = pathToFileURL(
  fileURLToPath(new URL("../../../core/dist/index.js", import.meta.url)),
).href;
const REAL_PS = ["/bin/ps", "/usr/bin/ps"].find((p) => existsSync(p)) ?? "ps";

/** Fast timings for every command (design.md, "Tests"): thresholds stay at least five polls. */
export const TEST_TIMINGS = {
  pollMs: 100,
  backoffMs: 200,
  backoffMaxMs: 1000,
  forcePointMs: 1000,
  unresponsiveMs: 1000,
  stopGraceMs: 300,
} as const;

export interface Behaviour {
  /** How the fake osascript answers a quit. */
  quit?: "exit" | "dialog" | "cancel" | "error";
  /** The fake extensions-cli never connects. */
  connect?: "never";
  /** How long the fake extensions-cli takes to connect or fail. */
  connectMs?: number;
  /** The fake `open` fails. */
  open?: "fail";
}

export interface RunOptions {
  /** Options before `live`, such as `-p <port>`. */
  global?: string[];
  /** Environment on top of the rig's. */
  env?: Record<string, string>;
  /** The platform `run()` is told it runs on. */
  platform?: NodeJS.Platform;
}

export interface LiveEvent {
  event: string;
  pid?: number;
  [key: string]: unknown;
}

export interface LiveRig {
  dir: string;
  stateDir: string;
  /** The target app, `<dir>/Fake Live.app`. */
  app: string;
  port: number;
  remotePort: number;
  env: Record<string, string>;
  setBehaviour(b: Behaviour): Promise<void>;
  /** Runs `awh [global...] live <cmd> --timings ... <args>` in-process. */
  live(cmd: "up" | "status" | "down", args?: string[], opts?: RunOptions): Promise<CliResult>;
  events(): Promise<LiveEvent[]>;
  /** Starts a fake Live the way a person would, outside any session. */
  startLive(app?: string, set?: string): Promise<number>;
  /** Builds another fake Live app, e.g. a stable Suite beside the beta. */
  makeApp(name: string): Promise<string>;
  /** A TCP listener on the gateway port that is not an Extension Host. */
  occupyPort(answerPing: boolean): Promise<{ pid: number; stop(): void }>;
  readRecord(): Promise<unknown>;
  waitFor<T>(what: string, probe: () => Promise<T | undefined>, ms?: number): Promise<T>;
  alive(pid: number): boolean;
  /** Pids of fake processes started under this rig's directory. */
  pidsUnder(): number[];
  /** Sends one JSON request to the supervisor's socket and collects the reply lines. */
  request(body: object): Promise<unknown[]>;
  /** The gateway's /ping, or undefined when nothing answers. */
  ping(): Promise<{ bridge?: { kind?: string } } | undefined>;
  /** Identity as the design records it, read through the rig's `ps`. */
  identityOf(pid: number): { pid: number; exe: string; startTime: string };
}

async function freeTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function freeUdpPort(): Promise<number> {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    socket.bind(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

// One link per app to the node binary: hard links keep `ps` reporting the
// fake app's path, as for a real Live, and cost nothing on one filesystem.
async function linkNode(dest: string): Promise<void> {
  try {
    await link(process.execPath, dest);
  } catch {
    await copyFile(process.execPath, dest);
    await chmod(dest, 0o755);
  }
}

// A node built against a shared libnode (Homebrew's) finds it at
// @loader_path/../lib, so each linked copy gets a `lib` beside its parent
// directory pointing at node's own.
const NODE_LIB = join(dirname(realpathSync(process.execPath)), "..", "lib");

async function buildApp(dir: string, name: string): Promise<string> {
  const app = join(dir, `${name}.app`);
  for (const sub of [["MacOS"], ["Helpers", "ExtensionHost"]]) {
    await mkdir(join(app, "Contents", ...sub), { recursive: true });
    if (existsSync(NODE_LIB)) await symlink(NODE_LIB, join(app, "Contents", ...sub, "..", "lib"));
  }
  await linkNode(join(app, "Contents", "MacOS", "Live"));
  await linkNode(join(app, "Contents", "Helpers", "ExtensionHost", "node"));
  return app;
}

async function writeExecutable(path: string, body: string): Promise<void> {
  await writeFile(path, body);
  await chmod(path, 0o755);
}

function psLines(args: string[]): string[] {
  try {
    return execFileSync(REAL_PS, args, { encoding: "utf8" }).split("\n");
  } catch {
    return [];
  }
}

export async function makeLiveRig(): Promise<LiveRig> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "awh-live-")));
  const stateDir = join(dir, "state");
  const bin = join(dir, "bin");
  await mkdir(stateDir);
  await mkdir(bin);
  for (const f of [
    "fake-live.cjs",
    "fake-host.mjs",
    "extensions-cli.cjs",
    "osascript.cjs",
    "ps.cjs",
  ]) {
    await copyFile(join(FAKES, f), join(dir, f));
  }
  const app = await buildApp(dir, "Fake Live");
  const node = process.execPath;
  await writeExecutable(
    join(bin, "node"),
    `#!/bin/sh\n# Fake node on PATH: reports AWH_FAKE_NODE_VERSION for --version, else runs the real node.\n` +
      `if [ "$1" = "--version" ]; then echo "\${AWH_FAKE_NODE_VERSION:-v24.11.0}"; exit 0; fi\n` +
      `exec "${node}" "$@"\n`,
  );
  await writeExecutable(
    join(bin, "osascript"),
    `#!/bin/sh\nexec "${node}" "${dir}/osascript.cjs" "$@"\n`,
  );
  await writeExecutable(join(bin, "ps"), `#!/bin/sh\nexec "${node}" "${dir}/ps.cjs" "$@"\n`);
  await symlink(join(dir, "extensions-cli.cjs"), join(bin, "extensions-cli"));
  await writeExecutable(
    join(bin, "open"),
    `#!/bin/sh\n# Fake open -a <app> [set]: starts the fake Live of <app>.\n` +
      `[ "$1" = "-a" ] || { echo "fake open: expected -a" >&2; exit 2; }\n` +
      `if grep -q '"open": *"fail"' "${dir}/live-behaviour.json" 2>/dev/null; then echo "The application cannot be opened. (-10827)" >&2; exit 1; fi\n` +
      `[ -x "$2/Contents/MacOS/Live" ] || { echo "Unable to find application named '$2'" >&2; exit 1; }\n` +
      `if [ -n "$3" ]; then nohup "$2/Contents/MacOS/Live" "${dir}/fake-live.cjs" "$3" >/dev/null 2>&1 &\n` +
      `else nohup "$2/Contents/MacOS/Live" "${dir}/fake-live.cjs" >/dev/null 2>&1 & fi\n` +
      `exit 0\n`,
  );
  await writeFile(join(dir, "live-behaviour.json"), "{}");

  const port = await freeTcpPort();
  const remotePort = await freeUdpPort();
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    AWH_LIVE_STATE_DIR: stateDir,
    AWH_LIVE_APP: app,
    AWH_PORT: String(port),
    AWH_FAKE_DIR: dir,
    AWH_REAL_PS: REAL_PS,
    AWH_CORE_URL: CORE_URL,
  };
  const children: ChildProcess[] = [];

  const pidsUnder = (): number[] =>
    psLines(["-axo", "pid=,command="])
      .filter((l) => l.includes(dir))
      .map((l) => Number(l.trim().split(/\s+/)[0]))
      .filter((pid) => Number.isInteger(pid) && pid !== process.pid);

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const readJson = async (file: string): Promise<unknown> => {
    try {
      return JSON.parse(await readFile(file, "utf8")) as unknown;
    } catch {
      return undefined;
    }
  };

  const rig: LiveRig = {
    dir,
    stateDir,
    app,
    port,
    remotePort,
    env,
    setBehaviour: (b) => writeFile(join(dir, "live-behaviour.json"), JSON.stringify(b)),
    live: (cmd, args = [], opts = {}) =>
      runLive(
        [...(opts.global ?? []), "live", cmd, "--timings", JSON.stringify(TEST_TIMINGS), ...args],
        { ...env, ...opts.env },
        opts.platform ?? process.platform,
      ),
    events: async () => {
      try {
        return (await readFile(join(dir, "events.log"), "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as LiveEvent);
      } catch {
        return [];
      }
    },
    startLive: async (target = app, set) => {
      const child = spawn(
        join(target, "Contents", "MacOS", "Live"),
        [join(dir, "fake-live.cjs"), ...(set ? [set] : [])],
        { detached: true, stdio: "ignore", env: { ...process.env, ...env } },
      );
      child.unref();
      children.push(child);
      const pid = child.pid ?? -1;
      await rig.waitFor("the fake Live to log its start", async () =>
        (await rig.events()).some((e) => e.event === "live-start" && e.pid === pid)
          ? true
          : undefined,
      );
      return pid;
    },
    makeApp: (name) => buildApp(dir, name),
    occupyPort: async (answerPing) => {
      const script = answerPing
        ? `require("http").createServer((q,s)=>{s.setHeader("content-type","application/json");s.end(JSON.stringify({service:"other",bridge:{kind:"other"}}))}).listen(${port},"127.0.0.1")`
        : `require("net").createServer(()=>{}).listen(${port},"127.0.0.1")`;
      const child = spawn(process.execPath, ["-e", `${script};setInterval(()=>{},1<<30)`, dir], {
        stdio: "ignore",
      });
      children.push(child);
      await rig.waitFor(
        "the port to be taken",
        async () =>
          new Promise<true | undefined>((resolve) => {
            const socket = connect(port, "127.0.0.1", () => {
              socket.destroy();
              resolve(true);
            });
            socket.once("error", () => resolve(undefined));
          }),
      );
      return { pid: child.pid ?? -1, stop: () => child.kill("SIGKILL") };
    },
    readRecord: () => readJson(join(stateDir, "session.json")),
    waitFor: async (what, probe, ms = 8000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const value = await probe();
        if (value !== undefined) return value;
        if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    alive,
    pidsUnder,
    request: (body) =>
      new Promise((resolve, reject) => {
        const socket = connect(join(stateDir, "supervisor.sock"));
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("connect", () => socket.write(`${JSON.stringify(body)}\n`));
        socket.on("data", (chunk: string) => (buffer += chunk));
        socket.on("end", () =>
          resolve(
            buffer
              .split("\n")
              .filter(Boolean)
              .map((l) => JSON.parse(l) as unknown),
          ),
        );
        socket.on("error", reject);
      }),
    identityOf: (pid) => {
      const out = execFileSync(join(bin, "ps"), ["-o", "lstart=,comm=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, ...env, LC_ALL: "C", TZ: "UTC" },
      }).trimEnd();
      return { pid, startTime: out.slice(0, 24), exe: out.slice(24).trim() };
    },
    ping: async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/ping`, {
          signal: AbortSignal.timeout(1000),
        });
        return (await res.json()) as { bridge?: { kind?: string } };
      } catch {
        return undefined;
      }
    },
  };

  onTestFinished(async () => {
    const lock = (await readJson(join(stateDir, "supervisor.lock"))) as
      | { pid?: number }
      | undefined;
    const record = (await readJson(join(stateDir, "session.json"))) as
      | { supervisor?: { pid?: number } }
      | undefined;
    const pids = new Set<number>([
      ...pidsUnder(),
      ...children.map((c) => c.pid ?? -1),
      lock?.pid ?? -1,
      record?.supervisor?.pid ?? -1,
    ]);
    for (const pid of pids) {
      if (pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    await rm(dir, { recursive: true, force: true });
  });

  return rig;
}

/**
 * Runs the CLI in-process through `run()`, as `runCli` in ../helpers.ts
 * does, with the platform passed in. `env` is set on `process.env` for the
 * run so a supervisor the command spawns inherits it, then restored.
 */
async function runLive(
  argv: string[],
  env: Record<string, string>,
  platform: NodeJS.Platform,
): Promise<CliResult> {
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  let stdout = "";
  let stderr = "";
  try {
    const status = await run(
      argv,
      {
        stdout: { write: (chunk: string) => (stdout += chunk) },
        stderr: { write: (chunk: string) => (stderr += chunk) },
      },
      { platform },
    );
    return { status, stdout, stderr };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Spawns a plain process and returns its pid, for locks held by a "command". */
export function spawnSleeper(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1<<30)"], { stdio: "ignore" });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  return child;
}

/** The `packages/extension` directory the supervisor should run extensions-cli from. */
export const EXTENSION_DIR = fileURLToPath(new URL("../../../extension", import.meta.url));
