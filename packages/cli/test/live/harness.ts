import { onTestFinished } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { constants, existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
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
import { decodeOscMessage, encodeOscMessage } from "../../src/osc.js";
import type { CliResult } from "../helpers.js";

/**
 * A test rig for `awh live`: a temp directory holding fake Live apps, a
 * fake built extension, the fakes of every process boundary the design
 * names (design.md, "Tests") first on PATH, a state directory, and free
 * ports. Commands run in-process through `run()`; the supervisor they
 * start runs as a real child process from the built CLI.
 */

const FAKES = fileURLToPath(new URL("./fakes/", import.meta.url));
const CORE_URL = pathToFileURL(
  fileURLToPath(new URL("../../../core/dist/index.js", import.meta.url)),
).href;
const REAL_PS = ["/bin/ps", "/usr/bin/ps"].find((p) => existsSync(p)) ?? "ps";
// A node built against a shared libnode (Homebrew's) finds it at
// @loader_path/../lib, so every linked copy gets a `lib` beside its
// parent directory pointing at node's own.
const NODE_LIB = join(dirname(realpathSync(process.execPath)), "..", "lib");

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
  /** How the fake osascript answers a quit; "slow" returns at once and Live exits after slowQuitMs. */
  quit?: "exit" | "slow" | "dialog" | "cancel" | "error";
  slowQuitMs?: number;
  /** The fake extensions-cli never connects. */
  connect?: "never";
  /** How long the fake extensions-cli takes to connect or fail. */
  connectMs?: number;
  /** The fake extensions-cli waits for `openGate()` before connecting. */
  gate?: boolean;
  /** The fake `open` fails. */
  open?: "fail";
}

export interface LiveEvent {
  event: string;
  /** Date.now() when the fake logged it. */
  at: number;
  pid?: number;
  [key: string]: unknown;
}

export interface RunOptions {
  /** Options before `live`, such as `-p <port>` or `--json`. */
  global?: string[];
  /** Environment on top of the rig's. */
  env?: Record<string, string>;
  /** The platform `run()` is told it runs on. */
  platform?: NodeJS.Platform;
  /** Timings on top of TEST_TIMINGS, for tests that need wider margins. */
  timings?: Partial<Record<keyof typeof TEST_TIMINGS, number>>;
}

export interface Identity {
  pid: number;
  exe: string;
  startTime: string;
}

export interface LiveRig {
  dir: string;
  stateDir: string;
  /** The target app, `<dir>/Fake Live.app`. */
  app: string;
  /** The fake built extension `extensions-cli` should run from. */
  extensionDir: string;
  port: number;
  remotePort: number;
  remoteReplyPort: number;
  env: Record<string, string>;
  setBehaviour(b: Behaviour): Promise<void>;
  openGate(): Promise<void>;
  /**
   * Runs `awh [global...] live <cmd> --timings ... <args>` in-process; `up`
   * and `status` also get the rig's Remote ports.
   */
  live(cmd: "up" | "status" | "down", args?: string[], opts?: RunOptions): Promise<CliResult>;
  events(): Promise<LiveEvent[]>;
  /** Starts a fake Live the way a person would, outside any session. */
  startLive(app?: string, set?: string): Promise<number>;
  /** Builds another fake Live app, e.g. a stable Suite beside the beta. */
  makeApp(name: string): Promise<string>;
  /** A TCP listener on the gateway port that is not an Extension Host. */
  /** `marker` is on its command line, for tests that look for it in a message. */
  occupyPort(answerPing: boolean): Promise<{ pid: number; marker: string; stop(): void }>;
  /** Supervisors started for this rig, found by their AWH_LIVE_STATE_DIR. */
  supervisorPids(): number[];
  /** A fake AWH Remote device that answers /awh/ping with `version`. */
  startRemote(version: string): Promise<void>;
  readRecord(): Promise<unknown>;
  waitFor<T>(what: string, probe: () => Promise<T | undefined>, ms?: number): Promise<T>;
  alive(pid: number): boolean;
  /** Sends one JSON request to the supervisor's socket and collects the reply objects. */
  request(body: object): Promise<Record<string, unknown>[]>;
  /** The gateway's /ping, or undefined when nothing answers. */
  ping(): Promise<{ bridge?: { kind?: string } } | undefined>;
  /** Identity as the design records it, read through the rig's `ps`. */
  identityOf(pid: number): Identity;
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

// Hard links keep `ps` reporting the linked path, as for a real Live, and
// cost nothing. They come from a copy of node, never node itself: macOS
// may resolve a multiply-linked executable's path through any of its
// links, and a node built against a shared libnode then looks for
// @loader_path/../lib beside whichever link it picked. Linking the real
// binary into the temp directory would break every node on the machine
// while the links exist. Every link of the copy, the copy included, has
// a `lib` beside its parent directory.
const NODE_CACHE_PREFIX = `awh-live-node-${process.version}-`;
const NODE_CACHE = join(tmpdir(), `${NODE_CACHE_PREFIX}${process.pid}`);
const NODE_COPY = join(NODE_CACHE, "bin", "node");

process.on("exit", () => rmSync(NODE_CACHE, { recursive: true, force: true }));

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

// A worker killed mid-run skips its exit handler and leaves its copy.
function removeStaleCaches(): void {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(NODE_CACHE_PREFIX)) continue;
    const pid = Number(name.slice(NODE_CACHE_PREFIX.length));
    if (Number.isInteger(pid) && !pidAlive(pid)) {
      rmSync(join(tmpdir(), name), { recursive: true, force: true });
    }
  }
}

