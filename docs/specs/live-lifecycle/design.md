# Design: Live lifecycle (`awh live up | status | down`)

- Status: draft, 2026-12-01
- Requirements: `requirements.md` (draft, AC-1 to AC-38)
- Research: `research.md`

This design says how each criterion holds. The state tables below are the
precise rule for every combination of supervisor, Live, extension host and
request. Where `requirements.md` and a table disagree, the table is wrong
and gets fixed; the criteria stay the contract.

## Shape

```
awh live up/status/down ──(Unix socket, JSON lines)──▶ supervisor ──spawn──▶ extensions-cli run ──▶ Extension Host :port
        │                                                  │  │                                          ▲
        │ (no supervisor: under the lock)                  │  └─ open -a / osascript / SIGTERM ──▶ Live ─┘
        └──────────── run record, lock, log (state dir) ◀──┘
```

One new module directory, `packages/cli/src/live/`, plus one function in
`@awh/core` and one line in the extension:

| File | Holds |
| --- | --- |
| `live/state.ts` | State-dir paths, the run record type, its read (through `readStateFile`) and atomic write, the lock |
| `live/procs.ts` | Process inspection: identity, Live scan, port holder, children |
| `live/live-app.ts` | Launch (`open -a`), normal quit (`osascript`), force (SIGTERM) |
| `live/host.ts` | Start and stop `extensions-cli run`, find its Extension Host |
| `live/supervisor.ts` | The supervisor process: state machine, socket server |
| `live/client.ts` | Commands' side: find or start the supervisor, send requests, the no-supervisor paths |
| `live/commands.ts` | `awh live up | status | down` registration, output, exit codes |
| `core/src/bridge/port.ts` | `gatewayPort(env)`: `AWH_PORT` or 8720 (AC-31) |

The supervisor runs as `awh live supervise`, a hidden subcommand, so it is
the same executable as the CLI and needs no separate install.

## State directory

One directory per user, independent of the current directory, so every
checkout and worktree, and a shell over SSH, find the same session (AC-1,
AC-35): `~/Library/Application Support/awh/live` on macOS, overridden by
`AWH_LIVE_STATE_DIR` (tests, and the Linux CI). Before listening, the
supervisor checks that `supervisor.sock`'s full path fits the 104-byte
`sun_path` limit on macOS and fails with that limit and the path if not;
the default is 67 bytes for this user. `awh live --help` prints the
resolved directory.

| File | Written by | Content |
| --- | --- | --- |
| `supervisor.lock` | lock holder | `{pid, exe, startTime, role: "supervisor" or "command"}` |
| `session.json` | supervisor, or a command under the lock | the run record |
| `supervisor.sock` | supervisor | control channel |
| `supervisor.log` | supervisor | its own log and `extensions-cli` stdout and stderr |
| `storage/`, `temp/` | `extensions-cli` | `--storage-directory`, `--temp-directory` (AC-2) |

The run record:

```ts
type Proc = { pid: number; exe: string; startTime: string };
type RunRecord = {
  version: 1;
  targetApp: string;          // absolute .app path
  port: number;
  timeoutMs: number;          // from the up that started the supervisor
  supervisor: Proc;
  live?: Proc & { launched: boolean };
  cli?: Proc;                 // extensions-cli, written right after spawn
  host?: Proc & { forLive: Proc };  // Extension Host, and the Live it was started for
};
```

The lock names only its holder; `record.supervisor` is what the session
was started by. They differ while a command holds the lock, so they are
two facts, not one stored twice.

Writes go to `session.json.<pid>.tmp` and then `rename`, which is atomic
on one filesystem (POSIX `rename(2)`), so a reader never sees half a file.
`readStateFile` reads it: a missing file is no record, a corrupt one warns
and counts as missing (AC-32). Every supervisor poll compares the file
with its in-memory record and rewrites it when it is missing, corrupt or
different (AC-6).

## Process identity (`procs.ts`)

All `ps` and `lsof` calls run with `LC_ALL=C`, asynchronously, so a slow
call never stalls the socket.

