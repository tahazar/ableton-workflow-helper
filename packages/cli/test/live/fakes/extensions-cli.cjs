#!/usr/bin/env node
// Fake `extensions-cli`, copied onto PATH as `extensions-cli` and run as
// `node <script> run --live <app> --storage-directory <d> --temp-directory <d>`.
// Like the real one (research.md, U1), it neither starts nor waits for
// Live: with no Live from <app> running it fails after the connect time.
// Otherwise it spawns the Extension Host as a child in its own process
// group (U9) and lives as long as the host does.
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");

const dir = process.env.AWH_FAKE_DIR;
const behaviour = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "live-behaviour.json"), "utf8"));
  } catch {
    return {};
  }
};
const log = (event, extra = {}) =>
  fs.appendFileSync(
    path.join(dir, "events.log"),
    `${JSON.stringify({ event, at: Date.now(), pid: process.pid, ...extra })}\n`,
  );

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const app = flag("--live");
log("cli-start", { args, cwd: process.cwd(), port: process.env.AWH_PORT ?? null });

const liveRunning = () => {
  const out = childProcess.execFileSync(path.join(dir, "bin", "ps"), ["-axo", "comm="], {
    encoding: "utf8",
  });
  return out.split("\n").some((line) => line.trim() === `${app}/Contents/MacOS/Live`);
};

// With "gate", wait for the test to create gate-open, so it can take the
// port first without racing the fake host.
const gated = () => behaviour().gate === true && !fs.existsSync(path.join(dir, "gate-open"));
const connectMs = behaviour().connectMs ?? 200;
const whenOpen = (then) => (gated() ? setTimeout(() => whenOpen(then), 20) : then());
whenOpen(() =>
  setTimeout(() => {
    if (behaviour().connect === "never" || !liveRunning()) {
      process.stdout.write("✗ Failed to connect to Live within 10s.\n");
      log("cli-failed");
      process.exit(1);
    }
    const host = childProcess.spawn(
      `${app}/Contents/Helpers/ExtensionHost/node`,
      [path.join(dir, "fake-host.mjs"), process.env.AWH_CORE_URL],
      { stdio: "inherit" },
    );
    process.stdout.write("✓ Connected to Live. Press Ctrl+C to stop.\n");
    process.on("SIGTERM", () => {
      host.kill("SIGTERM");
      process.exit(0);
    });
    host.on("exit", (code) => process.exit(code ?? 1));
  }, connectMs),
);
