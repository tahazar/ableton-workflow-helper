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
    `${JSON.stringify({ event, at: Date.now(), pid: process.pid, exe: process.execPath, ...extra })}\n`,
  );

log("live-start", { set: process.argv[2] ?? null });
// A slow quit (live-behaviour.json "slowQuitMs") models a large Set that
// takes a while to close after the quit was accepted.
process.on("SIGUSR1", () => {
  let delay = 0;
  try {
    delay =
      JSON.parse(fs.readFileSync(path.join(__dirname, "live-behaviour.json"), "utf8")).slowQuitMs ??
      0;
  } catch {
    delay = 0;
  }
  setTimeout(() => {
    log("live-quit");
    process.exit(0);
  }, delay);
});
process.on("SIGTERM", () => {
  log("live-terminated");
  process.exit(143);
});
setInterval(() => {}, 1 << 30);
