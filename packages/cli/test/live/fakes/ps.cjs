// Fake `ps`. It hides any real Live or Extension Host (paths outside the
// test's directory), so a Live running on the owner's Mac never reaches a
// test, and passes every other process through, including the supervisor
// and the commands.
//
// macOS: runs the real ps and drops those lines.
// Linux: procps prints `comm` as a 15-character name and reads `-a` as
// "with a terminal", so this builds the macOS output itself from /proc for
// the fields the design uses (pid, ppid, pgid, lstart, comm, command):
// `comm` is the full executable path and `lstart` is the start time in the
// C locale and UTC, computed from one boot time.
const childProcess = require("node:child_process");
const fs = require("node:fs");

const dir = process.env.AWH_FAKE_DIR;
const hidden = (line) =>
  (line.includes(".app/Contents/MacOS/Live") || line.includes("/Helpers/ExtensionHost/node")) &&
  !line.includes(dir);

const args = process.argv.slice(2);

if (process.platform === "darwin") {
  let out = "";
  let status = 0;
  try {
    out = childProcess.execFileSync(process.env.AWH_REAL_PS, args, { encoding: "utf8" });
  } catch (err) {
    out = err.stdout ?? "";
    status = err.status ?? 1;
  }
  process.stdout.write(
    out
      .split("\n")
      .filter((line) => !hidden(line))
      .join("\n"),
  );
  process.exit(status);
}

const fields = [];
let pids;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-o" || a.endsWith("o"))
    fields.push(...args[++i].split(",").map((f) => f.replace("=", "")));
  else if (a === "-p") pids = args[++i].split(",").map(Number);
}

// One boot time and tick rate per rig (AWH_FAKE_BTIME, AWH_FAKE_CLK_TCK),
// so a clock step cannot move a start time between two calls.
const bootSeconds = Number(process.env.AWH_FAKE_BTIME);
const ticks = Number(process.env.AWH_FAKE_CLK_TCK);
const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");
const lstart = (startTicks) => {
  const d = new Date((bootSeconds + Math.floor(startTicks / ticks)) * 1000);
  const day = String(d.getUTCDate()).padStart(2, " ");
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${day} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
};

const describe = (pid) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const exe = fs.readlinkSync(`/proc/${pid}/exe`);
    const cmd = fs
      .readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\0")
      .filter(Boolean)
      .join(" ");
    const values = {
      pid,
      ppid: rest[1],
      pgid: rest[2],
      lstart: lstart(Number(rest[19])),
      comm: exe,
      command: cmd,
      args: cmd,
    };
    return fields.map((f) => String(values[f])).join(" ");
  } catch {
    return undefined;
  }
};

const all = fs
  .readdirSync("/proc")
  .filter((n) => /^\d+$/.test(n))
  .map(Number);
const lines = (pids ?? all).map(describe).filter((l) => l !== undefined && !hidden(l));
process.stdout.write(lines.length ? `${lines.join("\n")}\n` : "");
process.exit(pids && lines.length === 0 ? 1 : 0);
