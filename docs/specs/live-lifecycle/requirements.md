# Requirements: Live lifecycle (`awh live up | status | down`)

- Status: draft, 2026-12-01 (needs owner approval before design)
- Research: `research.md` in this folder

## Goal

Bring Live and the AWH gateway up, check them, and take them down from a
terminal, so nobody has to touch Live's GUI to start a working session. A
script or an LLM agent can then run `awh live up`, do its work, and run
`awh live down`, and a person can do the same over SSH. While a session
runs, the gateway answers only when a Live is behind it, and it comes back
by itself when Live restarts. "Known limits" below says where that flow
still needs a person until saving a Set is possible.

## Where this fits

The owner's target (2026-12-01) is "headless" Live in four senses: fast CLI
control, driving a Mac from another machine or an agent, offline `.als`
work, and unattended batches where an LLM builds several song-starter Sets
for the owner to review. Live is a GUI application on macOS and Windows and
always opens a window, so "headless" here means "never needs a person at the
GUI". This feature is the first step. It removes the manual start-up that
every other mode depends on. Later features, each with its own spec:

1. **Save and new Set.** No API saves or opens a Set (capability matrix,
   section 7). Candidates: keystrokes sent through macOS scripting, or
   building `.als` files offline. Needs research.
2. **Starter template.** A template Set that already holds the AWH Remote
   device and the owner's default tracks, so a fresh Set is ready for
   transport and capture.
3. **Song-starter batch.** A runner that, for each of N briefs, opens the
   template, has the agent build a starter, saves it under a reviewable
   name, and writes a summary.
4. **Startup dialogs.** Crash recovery, "save changes?" and similar
   dialogs block an unattended run. Detecting them and failing clearly
   comes before trying to dismiss them.

## Scope

macOS, one Live application running at a time (Live 12 beta with
Developer Mode on; whether an extension reaches the right one of two
running Lives is unmeasured, `research.md`, U6), the gateway extension
run through `extensions-cli run` (the packaged `.ablx` still never
starts; `docs/dev-loop.md`, M0 checklist), and the AWH Remote device
optional.

## Terms

- **Target app.** The Live application a session uses: `--live <app>`,
  else `AWH_LIVE_APP`, else the default install path.
- **Gateway port.** `--port`, else `AWH_PORT`, else 8720. The gateway
  binds it on loopback only.
- **Extension host.** `extensions-cli run` and the Extension Host process
  it spawns. The Extension Host holds the gateway port.
- **Supervisor.** A background `awh` process, one per user, that `awh live
  up` starts. While it runs it is the only process that launches or quits
  Live, starts or stops the extension host, or writes the run record.
  `awh live up` and `down` send it requests, and it handles them one at a
  time; it answers `status` at any time, including while it handles
  another request. It records the target app and gateway port it was
  started with.
- **Session.** The supervisor's lifetime, and the Live and extension host
  it watches.
- **Run record.** A file the supervisor writes, so that a later command
  can find and clean up a session whose supervisor has died. It holds
  the PID, executable path and start time of the supervisor,
  `extensions-cli`, the Extension Host and Live, whether the session
  launched that Live, and the session's target app and gateway port.
- **Verified.** A recorded process is verified when its PID is alive and
  its executable path and start time match the record. A recorded process
  that is not verified is treated as not recorded, so a reused PID is
  never signalled.
- **Attached.** The gateway answers `GET /ping` with the SDK bridge, the
  process holding the gateway port is the session's Extension Host, and
  that Extension Host started no earlier than the session's current Live,
  that Live is verified and running, and no Live from another app is
  running. A host that connected to an
  earlier Live serves that Live's Set (`research.md`, U2), and with two
  Lives running nothing shows which one the host reached (U6).
- **Launched.** The session launched a Live when no target-app Live was
  running as the supervisor ran `open`, and exactly one appeared after
  it. Any other Live, including one a person opened in between, is
  recorded as not launched. `open` returns no PID, so this is the only
  safe inference.

## Acceptance criteria

### The supervisor

- **AC-1** At most one supervisor shall run per user, also when two
  commands start one at the same moment and when a supervisor that
  crashed left its lock behind.
