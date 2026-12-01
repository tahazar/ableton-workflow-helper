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
  AC-12 is its documented behavior.
- **Dev-mode activation.** The verified way to load the extension is
  `extensions-cli run` from `packages/extension` with Developer Mode on. A
  packaged `.ablx` installs but never starts (C6).
- **`extensions-cli` flags.** `--live <app>` (or `EXTENSION_HOST_PATH`)
  names the Live app, and `--storage-directory`/`--temp-directory` supply
  directories that Live provides only for packaged installs (C7).

## Process control in Node

- A child spawned with `detached: true` leads its own process group on
  macOS and Linux (C8). Signalling the group stops the extension host and
  anything it spawned, which AC-3 and AC-7 need.
- `unref()` lets `awh live up` exit while the extension host keeps running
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
- Installing an extension now shows a confirmation dialog (C20). The
  packaged `.ablx` failure in `docs/dev-loop.md` predates that build, so
  it is worth retrying: a working packaged install would let
  `awh live up` skip `extensions-cli run`.
- A Live 13 public beta started on 2026-11-10 (13.0b25) and carries the
  SDK (C21). The Live 12 beta line continues in parallel (12.4.25b2,
  2026-11-18). Whether the SDK download or API version changed is only
  visible on Centercode; `pnpm setup:sdk` with the latest download
  answers it.

## Unverified (owner checks on the Mac)

- **U1.** Whether `extensions-cli run` starts Live when Live is not
  running, or needs Live open first (C12). This decides the order of the
  steps in `up`.
- **U2.** Whether `extensions-cli run` exits when Live quits, and whether
  it reconnects after a Live restart (C13).
- **U3.** The process name for `pgrep`, and whether `open -a <app>
  <file.als>` opens a second Set in a running Live by asking to save the
  first (C14).
- **U4.** Whether asking Live to quit through macOS scripting (`osascript
  -e 'quit app "…"'`) shows the "save changes?" dialog for an edited Set
  (C15). AC-7 assumes it does.
- **U5.** Whether any start-up option skips crash recovery or other
  dialogs. Ableton's `Options.txt` article lists only experimental options
  (graphics, plug-in parameters, APC, Apple Silicon) and none for dialogs
  (C16). An undocumented option may exist; the design should not rely on
  one.

```citations
- id: C1
  claim: awh ping calls the gateway's /ping and reads the bridge kind and name.
  source: file:packages/cli/src/index.ts
  tier: 1
  quote: const body = (await callGateway(opts, "/ping")) as {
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
  status: unverified
- id: C13
  claim: extensions-cli run exits, or reconnects, when Live quits and restarts.
  status: unverified
- id: C14
  claim: Live's process name and how open -a behaves with a Set already open.
  status: unverified
- id: C15
  claim: Quitting Live through osascript shows the save-changes dialog for an edited Set.
  status: unverified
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
```
