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
running Lives is unmeasured, `research.md`, U6), the gateway extension run through `extensions-cli run`
(the packaged `.ablx` still never starts; `docs/dev-loop.md`, M0
checklist), and the AWH Remote device optional.

## Terms

- **Target app.** The Live application a session uses: `--live <app>`,
  else `AWH_LIVE_APP`, else the default install path.
- **Gateway port.** The port the extension binds: always 8720
  (`DEFAULT_GATEWAY_PORT`), on loopback only.
- **Extension host.** `extensions-cli run` and the Extension Host process
  it spawns. The Extension Host holds the gateway port.
- **Supervisor.** A background `awh` process that `awh live up` starts. It
  is the only thing that starts the extension host, and it watches the
  Live process. At most one runs per user, and it holds the supervisor
  lock for as long as it runs.
- **Run record.** A file the supervisor writes and `awh live up` and `awh
  live down` update, each replacing it whole so a reader never sees half
  a write. It holds the PID, executable path and start time of the
  supervisor, `extensions-cli`, the Extension Host and Live, whether an
  `awh live up` call launched that Live, and the timeout `up` was given.
  The design fixes its location; `awh live --help` names it.
- **Verified.** A recorded process is verified when its PID is alive and
  its executable path and start time match the record. A recorded process
  that is not verified is treated as not recorded, so a reused PID is
  never signalled.
- **Attached.** The gateway answers `GET /ping` with the SDK bridge, the
  process holding the gateway port is the recorded Extension Host, the
  supervisor, the Extension Host and Live are all verified, and the
  Extension Host started after that Live did. A host that connected to an
  earlier Live serves that Live's Set (`research.md`, U2).
- **Locks.** The supervisor lock and the session lock (held by `awh live
  up` and `awh live down` for their whole run) each name their holder's
  PID, executable path and start time. A lock whose holder is not
  verified is free, and the next taker replaces it.

## Acceptance criteria

### `awh live up`

`awh live up` makes its checks in this order and stops at the first that
fails: platform (AC-31), target app (AC-28), `extensions-cli` (AC-29),
`--port` (AC-30), session lock (AC-32), a Live from another app (AC-6),
`--set` with Live running (AC-5), the gateway port (AC-7, AC-8), then the
session state (AC-1 to AC-4).

- **AC-1** When no Live is running and no supervisor is verified, `awh
  live up` shall launch the target app, opening `--set <file.als>` when
  given and Live's default Set otherwise, record that it launched that
  Live, start the supervisor, and exit 0 once the gateway is attached. It
  shall print one line each for Live, the gateway and the AWH Remote
  device (`absent` when the device does not answer).
- **AC-2** When a supervisor is verified and no Live is running, `awh live
  up` shall launch the target app as in AC-1, record that it launched
  that Live, start no second supervisor, and wait until the gateway is
  attached.
- **AC-3** When the gateway is attached, `--set` is not given, and either
  `--require-remote` is not given or the AWH Remote device answers, `awh
  live up` shall start nothing, report each component as already up, and
  exit 0.
- **AC-4** When Live from the target app is running and no supervisor is
  verified, `awh live up` shall start the supervisor for that Live,
  record that no `up` launched it, and exit as in AC-1.
- **AC-5** When Live is running and `--set` is given, `awh live up` shall
  open nothing, exit non-zero, and say to run `awh live down` first.
  Opening a Set in a running Live can stop on a "save changes?" dialog
  while `open` reports success (`research.md`, U3).
- **AC-6** When a Live process from an app other than the target app is
  running, `awh live up` shall start nothing, exit non-zero, and name
  that process (see Scope).
- **AC-7** When the gateway port is held by a process that is not a
  verified Extension Host from the run record, `awh live up` shall start
  nothing, exit non-zero, and print that process's PID and command line
  so the owner can stop it.
- **AC-8** When the gateway port is held by a verified Extension Host from
  the run record and no supervisor is verified, `awh live up` shall stop
  that extension host and continue with AC-1 or AC-4.
- **AC-9** When Live does not start, or the gateway is not attached,
  within the timeout (default 60 s, `--timeout <seconds>`), `awh live up`
  shall exit non-zero, name the component that did not come up and the
  log to read (`ExtensionHost.txt` and the supervisor's log for the
  gateway), and stop the supervisor and extension host it started in
  that call.
- **AC-10** When AC-9 applies, `awh live up` shall leave Live running and
  keep it in the run record, and say that `awh live down` (or `awh live
  down --force`) ends it. The likeliest cause is a start-up dialog such as
  crash recovery, and ending Live there could throw away work it offers
  to recover (`research.md`, U6).
