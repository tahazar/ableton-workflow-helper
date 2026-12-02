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
| `live/state.ts` | State-dir paths, the run record type and its read (through `readStateFile`) and atomic write, the lock |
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

`.dev/live/` under the repository root, as `lib audition` keeps
`.dev/audition-state.json`; `AWH_LIVE_STATE_DIR` overrides it, as
`AWH_AUDITION_STATE` does for audition. `awh live --help` prints the
resolved path. It holds:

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
  cli?: Proc;                 // extensions-cli
  host?: Proc & { forLive: Proc };  // Extension Host, and the Live it was started for
};
```

Writes go to `session.json.tmp` and then `rename`, which is atomic on one
filesystem (POSIX `rename(2)`), so a reader never sees half a file
(AC-6, AC-32). `readStateFile` reads it: a missing file is no record, a
corrupt one warns and counts as missing (AC-32).

## Process identity (`procs.ts`)

- **Identity.** `ps -o pid=,lstart=,command= -p <pid>` gives the start time
  and command line. `exe` is the first token of the command; `startTime`
  is `lstart`. `verify(proc)` is true when the PID answers `ps` and both
  match. `lstart` has 1 s resolution; a PID reused within the same second
  by the same executable is the only case it misses.
- **Attached without comparing times.** The record stores, with the
  Extension Host, the identity of the Live it was started for (`forLive`).
  The host is attached to the current Live when `forLive` equals
  `record.live`. The supervisor starts a host only after it has seen that
  Live, so no timestamp comparison is needed. This answers the
  "start times" obligation in `requirements.md`.
- **Live scan.** `ps -axo pid=,lstart=,command=`, keeping lines whose
  executable ends in `.app/Contents/MacOS/Live`. Those under the target
  app are target Lives; the rest are other-app Lives (AC-12).
- **Port holder.** `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpc` gives the PID
  and command of the listener, or nothing.
- **Children.** The Extension Host is the process whose parent is the
  recorded `extensions-cli` and whose command contains
  `/Helpers/ExtensionHost/`. U8's run showed it as a direct child.

`ps` and `lsof` are reached through `PATH`, so tests replace them (see
Tests).

## The lock (AC-1, AC-34)

1. `open(lock, "wx")` (`O_CREAT | O_EXCL`): exactly one creator wins.
   Write the holder JSON, then re-read it and confirm it names this
   process.
2. If the file exists and its holder verifies, the lock is held: a
   supervisor holder means "a supervisor runs"; a command holder means
   wait (AC-34).
3. If its holder does not verify, `rename(lock, lock.<pid>.<random>.stale)`.
   Only one taker's rename succeeds, because the source name disappears;
   the others get `ENOENT` and start again at step 1. The winner deletes
   the stale copy and retries step 1.

A supervisor holds the lock for its whole life and removes it on exit. A
command takes it only for `down`'s no-supervisor rows (AC-27) and releases
it before exiting.

## Control channel

`supervisor.sock`, a Unix domain socket served with `node:net`; one JSON
object per line each way.

| Request | Replies |
| --- | --- |
| `{"op":"status"}` | one `{"status": Snapshot}` line, served at once even while another request runs |
| `{"op":"up", set?, requireRemote, remotePort, timeoutMs}` | progress lines `{"progress": ...}`, then `{"result": {ok, components, error?}}` |
| `{"op":"down", quitLive, force, timeoutMs}` | progress lines, then `{"result": {ok, liveEnded, error?}}` |

`up` and `down` go into one queue and run one at a time; `status` is
answered from the supervisor's current snapshot without queueing, with
`busy: <op>` set while a queued request runs (AC-37). A client that gets
no `status` reply within 5 s reports the supervisor `unresponsive`
(AC-37).

A socket file whose supervisor is gone refuses connections; the lock
decides whether a supervisor runs, never the socket's existence.

## Live control (`live-app.ts`)

- **Launch.** Snapshot the target Lives, run `open -a <targetApp> [set]`,
  then poll the Live scan every 500 ms until the snapshot changes. Exactly
  one new target Live and none before: `launched: true`. Anything else:
  `launched: false` (Terms, "Launched").
- **Normal quit.** `osascript -e 'with timeout of <n> seconds' -e 'quit
  app "<name>"' -e 'end timeout'`, where `<name>` is the `.app` file name
  without `.app`, which U6 showed reaches only that app. Outcome from the
  exit status and stderr: 0 with Live then gone is a quit; `-128` is
  cancelled; `-1712` is timed out. Exit 0 does not prove a normal exit
  (U6), so the supervisor always waits for the PID to disappear.