- **AC-2** The supervisor shall start `extensions-cli run` only while its
  Live is running (`research.md`, U1), always with `--storage-directory`
  and `--temp-directory` (without them library capture fails silently,
  `docs/dev-loop.md`), and with its stdout and stderr in the supervisor's
  log, where the extension's errors appear in dev mode. Before starting
  one, it shall stop any extension host it started earlier that is still
  running. After any exit while that Live still runs, it shall start it
  again, waiting 2 s after the first failure
  and doubling the wait up to 30 s, and log each restart at warn level.
  `extensions-cli` gives no signal that Live is ready, and a Live held on
  a start-up dialog makes every attempt fail. The wait returns to 2 s
  once the gateway has been attached.
- **AC-3** When the extension host is running but a process that is not
  one the supervisor started holds the gateway port, the supervisor shall stop the extension host, log the
  holder's PID and command line at warn level, and retry as in AC-2. The
  extension keeps running without a gateway when it cannot bind the port.
- **AC-4** When the session's Live exits, the supervisor shall stop the
  extension host within 5 s, so the gateway stops answering instead of
  serving its last copy of the Set (`research.md`, U2).
- **AC-5** When a Live from the target app that the supervisor did not
  launch starts while it runs, the supervisor shall record that the
  session did not launch it, and start an extension host for it as in
  AC-2.
- **AC-6** The supervisor shall never exit on its own; only `awh live
  down` ends it. When it finds the run record corrupt or missing, it
  shall rewrite it within 5 s.
- **AC-34** A command that acts on recorded processes while no supervisor
  runs (AC-13, AC-27) shall first take the supervisor lock (AC-1) and
  hold it until done, so no supervisor starts in the meantime. The lock
  says whether its holder is a supervisor or a command. A command that
  finds it held by another live command waits for it, within its own
  timeout, then exits non-zero naming the holder.
- **AC-35** The session's target app and gateway port are the running
  supervisor's, or, when none runs, the run record's while it names at
  least one verified process. When `--live` or `--port` is given and
  differs from them, the command shall act on nothing, exit non-zero, and
  name both values. Without those flags, every command uses the
  session's values instead of `AWH_LIVE_APP` and `AWH_PORT`, so a session
  can be checked, extended and ended from another shell. A successful
  `awh live down` removes the run record.
- **AC-36** The supervisor shall apply AC-35, AC-11 and AC-12 again when
  it handles each `up` request, and refuse with the same message, since
  the state can change between a command's checks and the supervisor
  handling its request.
- **AC-37** When the supervisor runs but does not answer a `status`
  request within 5 s, `awh live status` shall report it as
  `unresponsive`, and `awh live up` and `awh live down` shall exit
  non-zero at once, naming its PID. `awh live down --end-supervisor` shall
  end that verified supervisor and then continue as in AC-27. A
  supervisor that answers while handling another request is `busy`, and
  `--end-supervisor` refuses to end it.

### `awh live up`

`awh live up` makes its checks in this order and stops at the first that
decides the outcome: platform (AC-30), the session's target app and port
(AC-35), an unresponsive supervisor (AC-37), target app (AC-28),
`extensions-cli` (AC-29), a Live from another app (AC-12), an attached session (AC-9),
`--set` with Live running (AC-11), the gateway port (AC-13, AC-14), then
the session state (AC-7, AC-8, AC-10).

- **AC-7** When no Live is running, `awh live up` shall have the
  supervisor (started if none runs) launch the target app, opening `--set
  <file.als>` when given and Live's default Set otherwise, and record
  whether the session launched that Live (Terms, "Launched"). It shall
  exit 0 once the gateway is
  attached, printing one line each for Live, the supervisor, the gateway
  and the AWH Remote device (`absent` when the device does not answer).
- **AC-8** When Live from the target app is running and no supervisor
  runs, `awh live up` shall start a supervisor for that Live and exit as
  in AC-7. The supervisor shall keep the record's "launched" flag when
  that Live is the verified Live of an earlier session, and record it as
  not launched otherwise.
- **AC-9** When the gateway is attached, `--set` is not given, and either
  `--require-remote` is not given or the AWH Remote device answers, `awh
  live up` shall start nothing, report each component's state as in
  AC-18, and exit 0.
