# Research: Live lifecycle

- Status: draft, 2026-12-01
- Question: what does `awh live up | status | down` need, what already
  exists, and which facts about Live are still unverified?

## Sourcing note

`www.ableton.com` and `help.ableton.com` are blocked by the cloud
session's network policy (HTTP 403 from the proxy on 2026-12-01). Facts
about Live and `extensions-cli` therefore come from the repository's own
records or are marked unverified. The owner checks those on the Mac before
the design is approved.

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
- **U5.** Whether Live has a supported start-up option that skips crash
  recovery or other dialogs (C16). Ableton documents an `Options.txt` file,
  but its options could not be read from here.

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
  claim: Live has a supported start-up option that suppresses crash recovery dialogs.
  status: unverified
```