- **AppleScript timeout.** `n` is the command timeout less 2 s. With
  `--force` the command timeout must be at least 15 s, so `n` is at least
  13 s and the request is still pending at the 10 s force point (AC-25).
- **Force.** SIGTERM to the verified Live PID, then wait for it to go
  (U6: under a second, also at the save dialog).

## Extension host (`host.ts`)

- **Start.** Spawn `extensions-cli run --live <targetApp>
  --storage-directory <state>/storage --temp-directory <state>/temp` with
  `detached: true` (it leads its own process group, C8), stdio to
  `supervisor.log`, and `AWH_PORT=<port>` in its environment (U8). After
  spawn, find the Extension Host child and write `cli` and `host` (with
  `forLive`) to the record.
- **Stop.** SIGTERM to the process group, then SIGKILL to the group after
  5 s if any member remains, then remove `cli` and `host` from the record.
  U2 showed SIGTERM to `extensions-cli` exits 0 and takes the host with
  it; the SIGKILL covers a host that outlives it.
- **Gateway check.** `GET /ping` through the typed wrapper (see
  "Reuse"), plus the port holder from `procs.ts`.

## The extension

`packages/extension/src/main.ts` passes `gatewayPort(process.env)` instead
of `DEFAULT_GATEWAY_PORT`. `gatewayPort` lives in `@awh/core` beside
`DEFAULT_GATEWAY_PORT` and is tested there (AC-31).

## Supervisor state machine

The supervisor polls every 500 ms: the Live scan, the recorded processes'
identity, and the gateway. Nothing notifies a process when another
process it did not spawn exits, so polling is the signal; 500 ms keeps
AC-4's 5 s with room for the stop itself.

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

Transitions. "Host" means `extensions-cli` and its Extension Host;
"backoff" starts at 2 s, doubles to 30 s, and resets on entering
`attached` (AC-2).

