// Fake `osascript` for `osascript -e 'on run argv' ... -e 'end run' <name> <n>`:
// asks the fake Live of <name>.app to quit, per live-behaviour.json "quit":
//   "exit"   (default) quit at once; exit 0
//   "slow"   accept the quit and exit 0; Live closes after slowQuitMs
//   "dialog" leave Live running; after <n> s exit 1 with -1712, or exit 0
//            if Live dies meanwhile (research.md, U6)
//   "cancel" exit 1 with -128
//   "error"  exit 1 with -1743
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");

const dir = process.env.AWH_FAKE_DIR;
const args = process.argv.slice(2);
const name = args[args.length - 2];
const seconds = Number(args[args.length - 1]);
let behaviour = {};
try {
  behaviour = JSON.parse(fs.readFileSync(path.join(dir, "live-behaviour.json"), "utf8"));
} catch {
  behaviour = {};
}
fs.appendFileSync(
  path.join(dir, "events.log"),
  `${JSON.stringify({ event: "osascript", at: Date.now(), name, seconds, args })}\n`,
);

const exe = `${dir}/${name}.app/Contents/MacOS/Live`;
const livePid = () => {
  const out = childProcess.execFileSync(path.join(dir, "bin", "ps"), ["-axo", "pid=,comm="], {
    encoding: "utf8",
  });
  const line = out.split("\n").find((l) => l.trim().endsWith(exe));
  return line ? Number(line.trim().split(/\s+/)[0]) : undefined;
};
const fail = (code, text) => {
  process.stderr.write(`0:42: execution error: ${name} got an error: ${text} (${code})\n`);
  process.exit(1);
};

const pid = livePid();
if (pid === undefined) fail(-600, "Application isn't running.");
const quit = behaviour.quit ?? "exit";
if (quit === "cancel") fail(-128, "User canceled.");
if (quit === "error") fail(-1743, "Not authorized to send Apple events.");
if (quit === "exit" || quit === "slow") {
  process.kill(pid, "SIGUSR1");
  process.exit(0);
}
const deadline = Date.now() + seconds * 1000;
const timer = setInterval(() => {
  try {
    process.kill(pid, 0);
  } catch {
    clearInterval(timer);
    process.exit(0);
  }
  if (Date.now() >= deadline) {
    clearInterval(timer);
    fail(-1712, "AppleEvent timed out.");
  }
}, 20);