- **AC-10** When a supervisor runs, Live from the target app is running,
  and the gateway is not attached (or `--require-remote` is given and the
  Remote device is silent), `awh live up` shall wait for them, within the
  timeout.
- **AC-11** When Live is running and `--set` is given, `awh live up` shall
  open nothing, exit non-zero, and say to run `awh live down` first.
  Opening a Set in a running Live can stop on a "save changes?" dialog
  while `open` reports success (`research.md`, U3).
- **AC-12** When a Live process from an app other than the target app is
  running, `awh live up` shall start nothing, exit non-zero, and name that
  process, even when a session is running: the gateway cannot then be
  shown to reach the target Live (Terms, "Attached").
- **AC-13** When no supervisor runs, `awh live up` shall stop every
  verified `extensions-cli` and Extension Host from the run record,
  whether or not it holds the gateway port, and continue.
- **AC-14** When no supervisor runs and the gateway port is held by any
  other process, `awh live up` shall start nothing, exit non-zero, and
  print that process's PID and command line.
- **AC-15** When the gateway is not attached, or a required Remote device
  does not answer, within the timeout (default 60 s, `--timeout
  <seconds>`), `awh live up` shall exit non-zero and name the component
  that did not come up and the log to read (the supervisor's log, which
  holds the `extensions-cli` output, for the gateway). The supervisor and Live keep
  running and the supervisor keeps retrying.
- **AC-16** The message in AC-15 shall follow the failed component's
  AC-18 state: for a `blocked` or `held` gateway, name the port holder;
  for `other app`, name that Live; for a silent Remote device, say to
  check the device in the Set; for Live `up` with the gateway `down` or
  `stale`, say that a start-up dialog such as crash recovery is the
  likeliest cause and to answer it in Live. Each message says to check
  with `awh live status` and that `awh live down` ends the session. None
  suggests `--force`: SIGTERM leaves crash-recovery state
  (`research.md`, U6), and whether it discards work that a recovery
  dialog already on screen offers to restore is unmeasured.
- **AC-17** Without `--require-remote`, a silent Remote device is reported
  as `absent` and is not an error.

### `awh live status`

- **AC-18** `awh live status` shall report each component with one of
  these states, plus the gateway's bridge kind and the Remote device's
  version when they answer, in text or in `--json`:

  | Component | States |
  | --- | --- |
  | Live | `other app` (a Live from another app runs; named), `up` (the Live in the run record, verified), `unverified` (a target-app Live runs that the record does not verify), `down` |
  | Supervisor | `up`, `busy` (AC-37), `unresponsive` (AC-37), `dead` (none runs, and the run record names at least one verified process), `down` |
  | Gateway | `up` (attached), `blocked` (a supervisor runs and the port holder is not its Extension Host), `stale` (a supervisor runs, its Extension Host holds the port and answers, not attached), `unverified` (answers, no supervisor runs), `held` (a process holds the port but does not answer `/ping`; named), `down` |
  | AWH Remote | `up`, `absent` |

  Each component takes the first state in its row that applies.

- **AC-19** `awh live status` shall exit 0 only when the gateway is `up`,
  apart from the cases in AC-20 and AC-21.
- **AC-20** When no supervisor runs and the gateway reports the fake
  bridge (`awh serve-fake`), `awh live status` shall report it as `up
  (fake)`, report the other components as `not checked`, and exit 0.
- **AC-21** With `--gateway-only`, `awh live status` shall check only
  whether the gateway answers at the gateway port, report it as
  `answers` or `down` and the other components as `not checked`, always
  add that an answer does not prove Live is running (`research.md`, U2),
  and exit 0 when it answers. Since the gateway binds loopback only, a
  check from another machine goes through a tunnel.

### `awh live down`

- **AC-22** When a supervisor runs, `awh live down` shall ask it to end
  the session, and the supervisor shall first stop restarting the
  extension host. When the session launched its Live, or `--quit-live` is
  given, the supervisor shall then ask that Live to quit normally,
  addressing the target app by name (`research.md`, U6) with an
  AppleScript timeout shorter than the command's timeout (default 60 s,
  `--timeout <seconds>`). Once Live has exited, it shall stop the
  extension host and exit, and `awh live down` exits 0.