- **AC-11** When `--require-remote` is given, `awh live up` shall also
  wait for the AWH Remote device to answer `/awh/ping`, and fail as in
  AC-9 if it does not. Without the flag, a silent Remote device is
  reported as `absent` and is not an error.

### The supervisor

- **AC-12** The supervisor shall start `extensions-cli run` only while its
  Live is running (`research.md`, U1). After any exit while that Live is
  still running, it shall start it again, waiting 2 s after the first
  failure and doubling the wait up to 30 s, and log each restart at warn
  level. `extensions-cli` gives no signal that Live is ready, and a Live
  held on a start-up dialog makes every attempt fail.
- **AC-13** When the supervisor's Live exits, the supervisor shall stop
  the extension host within 5 s, so the gateway stops answering instead
  of serving its last copy of the Set (`research.md`, U2).
- **AC-14** When a Live from the target app that no `awh live up` call
  launched starts while the supervisor runs, the supervisor shall record
  it as not launched by `up` and start an extension host for it as in
  AC-12.
- **AC-15** When the gateway is not attached within the recorded timeout
  after the supervisor starts an extension host, the supervisor shall log
  that at warn level and keep retrying as in AC-12.
- **AC-16** The supervisor shall keep running until `awh live down` stops
  it. When it finds the run record corrupt, it shall rewrite it from what
  it holds within 5 s.

### `awh live status`

- **AC-17** `awh live status` shall report each component with one of
  these states, plus the gateway's bridge kind and the Remote device's
  version when they answer, in text or in `--json`:

  | Component | States |
  | --- | --- |
  | Live | `up` (verified from the record), `unverified` (a target-app Live is running but not the recorded one), `down` |
  | Supervisor | `up` (verified), `down` (none verified, lock file or not) |
  | Gateway | `up` (attached), `stale` (answers, a supervisor is verified, not attached), `unverified` (answers, no supervisor verified, or the record is corrupt), `down` |
  | AWH Remote | `up`, `absent` |

  With `--gateway-only` (AC-19), every component except the gateway is
  `not checked`.
- **AC-18** `awh live status` shall exit 0 only when the gateway is `up`.
  When the gateway reports the fake bridge (`awh serve-fake`), it shall
  report it as `up (fake)`, report the other components as `not
  checked`, and exit 0.
- **AC-19** With `--gateway-only`, `awh live status` shall check only the
  gateway, at `--port` or `AWH_PORT` (default 8720), and exit 0 when it
  answers. This works from any platform through a tunnel to the Mac,
  since the gateway binds loopback only. AC-13 keeps that answer truthful
  while a supervisor runs; without one, an answering gateway may be
  stale (`research.md`, U2), and the output says so.

### `awh live down`

- **AC-20** `awh live down` shall act only on verified processes from the
  supervisor lock and the run record, whether or not a supervisor is
  verified, and never on a process found by the name "Live" alone.
- **AC-21** When an `awh live up` call launched the recorded Live, `awh
  live down` shall ask that Live to quit normally, addressing the target
  app by name (`research.md`, U6) with an AppleScript timeout shorter
  than its own timeout (default 60 s, `--timeout <seconds>`), and stop
  the supervisor and extension host only after Live has exited.
- **AC-22** When Live is still running after the timeout, `awh live down`
  shall leave every process running, exit non-zero, and say that Live is
  probably waiting on a dialog. When the quit is cancelled in Live, it
  shall do the same and say that the quit was cancelled (`research.md`,
  U4).
- **AC-23** When no `awh live up` call launched the recorded Live, or the
  run record is corrupt, `awh live down` shall stop the supervisor and
  extension host and leave Live running. With `--quit-live` it shall
  instead behave as in AC-21.
- **AC-24** When the recorded Live is not running, `awh live down` shall
  stop the supervisor and extension host and exit 0.
- **AC-25** `--force` changes only how `awh live down` ends a Live it
  would quit anyway (AC-21, or AC-23 with `--quit-live`). It first asks
  Live to quit normally and waits up to 10 s, which covers the 4 s an
  unchanged Set took to exit (`research.md`, U4). If Live is still
  running, it ends it without waiting on any dialog. Then it stops the
  supervisor and extension host. In every other case `--force` ends no
  Live and says so.
- **AC-26** The help text for `--force` shall say that unsaved changes are
  lost and that a Live ended without a normal quit shows a crash-recovery
  dialog on its next start (`research.md`, U6).
- **AC-27** When the run record and the supervisor lock name no verified
  process, `awh live down` shall stop nothing. It shall exit 0 when
  nothing holds the gateway port, and otherwise exit non-zero and print
  the holder's PID and command line.

### All commands

