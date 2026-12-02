# Design: Live lifecycle (`awh live up | status | down`)

- Status: reviewed, 2026-12-01 (five fresh-context reviews; awaiting owner approval)
- Requirements: `requirements.md` (draft, AC-1 to AC-38)
- Research: `research.md`

This design says how each criterion holds. The state tables below are the
precise rule for every combination of supervisor, Live, extension host and
request. Where `requirements.md` and a table disagree, the table is wrong
and gets fixed; the criteria stay the contract.

## Context

Today the gateway is started by hand: `extensions-cli run` from
`packages/extension` with Live already open (`docs/dev-loop.md`). Nothing
starts Live, nothing notices when Live quits, and the host keeps serving
the last Set it saw after Live has gone (U2). This feature adds `awh live
up | status | down` so a script, an agent or an SSH session can run a
whole session without touching Live's GUI.

## Options

### Option A: a supervisor process owned by `awh`

`up` starts `awh live supervise`, a background process that holds a lock,
launches and quits Live, runs `extensions-cli` in its own process group,
and polls Live and the gateway. Commands talk to it over a Unix socket.
It reuses `readStateFile`, `remotePing`, `createGatewayServer` and the
gateway's `/ping` (C1 to C5), and adds the `live/` module. It meets the
criteria that need something watching Live after `up` exits (AC-4, AC-5,
AC-2's restarts), which U2 shows the extension cannot do itself.

### Option B: a launchd agent

`up` writes a per-user launchd job whose program is `extensions-cli run`
with `KeepAlive`, and `down` unloads it. launchd restarts the host when it
exits and survives logouts and SSH disconnects; `status` reads `launchctl
print`. Live is launched and quit by the commands directly. It adds no
long-lived `awh` process. But launchd restarts a host on exit only; it
cannot stop the host when Live quits (AC-4) or start it when Live returns
(AC-5) without a watcher, which brings back a process of our own. It
exists only on macOS, so none of it runs on the Linux CI (rule 6), and a
job file left by a crash keeps restarting a host nobody asked for.

### Option C: stateless commands, no background process

`up` launches Live and starts `extensions-cli` detached, records the PIDs
and exits; `status` and `down` check the record each time they run. This
is the smallest change and reuses the most. But nothing runs between
commands, so a host keeps serving a stale Set after Live quits until the
next command looks (U2), against AC-4, and nothing restarts the host or
reattaches after Live comes back (AC-2, AC-5).

## Comparison

| | A: supervisor | B: launchd | C: stateless |
|---|---|---|---|
| Work for callers | three commands; state is the supervisor's | three commands; state split between launchd and the record | three commands; each re-derives state |
| Reuses existing code | record, `/ping`, `remotePing`, fake gateway | same, plus `launchctl` | same |
| New code | `live/` with a state machine and socket | job files, a Live watcher anyway | process control only |
| Fits project rules | testable on Linux with fakes (rules 5, 6) | macOS-only paths untestable on CI | yes |
| Risk | lock and process-group details (reviewed here) | launchd behaviour on job reload; a watcher still needed | stale gateway between commands (U2) |
| Criteria it cannot meet | none | AC-4, AC-5 without an extra watcher | AC-2, AC-4, AC-5 |

## Decision

Option A. It is the only option that meets AC-2, AC-4 and AC-5 without a
second mechanism, and everything in it runs under the Linux CI with fakes
at process boundaries. Its cost is the state machine and the lock, which
the tables below pin down.

## Rejected options

- B, launchd: needs a watcher of our own for AC-4 and AC-5 anyway, and
  its macOS-only machinery cannot be tested on CI.
- C, stateless: leaves the stale-gateway gap U2 measured between
  commands, so AC-2, AC-4 and AC-5 fail.

## Shape

```
awh live up/status/down ──(Unix socket, JSON lines)──▶ supervisor ──spawn──▶ extensions-cli run ──▶ Extension Host :port
        │                                                  │  │                                          ▲
        │ (no supervisor: under the lock)                  │  └─ open -a / osascript / SIGTERM ──▶ Live ─┘
        └──────────── run record, lock, log (state dir) ◀──┘
```

One new module directory, `packages/cli/src/live/`, one function in
`@awh/core`, and one line in the extension:

| File | Holds |
| --- | --- |
| `live/state.ts` | State-dir paths, the run record type, its read (through `readStateFile`) and atomic write, the lock |
| `live/procs.ts` | Process inspection: identity, Live scan, port holder |
| `live/live-app.ts` | Launch (`open -a`), normal quit (`osascript`), force (SIGTERM) |
| `live/host.ts` | Start and stop `extensions-cli run`, find its Extension Host |
| `live/supervisor.ts` | The supervisor process: state machine, socket server |
| `live/client.ts` | Commands' side: find or start the supervisor, send requests, the no-supervisor paths |
| `live/commands.ts` | `awh live up | status | down` registration, output, exit codes |
| `core/src/bridge/port.ts` | `gatewayPort(env)`: `AWH_PORT` or 8720 (AC-31) |

The supervisor runs as `awh live supervise`, a hidden subcommand, so it is
the same executable as the CLI and needs no separate install. `up` starts
it as `<process.execPath> <bin.js> live supervise`, where `bin.js` is
`new URL("../bin.js", import.meta.url)` from `live/client.ts` once built,
that is `packages/cli/dist/bin.js`. Tests therefore need `pnpm build`
first, as the repository's checks already run it before `pnpm test`, and
the supervisor's code runs in a child process that v8 coverage does not
count; its logic is covered through the commands' behaviour.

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
| `supervisor.lock` | lock holder | `{pid, exe, startTime, nonce, role: "supervisor" or "command"}` |
| `session.json` | supervisor, or a command under the lock | the run record |
| `supervisor.sock` | supervisor | control channel |
| `supervisor.log` | supervisor | its own log and `extensions-cli` stdout and stderr |

The run record:

```ts
type Proc = { pid: number; exe: string; startTime: string };
type RunRecord = {
  version: 1;
  targetApp: string;          // absolute .app path
  port: number;
  extensionDir: string;       // the packages/extension directory extensions-cli runs from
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

## The extension directory

`extensions-cli run` loads the extension in its working directory
(`docs/dev-loop.md` runs it from `packages/extension`). The CLI finds that
directory from its own location, `packages/cli/dist/bin.js` →
`packages/extension`, unless `AWH_EXTENSION_DIR` names another (an
extension built elsewhere, or the tests' fake, since CI cannot build the
extension without the SDK). It fails before starting anything when
`manifest.json` or `dist/main.js` is missing there, naming the path and
`pnpm build:extension`. `up` stores it in the record, so a session uses
the checkout that started it. The storage and temp directories stay
where `docs/dev-loop.md` puts them, `packages/extension/.dev/storage` and
`.dev/temp`, so captures not yet imported stay where `awh lib import`
looks.

## Process identity (`procs.ts`)

All `ps` and `lsof` calls run with `LC_ALL=C` and `TZ=UTC`, are
asynchronous, and never overlap: a poll starts only after the previous
one finished. Every `ps`, `lsof` and `/ping` call has a 1 s timeout, so
one stuck probe cannot stall polling (AC-4, AC-6); a timeout is an error
that names the call and keeps its cause. A poll in which any probe fails
is not an event: it matches no row, keeps the state, and logs at warn,
so a failed Live scan is never read as "Live gone".

- **Identity.** `ps -o lstart=,comm= -p <pid>`. On macOS `comm` is the full
  executable path, spaces included (checked: `ps -axo comm=` lists
  `.../loginwindow.app/Contents/MacOS/loginwindow`). With `LC_ALL=C` and
  `TZ=UTC`, `lstart` is the fixed-width first 24 characters and the same
  in every shell; `comm` is the rest. A process's identity is always
  taken from this call, both when it is recorded and when it is checked,
  so `exe` is never compared with a path from another source (such as
  `process.execPath`, which resolves symlinks). `verify(proc)` is true
  when `ps` answers for the PID and both fields match. `lstart` has 1 s
  resolution; a PID reused within the same second by the same executable
  is the only case it misses.
- **Command line.** `ps -o command= -p <pid>`, for messages that name a
  process (AC-3, AC-14, AC-27).
- **Live scan.** `ps -axo pid=,lstart=,comm=`, keeping lines whose `comm`
  ends in `.app/Contents/MacOS/Live`. Those under the target app are
  target Lives; the rest are other-app Lives (AC-12).
- **Port holder.** `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fp` gives the
  listener's PID; exit 1 with no output means `lsof` found none. Without
  root, macOS `lsof` does not list other users' sockets, so when it finds
  none, a TCP connect to the port decides: refused means free, accepted
  means an unidentified holder, reported as such.
- **Extension Host.** Its executable is
  `<app>/Contents/Helpers/ExtensionHost/node`, it is a direct child of
  `extensions-cli`, and it stays in `extensions-cli`'s process group
  (`research.md`, U9). `ps -o ppid=,pgid=` gives both.
- **Paths.** `targetApp` is resolved with `realpath` when it is read, so a
  symlinked `--live` path compares equal to what `ps` reports.

`ps` and `lsof` are reached through `PATH`, so tests can replace them.

## Accepting the host, and attached on every poll

The supervisor accepts a process as the session's Extension Host when
`lsof` names it as the gateway port's listener, its executable is the
target app's `Contents/Helpers/ExtensionHost/node`, its parent is the
recorded `cli`, and its process group is `cli.pid` (`cli` is spawned
detached, so it leads that group; U9). Only then is `host` written
(row 28), with `forLive` set to the Live the `cli` was started for. A
host left over from an earlier session, or one a person started by hand
with their own `extensions-cli`, has another parent and group, so it is
never accepted and never signalled (U2). This rests on `lsof` and `ps`,
not on anything the extension reports, so it does not depend on U11.

The gateway is attached when `/ping` answers with kind `sdk`, the port's
listener is `record.host` and verifies, `record.host.forLive` equals
`record.live`, that Live verifies, and no other-app Live runs. `forLive`
replaces the requirements' "started no earlier than the session's
current Live": the supervisor starts a `cli` only after it has seen the
Live it records, so the order holds by construction.

## The lock (AC-1, AC-34)

Node has no `flock`, so the lock is a file whose content is checked.

1. **Acquire.** Write `{pid, exe, startTime, nonce, role}` to
   `supervisor.lock.<nonce>.tmp`, `link` it to `supervisor.lock`, remove
   the temp file. `link` fails with `EEXIST` when the lock exists, so the
   lock never exists without its content.
2. **Held.** On `EEXIST`, read the lock. If it carries the caller's own
   nonce, the caller holds it. If its holder verifies, it is held: a supervisor holder means "a supervisor runs"; a command holder
   means wait for it, within the caller's timeout (AC-34).
3. **Stale.** If its holder does not verify, `rename` the lock to
   `supervisor.lock.<own nonce>.stale` and read the moved file. When its
   content equals what step 2 judged (the nonce makes it unique), delete
   it and retry step 1. When it differs, a live lock was moved: `link` it
   back (failing harmlessly if a newer lock exists), delete the moved
   name, and retry from step 2.
4. **Confirm.** After acquiring, read the lock again; a holder that does
   not find itself named starts over at step 2. A supervisor then waits
   one poll and confirms again before acting.
5. **Keep.** On every poll a supervisor reads the lock. Missing: re-link
   its own content. Naming another verified holder: stop every process it
   spawned itself, then exit (row 1). This settles the one remaining race,
   two takers of a stale lock within the same few milliseconds, before
   either acts.

A supervisor holds the lock for its whole life. A command takes it only
for `down`'s no-supervisor rows (AC-27), confirms it still holds it
before each signal or quit, and releases it before exiting.

## Control channel

`supervisor.sock`, a Unix domain socket served with `node:net`; one JSON
object per line each way.

| Request | Reply |
| --- | --- |
| `{"op":"status"}` | `{"status": Snapshot}`, served at once even while a `down` runs |
| `{"op":"up", targetApp, port, set?, requireRemote, remotePort, timeoutMs}` | `{"result": {ok, components, error?}}` |
| `{"op":"down", targetApp, port, quitLive, force, timeoutMs}` | `{"result": {ok, liveEnded, error?}}` |

The supervisor refuses an `up` or `down` whose `targetApp` or `port`
differs from its own, naming both (AC-35, AC-36).

`status` is answered from the current snapshot, with `busy: "up"` or
`busy: "down"` while the supervisor handles such a request (AC-37). `up` requests do not block each other: each waits
on the state machine and is answered when its condition holds or its own
timeout passes. A `down` is exclusive: when it arrives, every waiting
`up` is answered "failed: session ending", then the `down` runs. Requests
that arrive after a `down` has started get "failed: session ending". A
client that gets no `status` reply within the unresponsive limit (5 s)
reports the supervisor `unresponsive` (AC-37).

A `down` reply is sent last: the supervisor first stops the host, deletes
the record, unlinks the socket file (the open connection survives the
unlink) and releases the lock. So `awh live down && awh live up` never
meets the ending supervisor.

A socket file whose supervisor is gone refuses connections; the lock
decides whether a supervisor runs, never the socket's existence. A new
supervisor listens only after it holds the lock, and removes a stale
socket file first.

## Live control (`live-app.ts`)

- **Default target app.** `/Applications/Ableton Live 12 Beta.app`, the
  only app with the SDK (C17); `--live` and `AWH_LIVE_APP` override it
  (AC-28).
- **Launch.** Snapshot the target Lives, run `open -a <targetApp> [set]`,
  then poll the Live scan until the snapshot changes. Exactly one new
  target Live and none before: `launched: true`. Anything else:
  `launched: false` (Terms, "Launched").
- **Normal quit.** `osascript -e 'on run argv' -e 'with timeout of (item 2
  of argv as integer) seconds' -e 'tell application (item 1 of argv) to
  quit' -e 'end timeout' -e 'end run' <name> <n>`, where `<name>` is the
  `.app` file name without `.app`, which U6 showed reaches only that app.
  The name travels as an argument, never inside the script text. The
  outcome comes from the exit status and the error number in stderr: 0
  means the request finished, `-128` cancelled, `-1712` timed out. Any
  other number (for example `-1743`, Apple Events not authorized, which
  an SSH session may hit; unmeasured, U10) is a failure naming the number
  and `osascript`. Exit 0 does not prove a normal exit (U6), so the
  supervisor always waits for the PID to disappear.