| From | Event | Action | To |
| --- | --- | --- | --- |
| start | adopted Live found | record `live` (`launched` kept if it is the record's verified Live, else false); stop any verified host in the record (AC-13); start host | `connecting` |
| start | no Live | stop any verified host in the record | `noLive` |
| `noLive` | `up` request | launch | `launching` |
| `noLive` | target Live appears | record it, `launched: false` (AC-5); start host | `connecting` |
| `launching` | scan changed | record Live with the inferred `launched`; start host | `connecting` |
| `launching` | timeout | reply `up` failed (Live did not start) | `noLive` |
| `connecting` | gateway attached | reset backoff; answer waiting `up`s | `attached` |
| `connecting` | host exits | log warn; start host after backoff (AC-2) | `connecting` |
| `connecting` | port held by a process not ours | stop host; log holder at warn (AC-3) | `blocked` |
| `connecting` | `up` waiting past its timeout | reply failed with the AC-16 message; keep retrying (AC-15) | `connecting` |
| `attached` | host exits | log warn; start host after backoff | `connecting` |
| `attached` | Live from another app appears | snapshot shows `other app`; gateway not attached | `connecting` |
| `blocked` | holder gone | start host after backoff | `connecting` |
| any with Live | Live exits | stop host within 5 s (AC-4); clear `live` | `noLive` |
| `noLive`, `connecting`, `attached`, `blocked` | `down`, Live launched or `quitLive` | stop restarting; ask Live to quit | `quitting` |
| `noLive`, `connecting`, `attached`, `blocked` | `down`, otherwise | stop host; reply ok | `stopping` |
| `quitting` | Live gone | stop host; reply ok (`liveEnded`) | `stopping` |
| `quitting` | `-128` (cancelled) | reply failed, cancelled (AC-23) | previous state |
| `quitting` | `-1712`, no force | reply failed, probably a dialog (AC-23) | previous state |
| `quitting` | 10 s passed, request pending, force | SIGTERM Live (AC-25) | `quitting` |
| `stopping` | host stopped | delete the record, release the lock, exit | end |

"Previous state" resumes restarting the host when Live is still running.
A `down` while an `up` waits fails the `up` with "session ended" first.

Each request re-applies AC-35, AC-11 and AC-12 against the live state when
it reaches the front of the queue (AC-36).

## Commands

### `awh live up`

Values: `--live`, `--port`, `--timeout`, `--set`, `--require-remote`,
`--remote-port`. Without `--live` or `--port`, the session's values (the
running supervisor's, else a record with a verified process) win over
`AWH_LIVE_APP` and `AWH_PORT` (AC-35).

| Step | Condition | Outcome |
| --- | --- | --- |
| 1 | not macOS (platform passed in) | fail (AC-30) |
| 2 | explicit flag differs from the session's | fail, both values (AC-35) |
| 3 | supervisor runs, no `status` reply in 5 s | fail, PID (AC-37) |
| 4 | target app missing | fail, paths checked (AC-28) |
| 5 | `extensions-cli` missing | fail, `pnpm setup:sdk` (AC-29) |
| 6 | other-app Live runs | fail, name it (AC-12) |
| 7 | attached, no `--set`, Remote fine | report, exit 0 (AC-9) |
| 8 | `--set` and a target Live runs | fail (AC-11) |
| 9 | no supervisor; port held by an unrecorded process | fail, holder (AC-14) |
| 10 | supervisor runs | send `up`; stream; exit by its result (AC-7, AC-10, AC-15) |
| 11 | no supervisor | start `awh live supervise` detached and `unref`ed (C9), wait for the socket to answer `status`, send `up` (AC-7, AC-8) |

In step 11 the command never holds the lock. The new supervisor takes it
(AC-1); its start-up rows stop any verified host in the record (AC-13).
When two `up` calls start two supervisors at once, the one that loses the
lock exits, and both commands talk to the winner, which queues their
requests.

Output: one line per component from the reply's snapshot (AC-7), the AC-16
message on failure, exit 0 only on `ok`.

### `awh live status`

`--json`, `--gateway-only`, `--port`, `--live`, `--remote-port`.

| Component | First match wins |
| --- | --- |
| Live | other-app Live runs → `other app`; record's Live verifies → `up`; a target Live runs → `unverified`; else `down` |
| Supervisor | lock holder is a verified supervisor: `status` reply with `busy` → `busy`, reply → `up`, no reply in 5 s → `unresponsive`; no supervisor and the record has a verified process → `dead`; else `down` |
| Gateway | attached → `up`; supervisor runs and port holder is not the record's host → `blocked`; supervisor runs and the record's host answers → `stale`; answers, no supervisor → `unverified`; a holder that does not answer → `held`; else `down` |
| AWH Remote | `remotePing` answers → `up`; else `absent` |

Exit codes: 0 when the gateway is `up` (AC-19); 0 for `up (fake)` when no
supervisor runs (AC-20); with `--gateway-only`, 0 when it answers (AC-21).

### `awh live down`

`--quit-live`, `--force`, `--end-supervisor`, `--timeout`, `--live`,
`--port`.

| Supervisor | Live in record | Flags | Outcome |
| --- | --- | --- | --- |
| up or busy | launched | any | send `down`; supervisor quits Live (force per AC-25), stops host, exits; exit 0 or AC-23 failure |
| up or busy | adopted | none | send `down`; host stopped, Live left; exit 0 (AC-24) |
| up or busy | adopted | `--quit-live` | as launched |
| up or busy | adopted | `--force` only | host stopped, Live left; exit non-zero, "adopted without `--quit-live`" (AC-38) |
| up or busy | none running | any | host stopped; exit 0 (AC-24) |
| busy | any | `--end-supervisor` | refuse (AC-37) |
| unresponsive | any | none | exit non-zero, PID (AC-37) |
| unresponsive | any | `--end-supervisor` | SIGTERM the verified supervisor, wait, then the "none" rows |
| none (dead or absent) | verified, launched or `--quit-live` | any | take the lock; quit by the record's app name; then stop verified host whatever the result; exit 0 or AC-27 failure |
| none | verified, adopted | none | take the lock; stop verified host; exit 0 |
| none | none verified | `--quit-live` or `--force` | stop verified host; a target Live still running → exit non-zero (AC-38) |
| none | none verified | none | stop verified host; exit 0 if the port is free, else non-zero with holder (AC-27) |

Every successful row deletes the run record (AC-35).

## Tests

All tests run in `packages/cli/test/live/` with vitest on CI (Linux) and
the Mac, tagged `[live-lifecycle AC-n]`. Each test gets a temp dir with
`AWH_LIVE_STATE_DIR`, a free `AWH_PORT` and a fake `bin/` first on
`PATH`. The fakes are the process boundaries; everything under
`live/` runs for real.

| Fake | Behaviour |
| --- | --- |
| `<tmp>/Fake Live.app/Contents/MacOS/Live` | A node script that stays alive; reads `<tmp>/live-behaviour.json` for "dirty", "dialog on quit", "slow quit"; exits on SIGTERM |
| `open` | `-a <app> [set]`: spawns that app's `Contents/MacOS/Live` detached |
| `osascript` | Parses `quit app "<name>"` and the timeout; maps the name to the fake Live; per behaviour file: exit 0 and tell Live to exit, `-128`, or wait and `-1712`; exits 0 if the Live dies while it waits (U6) |
| `extensions-cli` | Spawns a child whose command contains `/Helpers/ExtensionHost/` and runs `createGatewayServer` with a fake bridge reporting kind `sdk` on `AWH_PORT`; exits 1 "Failed to connect" when no fake Live runs (U1) |
| `ps` | Runs the real `ps`, keeps only processes under `<tmp>`, so a real Live on the Mac never appears |

`lsof` is used as is. The test setup checks that it is on `PATH` and
fails with that message if not, rather than skipping. The supervisor runs as a
real child process in each test, through `awh live supervise`.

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
   channel that lets `status` be answered during a queued request
   (AC-37); HTTP would add a server for three message types. Polling
   instead of native process notifications avoids a native addon.
3. **Frameworks directly.** `node:net`, `node:child_process`, `node:fs`;
   no wrappers.
4. **One representation.** `RunRecord` is the only model of the session;
   the snapshot sent over the socket is computed from it.
5. **Tests from criteria.** Every AC has a tagged test; the fakes are
   process boundaries only.
6. **No weakened checks.** No test skips on Linux; `ps` is faked rather
   than the scan skipped.
7. **Specific errors.** Each failure names the component, the state and
   the process; `GatewayError` keeps its code; a failed spawn keeps its
   cause.
8. **Sources.** Process facts rest on U1 to U8 and Node's documentation
   (C8 to C11); `rename` atomicity is POSIX `rename(2)`.
9. **Definition of done.** Typical Flows entry, negative controls (each
   command against a gateway that answers but is not attached), the
   occupied-but-empty rows above, and the typed `/ping` wrapper.
11. **Boundaries.** Only `packages/extension` imports the SDK; the gateway
    keeps its loopback bind.

## Open

- U7 (template opens unchanged) and the cold-start time from Live's
  `open` to a possible connection, which sets the 60 s default.
- Whether `lsof` is fast enough at 500 ms polling with Live's many open
  files; `-iTCP:<port>` limits it to the listener, so it should be.
