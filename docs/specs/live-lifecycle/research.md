# Research: Live lifecycle

- Status: draft, 2026-12-01
- Question: what does `awh live up | status | down` need, what already
  exists, and which facts about Live are still unverified?

## Sourcing note

Ableton's release notes and Knowledge Base were read on 2026-12-01
(`help.ableton.com` through a browser, because it answers scripted
requests with a bot check). Neither covers how `extensions-cli` or Live's
process behaves, so those facts come from the repository's own records or
are marked unverified. The owner checks them on the Mac before the design
is approved.

## What exists and can be reused

- **Gateway liveness.** `awh ping` calls `GET /ping` and gets the bridge
  kind and name (C1). `awh live up` waits on the same request. No new
  endpoint is needed.
- **Remote device liveness.** `remotePing` in `packages/cli/src/remote.ts`
  sends `/awh/ping` and waits for `/awh/pong` with a timeout (C2).
- **Fakes.** `awh serve-fake` runs a gateway backed by `FakeLiveBridge`
  (C3), and `packages/cli/test/remote.test.ts` has a UDP `fakeRemote` that
  answers pings (C4). The tests reuse both; only the processes `awh` starts
  (`open`, `extensions-cli`, Live) need fakes, and those are process
  boundaries.
- **State between runs.** `readStateFile` already reads a JSON file between
  runs, warns on a corrupt one, and keeps the cause on a read failure (C5).
  AC-32 is its documented behavior.
- **Dev-mode activation.** The verified way to load the extension is
  `extensions-cli run` from `packages/extension` with Developer Mode on. A
  packaged `.ablx` installs but never starts (C6).
- **`extensions-cli` flags.** `--live <app>` (or `EXTENSION_HOST_PATH`)
  names the Live app, and `--storage-directory`/`--temp-directory` supply
  directories that Live provides only for packaged installs (C7).

## Process control in Node

- A child spawned with `detached: true` leads its own process group on
  macOS and Linux (C8). Signalling the group stops `extensions-cli` and
  the Extension Host it spawned together (AC-4, AC-22).
- `unref()` lets `awh live up` exit while the supervisor keeps running
  (C9). The child's stdio must not be the terminal's, or it stays tied to
  it (C10). The design sends it to a log file.
- `process.kill(pid, 0)` checks that a recorded PID still exists (C11), so
  `status` and `down` can tell a stale record from a running host.

## SDK and beta status, 2026-12-01

- The SDK is still beta-only. It shipped with the Live 12.4.5 beta on
  2026-06-02 (C17), and the stable Live 12 release notes do not mention
  it.
- Since the API version this repo pins (`1.0.0`, `1.0.0-beta.1`), the
  Live 12 beta notes list fixes and runtime changes but no new API
  surface: the Extension Host connects more reliably (12.4.5b4, C18),
  `tempDirectory` access errors on macOS are fixed, `renderPreFxAudio`
  stops normalising, more web globals exist, and Node.js is 24.22.1
  (12.4.25b1, C19). None of them adds transport, routing, automation or
  Set open/save.
- Installing an extension now shows a confirmation dialog (C20). A retry
  of the packaged `.ablx` on 12.4.25b2 showed that dialog and installed
  the files, but after a restart the extension still never started (no
  Extension Host, no log line, gateway unreachable). Details are in the
  M0 checklist in `docs/dev-loop.md`. `awh live up` still needs
  `extensions-cli run`.
- A Live 13 public beta started on 2026-11-10 (13.0b25) and carries the
  SDK (C21). The Live 12 beta line continues in parallel (12.4.25b2,
  2026-11-18).
- The Centercode download on 2026-12-01 is still
  `extensions-sdk-1.0.0-beta.1.zip`, and its three tarballs are
  byte-identical (same SHA-256) to the copy already under `vendor/`.
  `EXTENSIONS_API_VERSIONS` is `["1.0.0"]`, so the shim needs no update.
  The checks below ran on Live 12.4.25b2
  (`/Applications/Ableton Live 12 Beta.app`) with `extensions-cli`
  1.0.0-beta.1.