- **AppleScript timeout.** Every command needs a timeout of at least 5 s,
  checked before acting. `n` is the command timeout less 2 s. With
  `--force` the command timeout must exceed the force point by at least
  5 s, so `n` exceeds it by at least 3 s and the request is still pending
  when force fires (AC-25). With the default timings that is 15 s; with
  `--timings`, the rule uses `forcePointMs`.
- **Force.** SIGTERM to the verified Live PID, then wait for it to go
  (U6: under a second, also at the save dialog).

## Extension host (`host.ts`)

- **Start.** Resolve `extensions-cli` and `node` on `PATH` with
  `realpath`; `extensions-cli` needs Node 24 or later
  (`scripts/setup-sdk.mjs`), so `up` checks `node --version` before
  starting anything and fails like AC-29 when it is older. Spawn `<node>
  <script> run --live <targetApp>
  --storage-directory .dev/storage --temp-directory .dev/temp`, so the
  recorded `comm` is an absolute `node` path from the first `ps`: run
  through its `#!/usr/bin/env node` line, `comm` is first `/usr/bin/env`
  and then a bare `node` (U9). `cwd`
  set to `record.extensionDir`, `detached: true` (it leads its own process
  group, C8), stdio to `supervisor.log`, and `AWH_PORT=<port>` in its
  environment (U8). Write `cli` to the record at once, so a crash before
  the host is accepted leaves `cli` recorded and stoppable (AC-13,
  AC-27). Write `host` when it is accepted (see above).