- **AC-28** When the target app cannot be found, `awh live up` shall fail
  before starting anything, and name every path it checked and the flag
  and variable that set it.
- **AC-29** When `extensions-cli` cannot be found, `awh live up` shall fail
  before starting anything and say how to install it (`pnpm setup:sdk`).
- **AC-30** When `--port` or `AWH_PORT` names a port other than the
  gateway port, `awh live up` and `awh live down` shall fail before
  starting or stopping anything, and say that the extension always binds
  8720.
- **AC-31** On a platform other than macOS, `awh live up` and `awh live
  down` shall fail with a message that names the supported platform, and
  start or stop nothing.
- **AC-32** When another live process holds the session lock, `awh live
  up` and `awh live down` shall wait for it, up to their own timeout, and
  then exit non-zero naming the PID that holds it.
- **AC-33** When the run record is corrupt, every command shall warn and
  name the file, then carry on as AC-17, AC-23 and AC-16 describe.
- **AC-34** (deferred) When Live shows a dialog at start-up, `awh live up`
  shall say so instead of timing out silently. Detecting a dialog needs
  the research in "Where this fits", item 4.

## Known limits

- No API saves a Set ("Where this fits", item 1), and a Set counts as
  changed as soon as it opens (`research.md`, U3). So after `awh live up`
  and any work, `awh live down` stops on the save dialog and fails as in
  AC-22. Until saving exists, a script ends a session with `awh live down
  --force`, which loses the Set's changes and leaves Live to show crash
  recovery on its next start. That dialog then blocks the next `awh live
  up` (AC-9, AC-34), so an unattended loop needs the save feature first.
- A template Set that the target Live has saved inside a Project folder
  may open unchanged when Live starts with it, so that `down` with no
  edits quits without a dialog. U3 measured this only when switching Sets
  in a running Live; `research.md`, U7, covers the cold start. The `awh`
  skill's Typical Flows entry describes it only once U7 is measured.

## Definition of done

The repository's rules for a new `awh` command (`.groundwork/project-rules.md`,
rule 9): a Typical Flows entry in the `awh` skill, a negative-control test
for each command, and an answer for the occupied-but-empty case (Live
running with no gateway: AC-4 without `--set`, AC-5 with it).

Tests fake only process boundaries, as executables on `PATH` or at the
target-app path:
- a fake Live at `<tmp>/X.app/Contents/MacOS/Live`, so the path and
  start-time checks run unchanged;
- `open`, which launches that fake Live, since `open -a` cannot launch an
  unregistered app;
- `osascript`, which maps the target app's name to the fake Live's PID
  and covers quit, cancel and timeout;
- `extensions-cli`, which spawns a fake Extension Host serving the SDK
  bridge kind, since the fake bridge is exempt from the attached checks
  (AC-18).

Tests cover a lock holder that crashed (Terms, "Locks") and a supervisor
killed while its extension host runs (AC-8, AC-20).

## Changes since the first draft

Measurements on the Mac (`research.md`, "Measured on the Mac") and three
reviews replaced the criteria, so numbers changed.

- A supervisor owns the extension host and stops it when Live exits
  (AC-12 to AC-16). The host otherwise serves a stale Set (U2), and a
  check inside the extension cannot see Live's PID, because the SDK
  exposes none and the host's parent is `extensions-cli`.
- Processes are identified by PID, path and start time (Terms,
  "Verified"), never by name. Locks held by a dead process are free, so
  a crash never wedges later calls.
- `down` quits only a Live that `up` launched, or with `--quit-live`
  (AC-21, AC-23), and `--force` never widens that (AC-25). It can clean up
  recorded processes after the supervisor has died (AC-20).
- `up --set` with Live running fails (AC-5), a failed `up` leaves Live
  running but recorded so `down` can end it (AC-10), and `up` checks in a
  fixed order.
- `status` has a state table for each component (AC-17) and an explicit
  `--gateway-only` check for tunnels (AC-19).
- "Known limits" states that a scripted `up`/`down` loop needs the save
  feature.

## Not in scope

Saving or creating Sets, templates, batches, dismissing dialogs, Windows, and
the packaged `.ablx` activation path. Each is listed above or in
`docs/dev-loop.md`.

## Open questions

- U5 (a start-up option that skips dialogs) stays open and blocks
  nothing here.
- Whether an extension connects to the right one of two running Lives is
  unmeasured; AC-6 keeps that state out of scope.
- U7: whether a template saved by the target Live opens unchanged on a
  cold start (Known limits).
- The design picks how the supervisor notices that Live has exited or
  started (AC-13, AC-14), how `up` and the supervisor share the record,
  and where the locks and the run record live.