- **Identity.** `ps -o lstart=,comm= -p <pid>`. On macOS `comm` is the full
  executable path, spaces included (checked: `ps -axo comm=` lists
  `.../loginwindow.app/Contents/MacOS/loginwindow`). `lstart` is the
  fixed-width first 24 characters in the C locale; `comm` is the rest.
  `verify(proc)` is true when `ps` answers for the PID and both match.
  `lstart` has 1 s resolution; a PID reused within the same second by the
  same executable is the only case it misses.
- **Command line.** `ps -o command= -p <pid>`, for messages that name a
  process (AC-3, AC-14, AC-27).
- **Attached without comparing times.** The Extension Host's record holds
  the Live it was started for (`forLive`). The host is attached to the
  current Live when `forLive` equals `record.live`. The supervisor starts
  a host only after it has seen that Live, so no timestamp comparison is
  needed.
- **Live scan.** `ps -axo pid=,lstart=,comm=`, keeping lines whose `comm`
  ends in `.app/Contents/MacOS/Live`. Those under the target app are
  target Lives; the rest are other-app Lives (AC-12).
- **Port holder.** `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fp` gives the
  listener's PID; exit 1 with no output means no listener, any other
  failure is an error naming `lsof`. It runs only when the gateway does
  not answer as the recorded host or when `status` asks, not on every
  poll.
- **Extension Host.** Measured: its executable is
  `<app>/Contents/Helpers/ExtensionHost/node` (`research.md`, U1 run).
  Unmeasured: whether its parent is `extensions-cli` (U9). The design
  finds it by executable path and by having started after the recorded
  `extensions-cli`; if U9 shows it is a direct child, the parent check is
  added.

## The lock (AC-1, AC-34)

1. Write the holder JSON to `supervisor.lock.<pid>.tmp`, then
   `link(tmp, "supervisor.lock")`. `link` fails with `EEXIST` when the
   lock exists, so the lock never exists without its content. Remove the
   temp file either way.
2. On `EEXIST`, read the lock and `stat` it. If its holder verifies, the
   lock is held: a supervisor holder means "a supervisor runs"; a command
   holder means wait (AC-34).
3. If its holder does not verify, `rename` it to
   `supervisor.lock.<pid>.stale`, then `stat` the moved file. When its
   inode is the one judged in step 2, the stale lock is gone: delete the
   moved file and retry step 1. When it is not, another process replaced
   the lock in between: rename it back with `link` (which fails if a
   newer one exists), delete the moved name, and retry from step 2.
4. A supervisor checks on every poll that the lock still names it, and
   exits at once if not.

A supervisor holds the lock for its whole life and removes it on exit. A
command takes it only for `down`'s no-supervisor rows (AC-27) and releases
it before exiting. A new supervisor that finds a verified command holder
waits for it, within the starting `up`'s timeout, like any other command
(AC-34).

## Control channel

`supervisor.sock`, a Unix domain socket served with `node:net`; one JSON
object per line each way.

| Request | Replies |
| --- | --- |
| `{"op":"status"}` | one `{"status": Snapshot}` line, served at once even while another request runs |
| `{"op":"up", set?, requireRemote, remotePort, timeoutMs}` | progress lines `{"progress": ...}`, then `{"result": {ok, components, error?}}` |
| `{"op":"down", quitLive, force, timeoutMs}` | progress lines, then `{"result": {ok, liveEnded, error?}}` |

`status` is answered from the current snapshot, with `busy: <op>` while
another request runs (AC-37). `up` requests do not block each other:
each waits on the state machine and is answered when its condition holds
or its timeout passes. A `down` is exclusive: when it arrives, every
waiting `up` is answered "failed: session ending", then the `down` runs.
Requests that arrive after a `down` has started get "failed: session
ending". A client that gets no `status` reply within 5 s reports the
supervisor `unresponsive` (AC-37).

A socket file whose supervisor is gone refuses connections; the lock
decides whether a supervisor runs, never the socket's existence. A new
supervisor removes a stale socket file before listening.

## Live control (`live-app.ts`)

- **Default target app.** `/Applications/Ableton Live 12 Beta.app`, the
  only app with the SDK (C17); `--live` and `AWH_LIVE_APP` override it
  (AC-28).
- **Launch.** Snapshot the target Lives, run `open -a <targetApp> [set]`,
  then poll the Live scan every 500 ms until the snapshot changes.
  Exactly one new target Live and none before: `launched: true`.
  Anything else: `launched: false` (Terms, "Launched").