- **Stop.** The group to stop is `cli.pid`. When a process with PID
  `cli.pid` exists but does not verify as the recorded `cli`, the PID has
  been reused by someone else's group leader: signal nothing. Otherwise
  list the group's members with `ps -axo pid=,pgid=,comm=`; when any
  member is the recorded `cli` (verified) or a target-app Extension Host,
  SIGTERM the group. POSIX does not reuse
  a PID as a process ID while a process group with that ID exists, so a
  group with a live member is still the one the supervisor created, even
  after `cli` has exited and the host was never accepted. After 2.5 s,
  SIGKILL the group if such a member remains. Then remove `cli` and
  `host` from the record. With no such member, nothing is signalled. U2
  showed SIGTERM to `extensions-cli` exits 0 and takes the host with it.
  With polling every 500 ms, Live's exit to a stopped host stays within
  AC-4's 5 s.

## The extension

`packages/extension/src/main.ts` passes `gatewayPort(process.env)` instead
of `DEFAULT_GATEWAY_PORT`. `gatewayPort` lives in `@awh/core` beside
`DEFAULT_GATEWAY_PORT` and is tested there (AC-31). U8 showed `AWH_PORT`
in the Extension Host's environment; whether the extension's runtime
exposes it as `process.env` is U11, checked by logging it once in dev
mode before AC-31's test is written. Until then, a session on a port
other than 8720 that is not attached when its `up` times out gets the
start-up-dialog message with a note added that the extension may not
bind other ports yet (U11). Tests are unaffected: their fake host binds
the port it is given.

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
| `connecting` | Live runs; a host is starting, or the supervisor waits out a backoff, or holds off for another app's Live |
| `attached` | The gateway is attached (see above) |
| `blocked` | Live runs; a process the supervisor did not start holds the port |
| `quitting` | A `down` asked Live to quit; waiting on `osascript` or the PID |
| `stopping` | Ending the session |