async function linkNode(dest: string): Promise<void> {
  if (!existsSync(NODE_COPY)) {
    removeStaleCaches();
    await mkdir(join(NODE_CACHE, "bin"), { recursive: true });
    await linkNodeLib(NODE_CACHE);
    await copyFile(process.execPath, NODE_COPY, constants.COPYFILE_FICLONE);
    await chmod(NODE_COPY, 0o755);
  }
  await link(NODE_COPY, dest);
}

async function linkNodeLib(parentOfBinDir: string): Promise<void> {
  if (existsSync(NODE_LIB)) await symlink(NODE_LIB, join(parentOfBinDir, "lib"));
}

async function buildApp(dir: string, name: string): Promise<string> {
  const app = join(dir, `${name}.app`);
  await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
  await mkdir(join(app, "Contents", "Helpers", "ExtensionHost"), { recursive: true });
  await linkNodeLib(join(app, "Contents"));
  await linkNodeLib(join(app, "Contents", "Helpers"));
  await linkNode(join(app, "Contents", "MacOS", "Live"));
  await linkNode(join(app, "Contents", "Helpers", "ExtensionHost", "node"));
  return app;
}

async function writeExecutable(path: string, body: string): Promise<void> {
  await writeFile(path, body);
  await chmod(path, 0o755);
}