- **Normal quit.** `osascript -e 'with timeout of <n> seconds' -e 'quit
  app "<name>"' -e 'end timeout'`, where `<name>` is the `.app` file name
  without `.app`, which U6 showed reaches only that app. The outcome
  comes from the exit status and the error number in stderr: 0 means the
  request finished, `-128` cancelled, `-1712` timed out. Any other number
  (for example `-1743`, Apple Events not authorized, which an SSH session
  may hit; unmeasured, U10) is a failure that names the number and
  `osascript`. Exit 0 does not prove a normal exit (U6), so the
  supervisor always waits for the PID to disappear.
- **AppleScript timeout.** `n` is the command timeout less 2 s. With
  `--force` the command timeout must be at least 15 s, so `n` is at least
  13 s and the request is still pending at the 10 s force point (AC-25).
- **Force.** SIGTERM to the verified Live PID, then wait for it to go
  (U6: under a second, also at the save dialog).

## Extension host (`host.ts`)

- **Start.** Spawn `extensions-cli run --live <targetApp>
  --storage-directory <state>/storage --temp-directory <state>/temp` with
  `cwd` set to the state directory, `detached: true` (it leads its own
  process group, C8), stdio to `supervisor.log`, and `AWH_PORT=<port>`
  in its environment (U8). Write `cli` to the record at once, then
  `host` (with `forLive`) when the Extension Host is found, so a crash in
  between leaves `cli` recorded and stoppable (AC-13, AC-27).
- **Stop.** SIGTERM to the process group, SIGKILL to the group after
  2.5 s if any member remains, then remove `cli` and `host` from the
  record. With 500 ms polling, Live's exit to a stopped host stays within
  AC-4's 5 s. U2 showed SIGTERM to `extensions-cli` exits 0 and takes the
  host with it; the SIGKILL covers a host that outlives it.
- **Gateway check.** `GET /ping` through the typed wrapper (see
  "Reuse"). The port holder is classified only once `host` is recorded,
  so the supervisor's own host binding the port is never "not ours".

## The extension

`packages/extension/src/main.ts` passes `gatewayPort(process.env)` instead
of `DEFAULT_GATEWAY_PORT`. `gatewayPort` lives in `@awh/core` beside
`DEFAULT_GATEWAY_PORT` and is tested there (AC-31). U8 showed `AWH_PORT`
in the Extension Host's environment; whether the extension's runtime
exposes it as `process.env` is U11, checked by logging it once in dev
mode before AC-31's test is written.

## Supervisor state machine

The supervisor polls every 500 ms: the Live scan, the recorded processes'
identity, the lock, the record file, and the gateway. Nothing notifies a
process when another process it did not spawn exits, so polling is the
signal.

States:

| State | Meaning |
| --- | --- |
| `noLive` | No target Live runs |
| `launching` | `open` ran for an `up`; waiting for the Live scan to change |
| `connecting` | Live runs; a host is starting, or the supervisor waits out a backoff |
| `attached` | The gateway is attached (Terms) |
| `blocked` | Live runs; a process the supervisor did not start holds the port |
| `quitting` | A `down` asked Live to quit; waiting on `osascript` or the PID |
| `stopping` | Stopping the host before exit |

Rows are checked in table order and the first match wins. "Host" means
`extensions-cli` and its Extension Host; "backoff" starts at 2 s, doubles
to 30 s, and resets on entering `attached` (AC-2). The timings come from
a `Timings` object that the supervisor reads from `AWH_LIVE_TIMINGS` (JSON)
when set, so tests can shorten them; defaults are the values above.