- **AC-23** When that Live is still running after the timeout, or the
  quit is cancelled in Live, the supervisor shall leave Live and the
  extension host running and resume, and `awh live down` shall exit
  non-zero and say which happened: Live is probably waiting on a dialog,
  or the quit was cancelled (`research.md`, U4).
- **AC-24** When the session did not launch its Live and `--quit-live` is
  not given, or the session's Live is not running, the supervisor shall
  stop the extension host and exit, leave any Live running, and `awh live
  down` exits 0 unless AC-38 applies.
- **AC-38** In every path, when `--quit-live` or `--force` is given and a
  target-app Live is still running when `awh live down` finishes, it
  shall exit non-zero and say why that Live was not ended (adopted
  without `--quit-live`, not verified, or the quit failed).
- **AC-25** `--force` changes only how a Live that AC-22 would quit is
  ended. When Live is still running 10 s after the quit was asked for
  (an unchanged Set took 4 s, `research.md`, U4) and the quit request is
  still pending or has timed out, the supervisor shall end Live without
  waiting on any dialog; SIGTERM ends Live even at the save dialog
  (`research.md`, U6). When the request has already returned success,
  Live is closing, and the supervisor waits for it within the timeout
  instead. With `--force`, the quit request's AppleScript timeout shall
  run past the 10 s force point, so a cancel made in Live before then is
  seen and never forced (AC-23 applies). `--force` with a command timeout
  too short for that fails before acting and says why.
- **AC-26** The help text for `--force` shall say that unsaved changes are
  lost and that a Live ended this way shows a crash-recovery dialog on its
  next start (`research.md`, U6).
- **AC-27** When no supervisor runs, `awh live down` shall act only on
  verified processes from the run record: stop a verified extension host,
  and treat a verified Live as AC-22 to AC-25 describe, doing the
  supervisor's part itself, under the supervisor lock (AC-34), and
  addressing the app named in the run record, never the command's. It
  shall settle Live first and then stop the extension host whatever the
  quit's result, since with no supervisor left a running host would
  serve a stale Set once Live exits (`research.md`, U2). When the quit
  times out or is cancelled, it leaves Live running, exits non-zero, and
  says which happened. It
  never acts on a process found by the name "Live" alone. It exits 0 when
  nothing then holds the gateway port, and otherwise exits non-zero and
  prints the holder's PID and command line.

### All commands

- **AC-28** When the target app cannot be found, `awh live up` shall fail
  before starting anything, and name every path it checked and the flag
  and variable that set it.
- **AC-29** When `extensions-cli` cannot be found, `awh live up` shall fail
  before starting anything and say how to install it (`pnpm setup:sdk`).
- **AC-30** On a platform other than macOS, `awh live up` and `awh live
  down` shall fail with a message that names the supported platform, and
  start or stop nothing.
- **AC-31** The supervisor shall pass the gateway port to the extension
  through `AWH_PORT`, and the extension shall bind it. The Extension Host
  inherits the environment of `extensions-cli` (`research.md`, U8).
- **AC-32** When the run record is corrupt, every command shall warn, name
  the file, and treat it as missing; a running supervisor rewrites it
  (AC-6).
- **AC-33** (deferred) When Live shows a dialog at start-up, `awh live up`
  shall say so instead of timing out silently. Detecting a dialog needs
  the research in "Where this fits", item 4.

## For the design

`design.md` answers each of these, and its state tables are the precise
rule for every combination of supervisor, Live, extension host and
request:

- How AC-1 holds: taking a stale lock atomically, then confirming the
  taker holds it.
- The channel `up`, `down` and `status` use to reach the supervisor.
- How the supervisor notices that Live exits or starts (AC-4, AC-5).
- Start times precise enough for "Attached": an Extension Host the
  supervisor starts in the same second as Live must not read as earlier.
- The run record's and the supervisor lock's locations, named in `awh
  live --help`.

## Known limits

- No API saves a Set ("Where this fits", item 1), and a Set counts as
  changed as soon as it opens (`research.md`, U3). So when the session
  launched Live, or `--quit-live` is given, `awh live down` after `awh
  live up` and any work stops on the save dialog and fails as in AC-23. Until saving exists, a script ends a session with `awh live down
  --force`, which loses the Set's changes and leaves Live to show crash
  recovery on its next start. That dialog then holds the next `awh live
  up` (AC-15, AC-33), so an unattended loop needs the save feature first.