## Measured on the Mac, 2026-12-01

All on Live 12.4.25b2, macOS 15.5, with throwaway Sets in a temporary
directory.

- **U1.** `extensions-cli run` does not start Live. With Live quit, and
  with `--live` naming the app, it starts the Extension Host, prints
  `Failed to connect to Live within 10s`, and exits 1. With no `--live`
  and no `EXTENSION_HOST_PATH` it exits 1 at once with `No Extension Host
  path provided`. With Live open it prints `Connected to Live` and
  `awh ping` answers with the SDK bridge. So `up` opens Live first, waits
  for its window, then starts `extensions-cli` (C12).
- **U2.** `extensions-cli run` keeps running when Live quits, and the
  gateway keeps answering. After a normal quit, `awh ping` still reported
  `gateway OK` and `awh status` returned the last Set it had seen (23
  tracks) within a second, with no Live process running. After Live was
  started again, the same host still served that old Set: a track added in
  the new Live did not appear (23 tracks against 24) until the CLI was
  restarted. The host does not reconnect, and a ping that answers does not
  prove Live is there. Stopping the CLI with SIGTERM exits 0 and takes the
  Extension Host with it (C13).
- **U3.** The process is `/Applications/<app>.app/Contents/MacOS/Live`, so
  `pgrep -x Live` finds it. The stable Suite and the beta share that name
  and the bundle ID `com.ableton.live`, so with both installed only the
  path (`pgrep -f '<app>.app/Contents/MacOS/Live$'`) or a recorded PID
  tells them apart. `open -a <app> B.als` always returns 0 at once. With
  the current Set saved and unchanged, Live switches to B without a
  dialog. With unsaved changes, Live asks "Save changes to "A" before
  closing?" and waits. Live also counts a Set as changed right after
  opening it when the file was not saved by this Live (a copy of the
  default template, or a new Untitled Set), so the first switch away from
  such a Set always asks. Live refuses to save a Set that is not inside a
  Project folder (a folder holding `Ableton Project Info/`) and offers
  only Save As (C14).
- **U4.** `osascript -e 'quit app "Ableton Live 12 Beta"'` on an edited
  Set shows the same save-changes dialog and blocks. If nobody answers,
  `osascript` gives up after 120 s with `AppleEvent timed out (-1712)` and
  exits 1, and Live keeps waiting on the dialog. Choosing Cancel makes it
  exit 1 with `User canceled (-128)`, and Live keeps running. With the Set
  saved and unchanged, `osascript` exits 0 within a second and the process
  is gone about 4 s later. Quitting by the name "Live" would not say which
  of the two installed apps is meant (C15).
- **U6.** SIGTERM ends Live at once. Sent to the beta's PID, it exited
  within a second with no dialog. The log shows a preferences save and
  none of the normal shutdown steps, so unsaved changes are lost: SIGTERM
  is a force quit, not a normal one. It also leaves crash-recovery state:
  the next start of that Live stopped on "Live unexpectedly quit while you
  were working on the Live Set … Would you like to recover your work?"
  until someone answered it. With the stable Suite (12.3.5) and the beta
  both running, each with its own window, `quit app "Ableton Live 12
  Beta"` reached only the beta: its save dialog appeared, and after Don't
  Save only the beta exited. A Live started while another runs logs
  `Start as first instance: no`. SIGTERM also ends a Live held on the
  save dialog during a pending `quit` request, within a second, and that
  request then returns exit 0, so a successful `osascript` quit does not
  prove a normal exit. Whether an extension connects to the right one of
  two running Lives was not measured (C22).