| # | From | Event | Action | To |
| --- | --- | --- | --- | --- |
| 1 | any | lock no longer names this supervisor | exit without touching processes | end |
| 2 | start | lock held by a verified supervisor | exit | end |
| 3 | start | lock held by a verified command | wait, within `timeoutMs` | start |
| 4 | start | adopted target Live found | record `live` (`launched` kept if it is the record's verified Live, else false); stop every verified `cli` and `host` in the record (AC-13); start host | `connecting` |
| 5 | start | no target Live | stop every verified `cli` and `host` in the record | `noLive` |
| 6 | `quitting` | Live gone | stop host; answer the `down` with `liveEnded` | `stopping` |
| 7 | `quitting` | `osascript` 0, Live still running, command timeout passed | answer failed, "Live did not exit" (AC-23) | previous state |
| 8 | `quitting` | `-128` | answer failed, cancelled (AC-23) | previous state |
| 9 | `quitting` | 10 s passed, request pending, force | SIGTERM Live (AC-25) | `quitting` |
| 10 | `quitting` | `-1712`, no force | answer failed, probably a dialog (AC-23) | previous state |
| 11 | `quitting` | other `osascript` error | answer failed with the code | previous state |
| 12 | `stopping` | host stopped | delete the record and socket, release the lock, exit | end |
| 13 | `connecting`, `attached`, `blocked` | Live exits | stop host within AC-4's 5 s; clear `live` | `noLive` |
| 14 | `connecting`, `attached`, `blocked`, `noLive` | `down`; Live launched, or `quitLive` | answer waiting `up`s "session ending"; stop restarting; ask Live to quit | `quitting` |
| 15 | `connecting`, `attached`, `blocked`, `noLive` | `down`, otherwise | answer waiting `up`s "session ending"; stop host; answer ok | `stopping` |
| 16 | `noLive` | `up` | launch | `launching` |
| 17 | `noLive` | target Live appears | record it, `launched: false` (AC-5); start host | `connecting` |
| 18 | `launching` | scan changed | record Live with the inferred `launched`; start host | `connecting` |
| 19 | `launching` | `up`'s timeout passes | answer failed, "Live did not start" | `noLive` |
| 20 | `connecting` | gateway attached | reset backoff | `attached` |
| 21 | `connecting` | host exits | log warn; start host after backoff (AC-2) | `connecting` |
| 22 | `connecting` | `host` recorded, port held by another process | stop host; log holder's command line at warn (AC-3) | `blocked` |
| 23 | `attached` | host exits, or gateway stops answering | log warn; stop host; start after backoff | `connecting` |
| 24 | `attached` | Live from another app appears | snapshot shows `other app`; stop host (attachment unprovable) | `connecting` |
| 25 | `blocked` | holder gone | start host after backoff | `connecting` |
| 26 | `connecting`, `blocked` | Live from another app runs | do not start a host | same |

"Previous state" resumes restarting the host when Live still runs.

**Answering `up`.** A waiting `up` is answered "ok" when the state is
`attached` and, if it set `requireRemote`, `remotePing` on its
`remotePort` answers; the supervisor pings the Remote device on each poll
while such an `up` waits. It is answered "failed" with the AC-16 message
when its timeout passes: the message is chosen from the snapshot (Live
`other app`; gateway `blocked` or `held` with the holder; Remote silent;
otherwise the start-up-dialog message). Failing an `up` changes no state;
the supervisor keeps retrying (AC-15). Each `up` re-applies AC-35, AC-11
and AC-12 when it arrives (AC-36).

## Commands

All three commands check the platform first (platform passed in, AC-30)
and then the session's values (AC-35). Without `--live` or `--port`, the
session's values (the running supervisor's, else a record with a verified
process) win over `AWH_LIVE_APP` and `AWH_PORT`.

### `awh live up`

Flags: `--live`, `--port`, `--timeout`, `--set`, `--require-remote`,
`--remote-port`.

| Step | Condition | Outcome |
| --- | --- | --- |
| 1 | not macOS | fail (AC-30) |
| 2 | explicit flag differs from the session's | fail, both values (AC-35) |
| 3 | supervisor runs, no `status` reply in 5 s | fail, PID (AC-37) |
| 4 | target app missing | fail, paths checked (AC-28) |
| 5 | `extensions-cli` missing | fail, `pnpm setup:sdk` (AC-29) |
| 6 | other-app Live runs | fail, name it (AC-12) |
| 7 | supervisor answers, attached, no `--set`, Remote fine | report, exit 0 (AC-9) |
| 8 | `--set` and a target Live runs | fail (AC-11) |
| 9 | no supervisor; port held by a process that is not a verified recorded host | fail, holder's command line (AC-14) |
| 10 | supervisor runs | send `up`; stream; exit by its result (AC-7, AC-10, AC-15) |
| 11 | no supervisor | start `awh live supervise` detached and `unref`ed (C9), wait for the socket to answer `status`, send `up` (AC-7, AC-8) |

