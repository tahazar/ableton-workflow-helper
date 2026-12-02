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
- **Extension host.** `extensions-cli run` and the Extension Host process
  it spawns. The Extension Host holds the gateway port.
- **Supervisor.** A background `awh` process that `awh live up` starts. It
  is the only thing that starts or stops the extension host, and it
  watches the Live process. At most one runs per user, and it holds the
  supervisor lock for as long as it runs.
- **Supervisor lock.** A file that the running supervisor holds an
  exclusive lock on and that names its PID, executable path and start
  time. Commands find the supervisor through it, even when the run
  record is unreadable.
- **Run record.** A file the supervisor writes, replacing it whole on each
  change so a reader never sees half a write. It holds the PID,
  executable path and start time of `extensions-cli`, the Extension Host
  and Live, whether `up` launched that Live, and the timeout `up` was
  given. The design fixes both files' locations; `awh live --help` names
  them.
- **Verified.** A recorded process is verified when its PID is alive and
  its executable path and start time match the record. A recorded process
  that is not verified is treated as not recorded, so a reused PID is
  never signalled.
- **Attached.** The gateway answers `GET /ping` with the SDK bridge, the
  process holding the gateway port is the recorded Extension Host, and
  the supervisor, the Extension Host and Live are all verified.
- **Session lock.** An exclusive lock that `awh live up` and `awh live
  down` hold for their whole run, so two calls never interleave.

## Acceptance criteria

### `awh live up`

- **AC-1** When no Live is running and no supervisor is verified, `awh
  live up` shall launch the target app, opening `--set <file.als>` when
  given and Live's default Set otherwise, start the supervisor, and exit 0
  once the gateway is attached. It shall print one line each for Live,
  the gateway and the AWH Remote device (`absent` when the device does
  not answer).
- **AC-2** When a supervisor is verified, `awh live up` shall use it and
  start no second one: it launches the target app if no Live is running,
  and then waits until the gateway is attached, within the timeout.
- **AC-3** When the gateway is attached and `--set` is not given, `awh
  live up` shall start nothing, report each component as already up, and
  exit 0.
- **AC-4** When Live from the target app is running, no supervisor is
  verified, nothing holds the gateway port and `--set` is not given, `awh
  live up` shall start the supervisor for that Live, record that `up` did
  not launch it, and exit as in AC-1.
- **AC-5** When Live is running and `--set` is given, `awh live up` shall
  open nothing, exit non-zero, and say to run `awh live down` first.
  Opening a Set in a running Live can stop on a "save changes?" dialog
  while `open` reports success (`research.md`, U3).
- **AC-6** When a Live process from an app other than the target app is
  running, `awh live up` shall start nothing, exit non-zero, and name
  that process (see Scope).
- **AC-7** When the gateway port is held by a process other than the
  recorded, verified Extension Host, `awh live up` shall start nothing,
  exit non-zero, and print that process's PID and command line so the
  owner can stop it.
- **AC-8** When Live does not start, or the gateway is not attached,
  within the timeout (default 60 s, `--timeout <seconds>`), `awh live up`
  shall exit non-zero, name the component that did not come up and the
  log to read (`ExtensionHost.txt` and the supervisor's log for the
  gateway), and stop the supervisor and extension host it started in
  that call.
- **AC-9** When AC-8 applies, `awh live up` shall leave Live running and
  say that `awh live down --force` ends it. The likeliest cause is a
  start-up dialog such as crash recovery, and ending Live there could
  throw away work it offers to recover (`research.md`, U6).
- **AC-10** When `--require-remote` is given, `awh live up` shall also
  wait for the AWH Remote device to answer `/awh/ping`, and fail as in
  AC-8 if it does not. Without the flag, a silent Remote device is
  reported as `absent` and is not an error.

### The supervisor

- **AC-11** The supervisor shall start `extensions-cli run` only while its
  Live is running (`research.md`, U1), and start it again after any exit
  while that Live is still running, logging each restart at warn level.
- **AC-12** When the supervisor's Live exits, the supervisor shall stop
  the extension host within 5 s, so the gateway stops answering instead
  of serving its last copy of the Set (`research.md`, U2).
- **AC-13** When Live starts again from the target app while the
  supervisor runs, the supervisor shall record it as not launched by
  `up`, start a new extension host, and have the gateway attached within
  the timeout recorded by `up`, without the owner running `awh live up`.
- **AC-14** The supervisor shall keep running until `awh live down` stops
  it, whether or not a Live is running.

### `awh live status`

- **AC-15** `awh live status` shall report Live, the supervisor, the
  gateway and the AWH Remote device, each as `up`, `down`, `stale`,
  `unverified`, `absent` or `not checked`, with the gateway's bridge kind
  and the Remote device's version when they answer, in text or in
  `--json`.
- **AC-16** A gateway that answers is reported as `up` when attached,
  `stale` when a supervisor is verified but the gateway is not attached,
  and `unverified` when no supervisor is verified (for example
  `extensions-cli run` started by hand).
- **AC-17** `awh live status` shall exit 0 only when the gateway is `up`.
  When the gateway reports the fake bridge (`awh serve-fake`), it shall
  report it as `up (fake)`, report Live and the supervisor as `not
  checked`, and exit 0.