- **U12.** A start-up dialog blocks the extension and is logged. With
  the beta held on the crash-recovery dialog that SIGTERM had left (U6),
  `extensions-cli run` printed `Failed to connect to Live within 10s` and
  exited, and Live's `Log.txt` held `Message Box: Live unexpectedly quit
  while you were working on the Live Set "A.als." Would you like to
  recover your work?` (C28).
- **U8.** The Extension Host inherits the environment `extensions-cli
  run` is started with: run with `AWH_PORT=8799` and a marker variable,
  both appeared in `ps eww` for the Extension Host (C24). The extension
  still bound 8720, because `packages/extension/src/main.ts` passes the
  fixed default. Reading `AWH_PORT` there makes the port configurable.

- **U9.** The Extension Host is a direct child of `extensions-cli` and
  shares its process group: during `extensions-cli run`, `ps -o
  pid=,ppid=,pgid=,comm=` showed the host's parent as the `extensions-cli`
  process and both in one group, and `lsof` named the host as the port's
  listener (C25). The host's `comm` was `/Applications/Ableton Live 12
  Beta.app/Contents/Helpers/ExtensionHost/node`. `extensions-cli` itself
  showed `comm` as a bare `node`,
  because its `#!/usr/bin/env node` line finds `node` on `PATH`.

## Measured on the Mac, 2026-12-02

- **U11.** The extension sees inherited variables in `process.env`. With
  `extensions-cli run` started under `AWH_PORT=8799`, a temporary line
  in `activate()` logged `[awh] U11 AWH_PORT=8799`. The gateway still
  bound 8720, because `main.ts` passed `DEFAULT_GATEWAY_PORT`; it now
  calls `gatewayPort(process.env)`. Under `extensions-cli`, the
  extension's console output goes to the command's stdout, not to
  `ExtensionHost.txt`.
- **U7.** A template saved by the target Live inside its Project folder
  still asks to save at a cold start, with no edits, and the extension
  is not the cause. Set A (created by 12.4.25b2) was copied to a scratch
  Project folder and opened twice on 12.4.25b2. With the extension
  (`awh live up --set`), `awh live down` waited on "Save changes to "A"
  before closing?" until Don't Save was clicked, then exited 0 after
  27 s. Without it (`open -a`, then an `osascript` quit with a 30 s
  timeout), the same dialog held the quit until Don't Save. Live's
  `Log.txt` names nothing that marked the Set changed, and the `.als`
  stayed byte-identical. So the Known limits assumption stands: every
  session ends on the save dialog until saving exists.
- **End to end.** On the same machine, `awh live up` with Live quit
  exited 0 after 16 s; the gateway attached about 14 s after the launch.
  `awh live status` took 1.1 s and `awh ping` 0.1 s. `awh live down`
  on the default Untitled Set waited on its save dialog and exited 0
  once Don't Save was clicked. One idle poll logged `lsof -nP
  -iTCP:8720 -sTCP:LISTEN -Fp` overrunning its 1000 ms probe timeout;
  the next poll succeeded.


## Conflicts with the acceptance criteria

These were found against the first draft of the criteria, and the
numbers below are that draft's. The current draft in `requirements.md`
resolves each one; its "Changes since the first draft" says how.

- **AC-2 and AC-5** treat "the gateway answers `GET /ping`" as the
  gateway being up. U2 shows the gateway answers, and serves stale data,
  after Live has quit or restarted. `up` and `status` need a second check
  that Live is running, and the PID it connected to is the one now
  running, before they report the gateway as up.
- **AC-7** holds: a normal quit waits on the dialog when there are unsaved
  changes. But a Set opened from the template, or a new Untitled Set,
  counts as changed with no edits, so `down` after `up --set <template>`
  will hit the dialog almost every time. The `osascript` call also needs
  its own timeout below 120 s, or `down` waits on AppleScript's.
  Wrapping the call in `with timeout of 15 seconds … end timeout` made it
  exit 1 with `-1712` after 15 s, with Live still on the dialog.
- **AC-1** with Live already running and an unsaved Set open: `open -a`
  returns 0 while Live waits on the save dialog, so success from `open`
  does not mean the Set opened.

## Unverified

- **U5.** Whether any start-up option skips crash recovery or other
  dialogs. Ableton's `Options.txt` article lists only experimental options
  (graphics, plug-in parameters, APC, Apple Silicon) and none for dialogs
  (C16). An undocumented option may exist; the design should not rely on
  one.

- **U10.** What `osascript -e 'quit app "…"'` returns when run over SSH,
  where macOS may refuse Apple Events (`-1743`) (C26). Check: run the
  quit from an SSH session to the Mac with a throwaway Set open.
  Tried 2026-12-02: `ssh -o BatchMode=yes localhost true` on the Mac
  exits 255 with "Host key verification failed." Remote Login is on, but
  `localhost` is not in `~/.ssh/known_hosts`, so the session never
  reached key authentication, let alone the quit. Still open.

```citations
- id: C1
  claim: awh ping calls the gateway's /ping and reads the bridge kind and name.
  source: file:packages/cli/src/gateway-client.ts
  tier: 1
  quote: const url = `http://127.0.0.1:${port}/ping`;