Rows are checked in table order and the first match wins. Rows 1 to 3
are the only ways a supervisor exits without a `down`, and none of them
is the session's supervisor exiting on its own: rows 2 and 3 run before
it holds the lock, and row 1 runs only when another holder owns it. AC-6
binds the supervisor that holds the lock; AC-1 needs the others to go. "Host" means
`extensions-cli` and its Extension Host; "backoff" starts at 2 s, doubles
to 30 s, and resets on entering `attached` (AC-2). "Start host" always
means "if no other-app Live runs and no backoff is pending, start a
host".

| # | From | Event | Action | To |
| --- | --- | --- | --- | --- |
| 1 | any | lock names another verified holder | stop every process it spawned; exit | end |
| 2 | start | lock held by a verified supervisor | exit | end |
| 3 | start | lock held by a verified command, `timeoutMs` passed | log the holder; exit (the starting `up` reports the holder, step 4) | end |
| 4 | start | lock held by a verified command | wait | start |
| 5 | start | adopted target Live found | record `live` (`launched` kept if it is the record's verified Live, else false); stop every verified `cli` and `host` in the record (AC-13); start host | `connecting` |
| 6 | start | no target Live | stop every verified `cli` and `host` in the record | `noLive` |
| 7 | `stopping` | — | stop host; delete record; unlink socket; release lock; answer the `down` | end |
| 8 | `quitting` | Live gone | record `liveEnded` | `stopping` |
| 9 | `quitting` | `osascript` 0, Live still running, command timeout passed | answer failed, "Live did not exit" (AC-23) | previous state |
| 10 | `quitting` | `-128` | answer failed, cancelled (AC-23) | previous state |
| 11 | `quitting` | 10 s passed, request pending, force | SIGTERM Live (AC-25) | `quitting` |
| 12 | `quitting` | `-1712`, force, PID still present at the command timeout | answer failed, "Live did not exit after SIGTERM" | previous state |
| 13 | `quitting` | `-1712`, force | SIGTERM was sent at the force point; wait for the PID | `quitting` |
| 14 | `quitting` | `-1712`, no force | answer failed, probably a dialog (AC-23) | previous state |
| 15 | `quitting` | other `osascript` error | answer failed with the code | previous state |
| 16 | `launching` | `down` | answer waiting `up`s "session ending"; wait for the scan to change, `open` to fail, or the `down`'s timeout; record a new Live as in row 25; then apply row 17 or 18 from the resulting state | `launching` |
| 17 | `connecting`, `attached`, `blocked` | `down`; Live launched, or `quitLive` | answer waiting `up`s "session ending"; stop restarting; ask Live to quit | `quitting` |
| 18 | `noLive`, `launching`, `connecting`, `attached`, `blocked` | `down` | answer waiting `up`s "session ending" | `stopping` |
| 19 | `connecting`, `attached`, `blocked` | Live exits | stop host within AC-4's 5 s; clear `live` | `noLive` |
| 20 | `connecting`, `attached`, `blocked` | a second target Live appears | log warn; record nothing; snapshot lists it as an extra, `unverified` Live | same |
| 21 | `connecting`, `attached`, `blocked` | other-app Live appears | stop host; snapshot shows `other app` | `connecting` |
| 22 | `noLive` | `up` | launch | `launching` |
| 23 | `noLive` | target Live appears | record it, `launched: false` (AC-5); start host | `connecting` |
| 24 | `launching` | `open` fails | answer waiting `up`s failed with `open`'s exit status and stderr | `noLive` |
| 25 | `launching` | scan changed | record Live with the inferred `launched`; start host | `connecting` |
| 26 | `launching` | no Live appeared within the record's `timeoutMs` after `open` | answer waiting `up`s failed, "Live did not start"; a Live that appears later is recorded by row 23 as not launched | `noLive` |
| 27 | `connecting` | gateway attached | reset backoff | `attached` |
| 28 | `connecting` | the port's listener passes "Accepting the host" | write `host` with `forLive` | `connecting` |
| 29 | `connecting` | a listener exists, and either no `cli` runs or the listener is outside `cli`'s process group | stop host; log the holder's command line at warn (AC-3) | `blocked` |
| 30 | `connecting`, `attached` | `cli` exits | log warn; stop its process group; set backoff | `connecting` |
| 31 | `connecting` | no `cli` running | start host | `connecting` |
| 32 | `attached` | host exits, the port's listener is no longer `record.host`, or `/ping` fails or reports a kind other than `sdk` | log warn; stop host; set backoff | `connecting` |
| 33 | `blocked` | holder gone | set backoff | `connecting` |

"Previous state" is the state before `quitting`; the host restarts there
through row 31 when Live still runs. An other-app Live during
`launching` changes nothing there; row 21 applies once Live is
recorded. `up` timeouts change no state: in `launching`, a launch slower
than one `up`'s timeout fails that `up` and stays in `launching`, so the
Live that appears is still recorded as launched.

**Answering `up`.** A waiting `up` is answered "ok" when the state is
`attached` and, if it set `requireRemote`, `remotePing` on its
`remotePort` answers; the supervisor pings the Remote device on each poll
while such an `up` waits. It is answered "failed" with the AC-16 message
when its own timeout passes, chosen from the snapshot in this order:
Live `other app`; state `launching` or `noLive` ("Live did not start");
gateway `blocked` or `held`, with the holder; Remote silent; otherwise
the start-up-dialog message, with the U11 note when the port is not
8720. Each `up`
re-applies AC-35, AC-11 and AC-12 when it arrives (AC-36), and in
`launching` it is refused when its `set` differs from the one being
opened.

## Commands

`--port` below is `awh`'s global `-p, --port` option, given before
`live`, as for every other command; `live` adds no option of that name.
`up` and `down` check the platform first (platform passed in, AC-30);
`status` runs anywhere (AC-20, AC-21). All three then resolve the
session's values (AC-35): without `--live` or `--port`, the running
supervisor's, else a record with a verified process, win over
`AWH_LIVE_APP` and `AWH_PORT`.

### `awh live up`

Flags: `--live`, `--port`, `--timeout`, `--set`, `--require-remote`,
`--remote-port`, `--remote-reply-port`.

| Step | Condition | Outcome |
| --- | --- | --- |
| 1 | not macOS | fail (AC-30) |
| 2 | explicit flag differs from the session's | fail, both values (AC-35) |
| 3 | supervisor runs, no `status` reply within the limit | fail, PID (AC-37) |
| 4 | the lock is held by a verified command | wait for it within the timeout, then fail naming it (AC-34) |
| 5 | target app missing | fail, paths checked (AC-28) |
| 6 | `extensions-cli` missing | fail, `pnpm setup:sdk` (AC-29) |
| 7 | extension not built | fail, path and `pnpm build:extension` |
| 8 | other-app Live runs | fail, name it (AC-12) |
| 9 | supervisor answers, attached, no `--set`, Remote fine | report, exit 0 (AC-9) |
| 10 | `--set` and a target Live runs | fail (AC-11) |
| 11 | no supervisor; port held by a process that is neither a verified recorded host nor in the recorded `cli`'s process group | fail, holder's command line or "unidentified" (AC-14). A listener in that group is the session's own and is stopped by the new supervisor's start rows (AC-13) |
| 12 | supervisor runs | send `up`; exit by its result (AC-7, AC-10, AC-15) |
| 13 | no supervisor | start `awh live supervise` detached and `unref`ed (C9) with stdio to `supervisor.log`, never the terminal (C10), so `ssh mac awh live up` returns; wait for the socket to answer `status`, send `up` (AC-7, AC-8) |

In step 13 the command never holds the lock. The new supervisor takes it
(AC-1); its start rows stop any verified host in the record (AC-13). When
two `up` calls start two supervisors at once, the one that loses the lock
exits (row 2), and both commands talk to the winner, which refuses
the one whose `targetApp` or `port` differs from its own.

Output: one line per component from the reply's snapshot (AC-7), each
starting with the component's name (`Live`, `Supervisor`, `Gateway`,
`AWH Remote`) and then its AC-18 state; `status` prints the same lines.
On failure, the AC-16 message goes to stderr. Exit 0 only on `ok`.