- A template Set that the target Live has saved inside a Project folder
  opened unchanged when switching Sets in a running Live (U3), but one
  cold start with the extension attached still asked to save
  (`research.md`, U7). Until U7 is settled, assume every session ends on
  the save dialog. The `awh` skill's Typical Flows entry describes the
  template only once U7 shows when it helps.

## Definition of done

The repository's rules for a new `awh` command (`.groundwork/project-rules.md`,
rule 9): a Typical Flows entry in the `awh` skill, a negative-control test
for each command, and an answer for the occupied-but-empty case (Live
running with no gateway: without `--set`, AC-8 when no supervisor runs
and AC-10 when one does; AC-11 with `--set`).

Tests fake only process boundaries, as executables on `PATH` or at the
target-app path, and run on a free port through `AWH_PORT` (AC-31). The
same tests run on CI (Linux) and on the owner's Mac, and never see a real
Live there:
- a fake Live at `<tmp>/X.app/Contents/MacOS/Live`, so the path and
  start-time checks run unchanged;
- `open`, which launches that fake Live, since `open -a` cannot launch an
  unregistered app;
- `osascript`, which maps the target app's name to the fake Live's PID
  and covers quit, cancel and timeout;
- `extensions-cli`, which spawns a fake Extension Host serving the SDK
  bridge kind on the given port, since the fake bridge is exempt from the
  attached checks (AC-20);
- the process-inspection tools the design uses (for example `ps` and
  `lsof`) for executable paths, start times, port holders and the scan
  for other Live apps, reporting the fakes' processes.

The platform check (AC-30) takes the platform as an input, so a test can
pass another one. The extension's port choice (AC-31) is a function in
`@awh/core` with its own tests, because `packages/extension` has no test
runner and CI has no SDK. `awh live up` and `awh live status` take
`--remote-port` as other commands do, so Remote-device tests use free
ports. A typed wrapper for `GET /ping` serves `awh ping`, `up` and
`status` (rule 9). Tests cover two `up` calls at once, a supervisor
killed while its extension host runs, and a lock left by a crashed
supervisor.

## Changes since the first draft

Measurements on the Mac (`research.md`, "Measured on the Mac") and four
reviews replaced the criteria, so numbers changed.

- A supervisor owns the session: it alone launches and quits Live,
  starts and stops the extension host, and writes the run record, and it
  stops the host when Live exits (AC-1 to AC-6). The host otherwise
  serves a stale Set (U2), and the SDK gives the extension no way to see
  Live's PID. The supervisor re-checks each request (AC-36), and a
  command that acts without one holds its lock (AC-34).
- Processes are identified by PID, path and start time (Terms,
  "Verified"), never by name.
- `down` quits only a Live the session launched, or with `--quit-live`
  (AC-22, AC-24). `--force` never widens that and never overrides a
  cancelled quit (AC-25). `down` can clean up after a dead supervisor
  (AC-27).
- A failed `up` leaves the session running and never suggests `--force`
  (AC-15, AC-16). `up --set` with Live running fails (AC-11), and `up`
  checks in a fixed order.
- `status` has a state table for each component (AC-18) and a
  `--gateway-only` check for tunnels (AC-21).
- The gateway port is configurable end to end (AC-31): the Extension
  Host inherits the supervisor's environment (U8).

## Not in scope

Saving or creating Sets, templates, batches, dismissing dialogs, Windows, and
the packaged `.ablx` activation path. Each is listed above or in
`docs/dev-loop.md`.

## Open questions

- U5 (a start-up option that skips dialogs) stays open and blocks
  nothing here.
- U7: whether a template saved by the target Live opens unchanged on a
  cold start (Known limits).
- How long Live takes from `open` until the extension can connect, cold
  and with plug-ins scanning, which sets the 60 s default in AC-15. Each
  failed `extensions-cli` attempt costs about 10 s (U1).
- Whether an extension connects to the right one of two running Lives is
  unmeasured; AC-12 keeps that state out of scope.