- id: C2
  claim: remotePing sends /awh/ping to the AWH Remote device.
  source: file:packages/cli/src/remote.ts
  tier: 1
  quote: export async function remotePing(opts: RemoteOscOpts = {}): Promise<string> {
- id: C3
  claim: serve-fake runs a gateway backed by FakeLiveBridge.
  source: file:packages/cli/src/index.ts
  tier: 1
  quote: const server = createGatewayServer(new FakeLiveBridge(), {
- id: C4
  claim: The remote tests already have a fake UDP Remote device.
  source: file:packages/cli/test/remote.test.ts
  tier: 1
  quote: function fakeRemote(
- id: C5
  claim: readStateFile warns on a corrupt state file and returns undefined.
  source: file:packages/cli/src/state-file.ts
  tier: 1
  quote: File that reads but is not valid state (bad JSON, or `isValid` rejects
- id: C6
  claim: A packaged .ablx installs but never starts; dev mode is the verified path.
  source: file:docs/dev-loop.md
  tier: 1
  quote: Dev mode remains the verified path for all real work.
- id: C7
  claim: extensions-cli run takes --live and the storage and temp directory flags.
  source: file:.claude/skills/ableton-extension/SKILL.md
  tier: 1
  quote: pass `--storage-directory <dir>` and `--temp-directory <dir>` to `extensions-cli run`
- id: C8
  claim: A detached child leads a new process group on non-Windows platforms.
  source: https://nodejs.org/api/child_process.html
  tier: 1
  quote: process will be made the leader of a new process group and session.
  retrieved: 2026-12-01
- id: C9
  claim: unref lets the parent exit independently of the child.
  source: https://nodejs.org/api/child_process.html
  tier: 1
  quote: allowing the parent process to exit independently of the child process
  retrieved: 2026-12-01
- id: C10
  claim: A detached child with inherited stdio stays attached to the terminal.
  source: https://nodejs.org/api/child_process.html
  tier: 1
  quote: If the parent process' stdio is inherited, the child process will remain attached to the controlling terminal.
  retrieved: 2026-12-01
- id: C11
  claim: Signal 0 tests whether a process exists.
  source: https://nodejs.org/api/process.html
  tier: 1
  quote: a signal of 0 can be used to test for the existence of a process.
  retrieved: 2026-12-01
- id: C12
  claim: extensions-cli run either starts Live or needs it already running.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: extensions-cli run does not start Live.
  measured: Live 12.4.25b2, macOS 15.5, 2026-12-01
- id: C13
  claim: extensions-cli run exits, or reconnects, when Live quits and restarts.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: The host does not reconnect, and a ping that answers does not prove Live is there.
  measured: Live 12.4.25b2, macOS 15.5, 2026-12-01
- id: C14
  claim: Live's process name and how open -a behaves with a Set already open.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: With the current Set saved and unchanged, Live switches to B without a dialog.
  measured: Live 12.4.25b2, macOS 15.5, 2026-12-01
- id: C15
  claim: Quitting Live through osascript shows the save-changes dialog for an edited Set.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: on an edited Set shows the same save-changes dialog and blocks.
  measured: Live 12.4.25b2, macOS 15.5, 2026-12-01
- id: C16
  claim: Options.txt enables experimental, unsupported options; its examples include none for dialogs.
  source: https://help.ableton.com/hc/en-us/articles/6003224107292-Options-txt-file
  tier: 1
  quote: The Options.txt file can enable a few experimental and unsupported features in Ableton Live.
  retrieved: 2026-12-01
  override: help.ableton.com answers scripted requests with a Cloudflare challenge; read in headless Chromium
- id: C17
  claim: The Extensions SDK shipped with the Live 12.4.5 beta.
  source: https://www.ableton.com/en/release-notes/live-12-beta/
  tier: 1
  quote: The Extensions SDK is now available as part of the12.4.5 beta.
  retrieved: 2026-12-01
- id: C18
  claim: The Extension Host connects to Live more reliably from 12.4.5b4.
  source: https://www.ableton.com/en/release-notes/live-12-beta/
  tier: 1
  quote: The Extension Host now connects to Live more reliably.
  retrieved: 2026-12-01
- id: C19
  claim: 12.4.25b1 updated the SDK's Node.js runtime.
  source: https://www.ableton.com/en/release-notes/live-12-beta/
  tier: 1
  quote: "Extensions SDK: Updated Node.js to version 24.22.1."
  retrieved: 2026-12-01
- id: C20
  claim: Live shows a confirmation dialog when installing an extension.
  source: https://www.ableton.com/en/release-notes/live-12-beta/
  tier: 1
  quote: A confirmation dialog is now shown when installing an Extension.
  retrieved: 2026-12-01
- id: C21
  claim: The Live 13 beta includes the Extensions SDK.
  source: https://www.ableton.com/en/release-notes/live-13-beta/
  tier: 1
  quote: "Extensions SDK: Step sequencer clips are no longer considered MIDI clips."
  retrieved: 2026-12-01
- id: C22
  claim: SIGTERM ends Live at once and leaves crash recovery; a quit by app name reaches only that app.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: SIGTERM is a force quit, not a normal one.
  measured: Live 12.4.25b2 and 12.3.5, macOS 15.5, 2026-12-01
- id: C23
  claim: A template saved by the target Live in a Project folder still asks to save at a cold start, with or without the extension.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: stayed byte-identical. So the Known limits assumption stands
  measured: Live 12.4.25b2, 2026-12-02
- id: C24
  claim: The Extension Host inherits the environment extensions-cli run is started with.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: both appeared in `ps eww` for the Extension Host
  measured: Live 12.4.25b2, macOS 15.5, 2026-12-01
- id: C25
  claim: The Extension Host is a direct child of extensions-cli and shares its process group.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: showed the host's parent as the `extensions-cli`
  measured: Live 12.4.25b2, macOS 15.5, 2026-12-01
- id: C26
  claim: osascript quit over SSH fails with -1743 or works as locally.
  status: unverified
- id: C27
  claim: The extension can read AWH_PORT from process.env.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: in `activate()` logged `[awh] U11 AWH_PORT=8799`
  measured: Live 12.4.25b2, 2026-12-02
- id: C28
  claim: A start-up dialog stops the extension from connecting and appears in Log.txt as a Message Box line.
  source: file:docs/specs/live-lifecycle/research.md
  tier: 1
  quote: printed `Failed to connect to Live within 10s` and
  measured: Live 12.4.25b2, macOS 15.5, 2026-12-01
```