### `awh live status`

Flags: `--json`, `--gateway-only`, `--port`, `--live`, `--remote-port`,
`--remote-reply-port`.

With `--gateway-only`: the gateway is `answers` or `down`, every other
component `not checked`, plus the fixed caveat; exit 0 when it answers
(AC-21). Otherwise, when no supervisor runs and `/ping` reports kind
`fake`: gateway `up (fake)`, others `not checked`, exit 0 (AC-20).
Otherwise:

| Component | First match wins |
| --- | --- |
| Live | other-app Live runs → `other app`; record's Live verifies → `up`; a target Live runs → `unverified`; else `down` |
| Supervisor | lock holder is a verified supervisor: reply with `busy` → `busy`, reply → `up`, no reply within the limit → `unresponsive`; no supervisor and the record has a verified process → `dead`; else `down` |
| Gateway | attached → `up`; supervisor runs and the port's listener is a process other than the record's host → `blocked`; supervisor runs and the record's host is the listener and answers → `stale`; `/ping` answers, no supervisor → `unverified`; a holder that does not answer `/ping` → `held`; else `down` |
| AWH Remote | `remotePing` answers → `up` with its version; else `absent` |

Exit 0 only when the gateway is `up` (AC-19).

With the global `--json`, `status` prints one object: `{live: {state,
pid?, app?}, supervisor: {state, pid?}, gateway: {state, bridge?, port},
remote: {state, version?}}`, using the state names above; `bridge` is the
bridge kind string from `/ping` (`sdk`, `fake`).

