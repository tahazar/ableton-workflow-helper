// Fake Live, run by `<tmp>/<Name>.app/Contents/MacOS/Live` (a link to the
// node binary) so `ps` reports the same executable path a real Live has.
// argv: [exe, this script, set?]. It stays alive until asked to quit:
// SIGUSR1 is the fake osascript's normal quit, SIGTERM the force. Each
// event is appended to events.log beside this script for the tests.
const fs = require("node:fs");
const path = require("node:path");

const log = (event, extra = {}) =>
  fs.appendFileSync(
    path.join(__dirname, "events.log"),
    `${JSON.stringify({ event, pid: process.pid, exe: process.execPath, ...extra })}\n`,
  );

log("live-start", { set: process.argv[2] ?? null });
process.on("SIGUSR1", () => {
  log("live-quit");
  process.exit(0);
});
process.on("SIGTERM", () => {
  log("live-terminated");
  process.exit(143);
});
setInterval(() => {}, 1 << 30);