In step 11 the command never holds the lock. The new supervisor takes it
(AC-1); its start rows stop any verified host in the record (AC-13). When
two `up` calls start two supervisors at once, the one that loses the lock
exits (row 2), and both commands talk to the winner.

### `awh live status`

Flags: `--json`, `--gateway-only`, `--port`, `--live`, `--remote-port`.

| Component | First match wins |
| --- | --- |
| Live | other-app Live runs → `other app`; record's Live verifies → `up`; a target Live runs → `unverified`; else `down` |
| Supervisor | lock holder is a verified supervisor: `status` reply with `busy` → `busy`, reply → `up`, no reply in 5 s → `unresponsive`; no supervisor and the record has a verified process → `dead`; else `down` |
| Gateway | attached → `up`; supervisor runs and port holder is not the record's host → `blocked`; supervisor runs and the record's host answers → `stale`; answers, no supervisor → `unverified`; a holder that does not answer → `held`; else `down` |
| AWH Remote | `remotePing` answers → `up`; else `absent` |

Exit codes: 0 when the gateway is `up` (AC-19); 0 for `up (fake)` when no
supervisor runs (AC-20); with `--gateway-only`, 0 when it answers (AC-21).

### `awh live down`

Flags: `--quit-live`, `--force`, `--end-supervisor`, `--timeout`,
`--live`, `--port`. Before the table: platform (AC-30), session values
(AC-35), and `--force` with a timeout under 15 s fails (AC-25). Rows are
checked in order.

| # | Supervisor | Live in record | Flags | Outcome |
| --- | --- | --- | --- | --- |
| 1 | busy | any | `--end-supervisor` | refuse (AC-37) |
| 2 | up | any | `--end-supervisor` | refuse: it answers; run plain `down` |
| 3 | unresponsive | any | `--end-supervisor` | SIGTERM the verified supervisor, wait, then rows 10 to 14 |
| 4 | unresponsive | any | otherwise | exit non-zero, PID (AC-37) |
| 5 | up or busy | launched | any | send `down`; supervisor quits Live (force per AC-25), stops host, exits; exit 0, or AC-23 failure |
| 6 | up or busy | adopted | `--quit-live` | as row 5 |
| 7 | up or busy | adopted | `--force` without `--quit-live` | send `down`; host stopped, Live left; exit non-zero, "adopted without `--quit-live`" (AC-38) |
| 8 | up or busy | adopted | none | send `down`; host stopped, Live left; exit 0 (AC-24) |
| 9 | up or busy | none running | any | send `down`; host stopped; exit 0, or non-zero under AC-38 if a target Live runs |
| 10 | none | verified, launched or `--quit-live` | any | take the lock; quit by the record's app name (force per AC-25); then stop verified `cli` and `host` whatever the result; exit 0, or AC-27 failure |
| 11 | none | verified, adopted | `--force` without `--quit-live` | take the lock; stop verified `cli` and `host`; exit non-zero (AC-38) |
| 12 | none | verified, adopted | none | take the lock; stop verified `cli` and `host` |
| 13 | none | none verified | `--quit-live` or `--force` | take the lock; stop verified `cli` and `host`; a target Live still running → exit non-zero (AC-38) |
| 14 | none | none verified | none | take the lock; stop verified `cli` and `host` |

Rows 10 to 14 end with AC-27's port check: exit 0 only when nothing holds
the gateway port, else non-zero with the holder's command line. Every
row that exits 0 deletes the run record (AC-35).

`--force`'s help text: "Ends Live without waiting on any dialog if it has
not quit 10 s after being asked. Unsaved changes are lost, and Live shows
a crash-recovery dialog on its next start." (AC-26)

## Tests

All tests run in `packages/cli/test/live/` with vitest on CI (Linux) and
the Mac, tagged `[live-lifecycle AC-n]`. Each test gets a temp dir with
`AWH_LIVE_STATE_DIR`, a free `AWH_PORT`, short `AWH_LIVE_TIMINGS` (backoff
from 50 ms, force point 500 ms, unresponsive after 300 ms, polling every
50 ms) and a fake `bin/` first on `PATH`. The fakes are the process
boundaries; everything under `live/` runs for real.