### `awh live down`

Flags: `--quit-live`, `--force`, `--end-supervisor`, `--timeout`,
`--live`, `--port`. Before the table: platform (AC-30), session values
(AC-35), and `--force` with a timeout too short for the force point
fails (AC-25, "AppleScript timeout"). Rows are
checked in order.

| # | Supervisor | Live in record | Flags | Outcome |
| --- | --- | --- | --- | --- |
| 1 | busy | any | `--end-supervisor` | refuse (AC-37) |
| 2 | up | any | `--end-supervisor` | refuse: it answers; run plain `down` |
| 3 | unresponsive | any | `--end-supervisor` | SIGTERM the verified supervisor; SIGKILL after 5 s if it still verifies; then rows 11 to 15 |
| 4 | unresponsive | any | otherwise | exit non-zero, PID (AC-37) |
| 5 | busy with a `down` | any | any | exit non-zero: "a `down` is already running" (pid of its supervisor); AC-38 is left to that `down` |
| 6 | up or busy | launched | any | send `down`; supervisor quits Live (force per AC-25), ends the session; exit 0, or AC-23 failure |
| 7 | up or busy | adopted | `--quit-live` | as row 6 |
| 8 | up or busy | adopted | `--force` without `--quit-live` | send `down`; host stopped, Live left; exit non-zero, "adopted without `--quit-live`" (AC-38) |
| 9 | up or busy | adopted | none | send `down`; host stopped, Live left; exit 0 (AC-24) |
| 10 | up or busy | none running | any | send `down`; exit 0, or non-zero under AC-38 if a target Live runs |
| 11 | none | verified, launched or `--quit-live` | any | take the lock; quit by the record's app name (force per AC-25); then stop verified `cli` and `host` whatever the result; exit 0, or AC-27 failure |
| 12 | none | verified, adopted | `--force` without `--quit-live` | take the lock; stop verified `cli` and `host`; exit non-zero (AC-38) |
| 13 | none | verified, adopted | none | take the lock; stop verified `cli` and `host` |
| 14 | none | none verified | `--quit-live` or `--force` | take the lock; stop verified `cli` and `host`; a target Live still running → exit non-zero (AC-38) |
| 15 | none | none verified | none | take the lock; stop verified `cli` and `host` |