/** The environment of a process as `NAME=value` strings, for cleanup. */
function environmentOf(pid: number): string[] {
  try {
    if (process.platform === "linux") {
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    }
    return execFileSync(REAL_PS, ["eww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    }).split(" ");
  } catch {
    return [];
  }
}

// Commands run in-process and read process.env, and a supervisor they
// spawn inherits it. Tests start several commands at once, so the
// variables are saved when the first run starts and restored only when
// the last one ends.
let envUsers = 0;
let savedEnv = new Map<string, string | undefined>();

async function runLive(
  argv: string[],
  env: Record<string, string>,
  platform: NodeJS.Platform,
): Promise<CliResult> {
  if (envUsers === 0) savedEnv = new Map();
  for (const key of Object.keys(env)) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  }
  envUsers++;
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
    envUsers--;
    if (envUsers === 0) {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
}

// The Linux fake ps computes start times from the boot time; reading it
// once per rig keeps a clock step from moving a process's start time
// between two looks (design.md, "Tests").
function linuxClock(): Record<string, string> {
  if (process.platform !== "linux") return {};
  const btime = /btime (\d+)/.exec(readFileSync("/proc/stat", "utf8"))?.[1] ?? "";
  const ticks = execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim();
  return { AWH_FAKE_BTIME: btime, AWH_FAKE_CLK_TCK: ticks };
}

export async function makeLiveRig(): Promise<LiveRig> {
  if (!["/usr/sbin/lsof", "/usr/bin/lsof", "/bin/lsof"].some((p) => existsSync(p))) {
    throw new Error("awh live tests need lsof (design.md, Tests); install it");
  }
  const dir = await realpath(await mkdtemp(join(tmpdir(), "awh-live-")));
  const stateDir = join(dir, "state");
  const bin = join(dir, "bin");
  const extensionDir = join(dir, "extension");
  await mkdir(stateDir);
  await mkdir(bin);
  await mkdir(join(extensionDir, "dist"), { recursive: true });
  await writeFile(join(extensionDir, "manifest.json"), "{}");
  await writeFile(join(extensionDir, "dist", "main.js"), "");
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
  // The real node, linked, so `ps` reports one executable from the first
  // look; AC-29's version test puts its own wrapper first on PATH.
  await linkNodeLib(dir);
  await linkNode(join(bin, "node"));
  await writeExecutable(
    join(bin, "osascript"),
    `#!/bin/sh\nexec "${node}" "${dir}/osascript.cjs" "$@"\n`,
  );
  await writeExecutable(join(bin, "ps"), `#!/bin/sh\nexec "${node}" "${dir}/ps.cjs" "$@"\n`);
  // Executable with a node shebang, as the real `extensions-cli` is
  // (research.md, U9), so an implementation that checks PATH for an
  // executable finds it.
  await chmod(join(dir, "extensions-cli.cjs"), 0o755);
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
  const remoteReplyPort = await freeUdpPort();
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    AWH_LIVE_STATE_DIR: stateDir,
    AWH_LIVE_APP: app,
    AWH_EXTENSION_DIR: extensionDir,
    AWH_PORT: String(port),
    AWH_FAKE_DIR: dir,
    AWH_REAL_PS: REAL_PS,
    AWH_CORE_URL: CORE_URL,
    ...linuxClock(),
  };
  const children: ChildProcess[] = [];
  const closers: (() => void)[] = [];

  // Through the rig's `ps`: on Linux it lists processes without a terminal
  // and full paths, which the real procps `ps -axo` does not.
  const psLines = (args: string[]): string[] => {
    try {
      return execFileSync(join(bin, "ps"), args, {
        encoding: "utf8",
        env: { ...process.env, ...env },
      }).split("\n");
    } catch {
      return [];
    }
  };
  const pidOf = (l: string) => Number(l.trim().split(/\s+/)[0]);
  const supervisorPids = (): number[] =>
    psLines(["-axo", "pid=,command="])
      .filter((l) => l.includes("live supervise"))
      .map(pidOf)
      .filter((pid) => environmentOf(pid).includes(`AWH_LIVE_STATE_DIR=${stateDir}`));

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
    extensionDir,
    port,
    remotePort,
    remoteReplyPort,
    env,
    setBehaviour: (b) => writeFile(join(dir, "live-behaviour.json"), JSON.stringify(b)),
    openGate: () => writeFile(join(dir, "gate-open"), ""),
    live: (cmd, args = [], opts = {}) =>
      runLive(
        [
          ...(opts.global ?? []),
          "live",
          cmd,
          "--timings",
          JSON.stringify({ ...TEST_TIMINGS, ...opts.timings }),
          ...(cmd === "down"
            ? []
            : [
                "--remote-port",
                String(remotePort),
                "--remote-reply-port",
                String(remoteReplyPort),
              ]),
          ...args,
        ],
        { ...env, ...opts.env },
        // The commands under test target macOS; only AC-30's tests pass another platform.
        opts.platform ?? "darwin",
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
      const server = answerPing
        ? `require("http").createServer((q,s)=>{s.setHeader("content-type","application/json");s.end(JSON.stringify({service:"awh-gateway",bridge:{kind:"other",name:"another gateway"},uptimeMs:1}))})`
        : `require("net").createServer(()=>{})`;
      // The child prints "listening" only once it holds the port itself,
      // so a fake host that bound first cannot pass for it.
      const script = `${server}.on("error",e=>{console.error(e.message);process.exit(1)}).listen(${port},"127.0.0.1",()=>console.log("listening"));setInterval(()=>{},1<<30)`;
      const marker = `awh-port-holder-${Math.random().toString(36).slice(2)}`;
      const child = spawn(process.execPath, ["-e", script, dir, marker], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (d: Buffer) => {
          if (d.toString().includes("listening")) resolve();
        });
        child.on("exit", (code) =>
          reject(new Error(`the port holder exited (${code}) before listening`)),
        );
      });
      return { pid: child.pid ?? -1, marker, stop: () => child.kill("SIGKILL") };
    },
    startRemote: async (version) => {
      const socket = createSocket("udp4");
      socket.on("message", (msg) => {
        if (decodeOscMessage(msg).address === "/awh/ping") {
          socket.send(encodeOscMessage("/awh/pong", [version]), remoteReplyPort, "127.0.0.1");
        }
      });
      await new Promise<void>((resolve) => socket.bind(remotePort, "127.0.0.1", resolve));
      closers.push(() => socket.close());
    },
    readRecord: () => readJson(join(stateDir, "session.json")),
    waitFor: async (what, probe, ms = 8000) => {
      const deadline = Date.now() + ms;
      const late = Symbol("late");
      for (;;) {
        // A probe that hangs must not outlast the deadline.
        const value = await Promise.race([
          probe(),
          new Promise<typeof late>((r) =>
            setTimeout(() => r(late), Math.max(0, deadline - Date.now())),
          ),
        ]);
        if (value !== late && value !== undefined) return value;
        if (Date.now() >= deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    alive,
    supervisorPids,
    // The protocol is one JSON object per line each way and says nothing of
    // closing, so a request is answered by its first `status` or `result`
    // line, within 10 s.
    request: (body) =>
      new Promise((resolve, reject) => {
        const socket = connect(join(stateDir, "supervisor.sock"));
        const replies: Record<string, unknown>[] = [];
        let buffer = "";
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error(`no reply to ${JSON.stringify(body)} within 10 s`));
        }, 10_000);
        socket.setEncoding("utf8");
        socket.on("connect", () => socket.write(`${JSON.stringify(body)}\n`));
        socket.on("data", (chunk: string) => {
          buffer += chunk;
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            const reply: unknown = JSON.parse(line);
            if (typeof reply !== "object" || reply === null) {
              reject(new Error(`a reply that is not a JSON object: ${line}`));
              return;
            }
            replies.push(Object.fromEntries(Object.entries(reply)));
            if ("status" in reply || "result" in reply) {
              clearTimeout(timer);
              socket.end();
              resolve(replies);
              return;
            }
            newline = buffer.indexOf("\n");
          }
        });
        socket.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      }),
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
    identityOf: (pid) => {
      const out = execFileSync(join(bin, "ps"), ["-o", "lstart=,comm=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, ...env, LC_ALL: "C", TZ: "UTC" },
      }).trimEnd();
      return { pid, startTime: out.slice(0, 24), exe: out.slice(24).trim() };
    },
  };

  onTestFinished(async () => {
    for (const close of closers) close();
    const lock = (await readJson(join(stateDir, "supervisor.lock"))) as
      | { pid?: number }
      | undefined;
    // Every process started for this rig: fakes carry its directory on
    // their command line, and supervisors carry its state directory in
    // their environment, including one that lost the lock and is not
    // recorded anywhere.
    // Supervisors first, so none starts another extensions-cli between the
    // scan and the kill; then everything else the rig started.
    const kill = (pid: number) => {
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    };
    for (const pid of [...supervisorPids(), lock?.pid ?? -1]) kill(pid);
    const fakes = psLines(["-axo", "pid=,command="])
      .filter((l) => l.includes(dir))
      .map(pidOf);
    const pids = new Set<number>([...fakes, ...children.map((c) => c.pid ?? -1)]);
    for (const pid of pids) {
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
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
 * A plain long-lived process, for locks and records that name a process
 * the tool did not start. It leads its own process group, so a wrong
 * `kill(-pid)` reaches it too.
 */
export function spawnSleeper(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1<<30)"], {
    stdio: "ignore",
    detached: true,
  });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  return child;
}

/** A PATH whose first `node` reports `version` for `--version`, for AC-29's version check. */
export async function oldNodeOnPath(rig: LiveRig, version: string): Promise<string> {
  const wrapperDir = join(rig.dir, "old-node");
  await mkdir(wrapperDir);
  await writeExecutable(
    join(wrapperDir, "node"),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nexec "${process.execPath}" "$@"\n`,
  );
  return `${wrapperDir}:${rig.env.PATH ?? ""}`;
}

/** The line of command output about one component, e.g. `componentLine(out, "Live")`. */
export function componentLine(output: string, component: string): string {
  return (
    output
      .split("\n")
      .map((l) => l.trimStart())
      .find((l) => l.startsWith(component)) ?? ""
  );
}