| Fake | Behaviour |
| --- | --- |
| `<tmp>/Fake Live.app/Contents/MacOS/Live` | A copy of the `node` binary under that name, made once per test run, started with a script that stays alive, reads `<tmp>/live-behaviour.json` ("dialog on quit", "slow quit") and exits on SIGTERM. Being a real executable, `ps` reports its path as the real Live's would |
| `open` | `-a <app> [set]`: spawns that app's `Contents/MacOS/Live` detached |
| `osascript` | Parses `quit app "<name>"` and the timeout; maps the name to the fake Live; per behaviour file: exit 0 and tell Live to exit, `-128`, wait and `-1712`, or another code; exits 0 if the Live dies while it waits (U6) |
| `extensions-cli` | Spawns `<tmp>/Fake Live.app/Contents/Helpers/ExtensionHost/node` (another `node` copy) running `createGatewayServer` with a fake bridge reporting kind `sdk` on `AWH_PORT`; exits 1 "Failed to connect" when no fake Live runs (U1) |
| `ps` | Emits the macOS output format (`lstart` in the C locale, full path in `comm`) for processes under `<tmp>` only, built from the real process table, so the same parsing runs on Linux and a real Live on the Mac never appears |

`lsof` is used as is. The test setup checks that it is on `PATH` and fails
with that message if not, rather than skipping.

The platform is a parameter of the command module, so AC-30 passes
`"linux"`. `gatewayPort` (AC-31) has unit tests in `@awh/core`.

## Reuse

- `readStateFile` and `hasFields` read the run record and the lock.
- `callGateway`'s `GET /ping` becomes a typed `pingGateway(port)` in
  `packages/cli/src/gateway-client.ts`, used by `awh ping` and `live/`
  (rule 9).
- `remotePing` checks the Remote device, with `--remote-port` passed
  through.
- `createGatewayServer` and the fake bridge build the fake Extension Host.
- `DEFAULT_GATEWAY_PORT` stays the default inside `gatewayPort`.

## Project rules check

1. **Reuse before building.** See "Reuse". New code is limited to process
   control, which nothing in the repository does yet.
2. **Simplest design.** The supervisor is the one new long-lived part.
   AC-4 needs something that outlives `up` and watches Live, and U2 shows
   the extension cannot. A Unix socket with JSON lines is the smallest
   channel that lets `status` be answered during a `down` (AC-37); HTTP
   would add a server for three message types. Polling instead of native
   process notifications avoids a native addon. `AWH_LIVE_TIMINGS` exists
   only so tests of AC-2, AC-25 and AC-37 finish in milliseconds.
3. **Frameworks directly.** `node:net`, `node:child_process`, `node:fs`;
   no wrappers.
4. **One representation.** `RunRecord` is the only model of the session;
   the snapshot sent over the socket is computed from it. The lock holds
   a different fact (who holds the lock now).
5. **Tests from criteria.** Every AC has a tagged test; the fakes are
   process boundaries only.
6. **No weakened checks.** No test skips on Linux; `ps` is faked rather
   than the scan skipped.
7. **Specific errors.** Each failure names the component, the state and
   the process; unknown `osascript` and `lsof` failures name the tool and
   code; `GatewayError` keeps its code; a failed spawn keeps its cause.
8. **Sources.** Process facts rest on U1 to U8 and Node's documentation
   (C8 to C11); `rename` and `link` atomicity are POSIX. U9 to U11 are
   unmeasured and named where they matter.
9. **Definition of done.** Typical Flows entry, negative controls (each
   command against a gateway that answers but is not attached), the
   occupied-but-empty rows above, and the typed `/ping` wrapper.
11. **Boundaries.** Only `packages/extension` imports the SDK; the gateway
    keeps its loopback bind.

## Open

- U7 (template opens unchanged), and the cold-start time from Live's
  `open` to a possible connection, which sets the 60 s default.
- U9: whether the Extension Host's parent is `extensions-cli`.
- U10: `osascript` over SSH (`-1743`).
- U11: whether the extension sees `AWH_PORT` in `process.env`.