- **AC-18** With `--remote`, `awh live status` shall check only the
  gateway, against any port (`--port`) and on any platform, report Live,
  the supervisor and the AWH Remote device as `not checked`, and exit 0
  when the gateway answers. AC-12 keeps that answer truthful while a
  supervisor runs; without one, an answering gateway may be stale
  (`research.md`, U2), and the output says so.

### `awh live down`

- **AC-19** `awh live down` shall act only on verified processes from the
  supervisor lock and the run record, and never on a process found by the
  name "Live" alone.
- **AC-20** When `up` launched the recorded Live, `awh live down` shall
  ask that Live to quit normally, addressing the target app by name
  (`research.md`, U6) with an AppleScript timeout shorter than its own
  timeout (default 60 s, `--timeout <seconds>`), and stop the supervisor
  and extension host only after Live has exited.
- **AC-21** When Live is still running after the timeout, `awh live down`
  shall leave every process running, exit non-zero, and say that Live is
  probably waiting on a dialog. When the quit is cancelled in Live, it
  shall do the same and say that the quit was cancelled (`research.md`,
  U4).
- **AC-22** When `up` did not launch the recorded Live, `awh live down`
  shall stop the supervisor and extension host and leave Live running.
  With `--quit-live` it shall instead behave as in AC-20.
- **AC-23** When the recorded Live is not running, `awh live down` shall
  stop the supervisor and extension host and exit 0.
- **AC-24** `--force` changes only how `awh live down` ends a Live it
  would quit anyway (AC-20, or AC-22 with `--quit-live`): it ends that
  Live without waiting on any dialog, then stops the supervisor and
  extension host. In every other case `--force` ends no Live and says so.
- **AC-25** The help text for `--force` shall say that unsaved changes
  are lost and that the next start of that Live shows a crash-recovery
  dialog (`research.md`, U6).
- **AC-26** When no supervisor is verified, `awh live down` shall stop
  nothing. It shall exit 0 when nothing holds the gateway port, and
  otherwise exit non-zero and print the holder's PID and command line.

### All commands

- **AC-27** When the target app cannot be found, `awh live up` shall fail
  before starting anything, and name every path it checked and the flag
  and variable that set it.
- **AC-28** When `extensions-cli` cannot be found, `awh live up` shall fail
  before starting anything and say how to install it (`pnpm setup:sdk`).
- **AC-29** On a platform other than macOS, `awh live up` and `awh live
  down` shall fail with a message that names the supported platform, and
  start or stop nothing.
- **AC-30** When the run record is corrupt, every command shall warn, name
  the file, and carry on with what the supervisor lock shows. `awh live
  down` can still stop a verified supervisor found through the lock.
- **AC-31** When another `awh live up` or `awh live down` holds the
  session lock, the command shall wait for it, up to its own timeout, and
  then exit non-zero naming the PID that holds it.
- **AC-32** (deferred) When Live shows a dialog at start-up, `awh live up`
  shall say so instead of timing out silently. Detecting a dialog needs
  the research in "Where this fits", item 4.

## Known limits

- No API saves a Set ("Where this fits", item 1), and a Set counts as
  changed as soon as it opens (`research.md`, U3). So after `awh live up`
  and any work, `awh live down` stops on the save dialog and fails as in
  AC-21. Until saving exists, a script ends a session with `awh live down
  --force`, which loses the Set's changes and leaves Live to show crash
  recovery on its next start. That dialog then blocks the next `awh live
  up` (AC-8, AC-32), so an unattended loop needs the save feature first.
- A template Set saved once by the target Live, inside a Project folder,
  opens unchanged. With such a template and no edits, `down` quits
  without a dialog. The `awh` skill's Typical Flows entry describes this.

## Definition of done

The repository's rules for a new `awh` command (`.groundwork/project-rules.md`,
rule 9): a Typical Flows entry in the `awh` skill, a negative-control test
for each command, and an answer for the occupied-but-empty case (Live
running with no gateway: AC-4 without `--set`, AC-5 with it).

Tests fake only process boundaries: a fake Live that is a real executable
at `<tmp>/X.app/Contents/MacOS/Live`, so the path and start-time checks
run unchanged; `osascript` and `extensions-cli` on `PATH`, covering quit,
cancel and timeout; and a gateway fake that reports the SDK bridge, since
the fake bridge is exempt from the attached checks (AC-17).

## Changes since the first draft

Measurements on the Mac (`research.md`, "Measured on the Mac") and two
reviews replaced the criteria, so numbers changed.

- A supervisor owns the extension host and stops it when Live exits
  (AC-11 to AC-14). The host otherwise serves a stale Set (U2), and a
  check inside the extension cannot see Live's PID, because the SDK
  exposes none and the host's parent is `extensions-cli`.
- Processes are identified by PID, path and start time (Terms,
  "Verified"), never by name. A supervisor lock and a session lock rule
  out a second supervisor and interleaved calls (AC-2, AC-31).
- `down` quits only a Live that `up` launched, or with `--quit-live`
  (AC-20, AC-22), and `--force` never widens that (AC-24). A quit by app
  name reaches only that app (U6), so two running Lives no longer block
  `down`.
- `up --set` with Live running fails (AC-5), and a failed `up` leaves Live
  running instead of ending it at a possible recovery dialog (AC-9).
- `status` tells an attached, stale and unverified gateway apart
  (AC-16), and remote checks are explicit (`--remote`, AC-18).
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
- The design picks how the supervisor notices that Live has exited or
  started (AC-12, AC-13), and where the supervisor lock, session lock and
  run record live.