Rows 11 to 15 end with AC-27's port check: exit 0 only when the port is
free, else non-zero with the holder's command line or "unidentified".
Every row that exits 0 deletes the run record (AC-35).

`--force`'s help text: "Ends Live without waiting on any dialog if it has
not quit 10 s after being asked. Unsaved changes are lost, and Live shows
a crash-recovery dialog on its next start." (AC-26)

## Tests

All tests run in `packages/cli/test/live/` with vitest on CI (Linux) and
the Mac, tagged `[live-lifecycle AC-n]`. Each test gets a temp dir with
`AWH_LIVE_STATE_DIR`, a free `AWH_PORT`, and a fake `bin/` first on
`PATH`. Timings shrink through a hidden `--timings <json>` option on all three
commands; `up` passes it to the supervisor it starts, and `down` uses it
for its no-supervisor paths and the unresponsive limit. Nothing reads
timings from the environment, so a stray variable cannot move the force
point. The `--force` minimum follows `forcePointMs` (see "AppleScript
timeout"); the 5 s general minimum does not change. Test timings keep every threshold at least five poll durations:
polling every 100 ms, backoff from 200 ms, force point 1 s, unresponsive
after 1 s. The fakes are the process boundaries; everything under `live/`
runs for real.

| Fake | Behaviour |
| --- | --- |
| `<tmp>/Fake Live.app/Contents/MacOS/Live` | A copy of the `node` binary under that name, made once per test run, started with a script that stays alive, reads `<tmp>/live-behaviour.json` ("dialog on quit", "slow quit") and exits on SIGTERM. Being a real executable, `ps` reports its path as the real Live's would |
| `open` | Shell script: `-a <app> [set]` spawns that app's `Contents/MacOS/Live` detached |
| `osascript` | Shell script: takes the app name and timeout from its arguments; maps the name to the fake Live; per behaviour file: exit 0 and tell Live to exit, `-128`, wait and `-1712`, or another code; exits 0 if the Live dies while it waits (U6) |
| `extensions-cli` | A JavaScript file, since it runs as `node <script>`. Spawns `<tmp>/Fake Live.app/Contents/Helpers/ExtensionHost/node` (another `node` copy) running `createGatewayServer` with a fake bridge reporting kind `sdk` on `AWH_PORT`. With no fake Live running it waits the scaled connect time, then exits 1 "Failed to connect" (U1). The fake host keeps serving after the fake Live exits (U2), and keeps running without a gateway when the port is taken (AC-3) |
| `ps` | A `node` script around the real `ps` (`-axo` becomes `-eo` on Linux, where `-a` drops processes without a terminal): it drops lines for any `…/MacOS/Live` or `…/Helpers/ExtensionHost/node` outside `<tmp>`, so a real Live on the Mac never appears, and passes everything else, including the supervisor and the commands. On Linux it reads `/proc` once per call |

Test temp directories pass through `realpath`, because macOS's
`os.tmpdir()` sits under `/var`, which resolves to `/private/var`. On
Linux, `ps -o comm` shows only the first 15 characters of the name, so
the fake `ps` prints the full executable path for processes under `<tmp>`
(from `/proc/<pid>/exe`), matching what macOS prints, and computes
`lstart` from `/proc/<pid>/stat` with one boot time read per test run,
so a clock step on a CI machine cannot change a process's start time. `lsof` is used as
is. The test setup checks that it is on `PATH` and fails with that
message if not, rather than skipping.

The platform is a parameter: `run(argv, io, deps)` takes an optional
`{ platform }`, defaulting to `process.platform`, so AC-30 passes
`"linux"`. `--timings` takes `{pollMs, backoffMs, backoffMaxMs,
forcePointMs, unresponsiveMs, stopGraceMs}`. Tests may also send the
socket protocol's requests directly, to test the supervisor's own checks
(AC-36). `gatewayPort` (AC-31) has unit tests in `@awh/core`.

## Reuse

- `readStateFile` and `hasFields` read the run record and the lock.
- `callGateway`'s `GET /ping` becomes a typed `pingGateway(port)` in
  `packages/cli/src/gateway-client.ts`, used by `awh ping` and `live/`
  (rule 9).
- `remotePing` checks the Remote device, with `--remote-port` and
  `--remote-reply-port` passed through. The reply port is fixed at 9721
  in other commands; `awh live` takes it as a flag so parallel tests can
  each use their own.
- `createGatewayServer` and the fake bridge build the fake Extension Host.
- `DEFAULT_GATEWAY_PORT` stays the default inside `gatewayPort`.

## Criteria coverage

| Criterion | How the design meets it |
|---|---|
| AC-1 | The lock: link-based acquire, content-checked takeover, keep step; supervisor rows 1 and 2 |
| AC-2 | Extension host Start (flags, log, stop-before-start); rows 30 and 31 with backoff |
| AC-3 | Accepting the host; row 29 to `blocked`; stopped host and warn log |
| AC-4 | 500 ms polling; row 19 stops the host; Stop's 2.5 s grace |
| AC-5 | Row 23 records a Live the supervisor did not launch and starts a host |
| AC-6 | Supervisor exits only by `down` (rows 1 to 3 note); record rewritten each poll |
| AC-7 | `up` step 13 and supervisor rows 22, 25; one line per component |
| AC-8 | `up` step 13 with an adopted Live; start row 5 keeps or sets `launched` |
| AC-9 | `up` step 9 |
| AC-10 | `up` step 12; "Answering `up`" waits for attached and the Remote device |
| AC-11 | `up` step 10; re-checked per request (AC-36) |
| AC-12 | `up` step 8; row 21; Live scan's other-app test |
| AC-13 | Start rows 5 and 6 stop recorded hosts; `up` step 11 treats a listener in the recorded group as the session's |
| AC-14 | `up` step 11 names the holder or "unidentified" |
| AC-15 | "Answering `up`": failing an `up` changes no state |
| AC-16 | "Answering `up`": message chosen from the snapshot; no `--force` |
| AC-17 | `remotePing` absent is reported, not an error, without `--require-remote` |
| AC-18 | `status` table and its first-match order |
| AC-19 | `status` exit code |
| AC-20 | `status` fake-bridge branch, no supervisor |
| AC-21 | `status --gateway-only` branch |
| AC-22 | Supervisor rows 17, 8; normal quit by app name with AppleScript timeout |
| AC-23 | Rows 9, 10 and 14 answer the failure and return to the previous state |
| AC-24 | `down` rows 9 and 10 |
| AC-25 | Row 11 at the force point; minimum 15 s timeout; rows 12 and 13 |
| AC-26 | `--force` help text |
| AC-27 | `down` rows 11 to 15 under the lock, record's app name, port check |
| AC-28 | Default target app and `up` step 5 |
| AC-29 | `up` step 6, plus the Node 24 check |
| AC-30 | Platform parameter; `up` step 1 and `down` preamble |
| AC-31 | `gatewayPort` in `@awh/core`; extension's one-line change (U11) |
| AC-32 | `readStateFile`; corrupt counts as missing; rewritten by the supervisor |
| AC-34 | The lock's command role; `up` step 4; `down` takes the lock |
| AC-35 | Session values resolution; requests carry `targetApp` and `port`; record deleted on success |
| AC-36 | Each `up` re-checks AC-35, AC-11, AC-12 on arrival |
| AC-37 | `status` answered during requests with `busy`; 5 s unresponsive limit; `down` rows 1 to 5 |
| AC-38 | `down` rows 8, 10, 12, 14 |

## Project rules check

1. **Reuse before building.** See "Reuse". New code is limited to process
   control, which nothing in the repository does yet.
2. **Simplest design.** The supervisor is the one new long-lived part.
   AC-4 needs something that outlives `up` and watches Live, and U2 shows
   the extension cannot. A Unix socket with JSON lines is the smallest
   channel that lets `status` be answered during a `down` (AC-37); HTTP
   would add a server for three message types. Polling instead of native
   process notifications avoids a native addon. `--timings` exists only so
   tests of AC-2, AC-25 and AC-37 finish quickly.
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
8. **Sources.** Process facts rest on U1 to U4, U6, U8, U9 and U12, and
   Node's documentation (C8 to C11); `rename` and `link` atomicity and
   the reuse rule for process-group IDs are POSIX. U7, U10 and U11 are
   unmeasured and named where they matter.
9. **Definition of done.** Typical Flows entry, negative controls (each
   command against a gateway that answers but is not attached), the
   occupied-but-empty rows above, and the typed `/ping` wrapper.
10. **House rules.** Not applicable: they cover locked generator styles
    and display values (dB, ms, ratio), and this feature has neither.
11. **Boundaries.** Only `packages/extension` imports the SDK; the gateway
    keeps its loopback bind and its routes.

## Open

- U7 (template opens unchanged), and the cold-start time from Live's
  `open` to a possible connection, which sets the 60 s default.
- U10: `osascript` over SSH (`-1743`).
- U11: whether the extension sees `AWH_PORT` (AC-31 only).
- A start-up dialog is logged in Live's `Log.txt` as a `Message Box:`
  line (`research.md`, U12), a candidate signal for the deferred AC-33.
