# Design: save and new Set (`awh live save | new`, `down --save`)

- Status: reviewed, 2026-12-02 (six fresh reviews; blocking findings fixed)
- Requirements: `requirements.md`; research: `research.md`
- Builds on: `docs/specs/live-lifecycle/design.md` and its code in
  `packages/cli/src/live/` (implemented, not yet on `main`). Its terms,
  state table rows and module names are used here unchanged.

## Context

The lifecycle work gives one background process, the supervisor, sole
control of the session's Live: it adopts or launches Live, keeps an
extension host attached, and answers `status`, `up` and `down` over a
Unix socket (`live/supervisor.ts`, `live/client.ts`). It already runs
`osascript` once, to ask Live to quit by name (`askToQuit` in
`live/live-app.ts`), and its tests fake `osascript`, `open`, `ps`,
`extensions-cli` and Live itself (`packages/cli/test/live/fakes/`).

No API saves or opens a Set (C3, C4, C5). The only route measured is
pressing File > Save Live Set through System Events, addressed by
Live's PID (C7, C8, C22). Live saves in place only under a Project
folder (C7, C15), so a new Set is a copy of a template in a fresh
Project folder, opened in Live (C13, C22). This design adds three
commands on top of the supervisor: `awh live save`, `awh live new`, and
`--save` for `awh live down`.

Three questions the requirements leave to the design shape it: where
the save and copy logic runs (the supervisor or the command), how a new
Set gets into Live (switch Sets inside the running Live or quit and
relaunch it), and how `osascript` runs (one process per call or a
long-lived one).

## Options

### Option A: the supervisor does the work

`save`, `new` and `down --save` become supervisor requests, handled
in a FIFO queue that `up` and `down` also pass through. The supervisor
runs every accessibility read and press, holds the extension host
stopped while a Set must not change, copies the template, opens the new
Set with `open -a`, and watches the main window until it shows a Set
`awh` asked for. The commands stay thin clients, as `up` and `down` are
today: they parse flags, find or start the supervisor, send one
request, and print the answer.

Reuses: the supervisor's socket protocol, `sessionMismatch`,
`otherAppMessage`, `scanLives`, `verify`, `startHost`/`stopHost`,
`startLaunch` (cold start with a Set), `endLive` (the quit after a
save), `runTool` (for `open -g -a`, beside `openApp`), the run record and its atomic
`writeRecord`, `ungzipAlc` (C1), and every lifecycle fake.

Adds: `live/ui.ts` (the `osascript` calls and the press allowlist),
`live/set-file.ts` (Project folder rules, the template copy, the save
confirmation), `live/set-ops.ts` (the save and new procedures, given a
narrow handle on the supervisor), three optional run record fields, a
request queue and a write hold in the supervisor.

At its strongest: one process owns Live, the host and the record, so
"a `down` never quits Live in the middle of a save" (AC-S6) is the
queue's ordering, not a protocol between processes. The pending Set
path must be promoted after the command has gone (AC-S4, AC-S16), so
the supervisor needs the window read anyway; with Option A it is the
only process that reads Live's GUI.

### Option B: the command does the work under a lease

The command process does the GUI and file work itself, the way an
interactive tool would. The supervisor gains small ops instead of whole
procedures: `hold` (stop the host and keep it stopped, returning a lease
id with an expiry), `release`, `record-set` (write the Set or pending
path), and a pending-path watcher that keeps reading the window after
the command exits. `down` waits while a lease is held.

Reuses the same lifecycle modules as A, called from `client.ts`
instead of `supervisor.ts`.

At its strongest: the work runs in the process the person started, so
its output streams as it goes, a hung `osascript` never stalls the
supervisor's poll loop, and the code that presses menus stays out of
the long-lived process. TCC attributes both processes to the same
responsible app (M18 measured a shell and a detached child of it), so
neither option is favoured on permissions, as far as measured: M18
kept the parent shell open, and the closed-shell case is task 1.

### Option C: restart Live for each new Set

A structural alternative for how a Set gets into Live, usable with A or
B. `new` quits the running Live after the save (`endLive`, as `down`
does), then launches it on the new Set (`startLaunch(dest)`), as a
cold-start `up --set` does. One Live process serves one Set, so a host
never outlives a Set switch (U12) and the version of the Live that
opens the Set is always its `Info.plist` (AC-S13).

At its strongest: every Live start is a path the lifecycle already
tests, nothing depends on how Live switches Sets internally, and
the running-Live version question disappears.

### Smaller choice: how `osascript` runs

One process per call (as `askToQuit` does), or one long-lived
`osascript` reading scripts from stdin. Per call costs a process start
for each read; a long-lived one needs a framing protocol, and a call
that hangs past its Apple-event timeout blocks every later call.

## Comparison

| | Option A (supervisor) | Option B (command + lease) | Option C (restart per Set) |
|---|---|---|---|
| Work for callers | One request per command; the queue orders it against `up` and `down` | Command must take, renew and release a lease; a killed command leaves the host held until expiry | Same as A or B for the caller |
| Reuses existing code | Queue sits beside the existing request handlers; `startHost`/`stopHost`, `endLive`, `startLaunch` used in place | Same modules, but host control moves behind new remote ops | Reuses `endLive` and `startLaunch` whole |
| New code and abstractions | Queue, hold flag, three modules | Lease protocol, expiry, four ops, plus the same three modules | Nothing for the switch; a quit and cold start per Set |
| Fits project rules | Yes | Rule 2: a lease protocol no criterion needs | Yes |
| Risk and unknowns | A hung read blocks the queue for up to the press timeout (10 s), bounded | Two processes read Live's GUI; lease expiry vs a slow save (U4) | Needs a launched Live or `--quit-live` (lifecycle AC-22); a Suite start hid its windows from System Events for a minute (M20, U15), longer than `new`'s 60 s default; a quit per Set throws away undo history and costs a cold start |
| Criteria it cannot meet | None | None | None, but AC-S12 needs `--quit-live` for an adopted Live |

Switch vs restart, measured: after a save, `open -a` switched Sets in
about 4 s with no dialog, and a quit by name ended Live within 5 s with
no dialog (M15, C22). A cold start of the beta is the lifecycle's open
question; the Suite's window stayed invisible to System Events for about
a minute (M20).

## Decision

Option A, switching Sets inside the running Live, with one `osascript`
process per call.

A leaves the least to callers: each command is one request, and the
ordering that AC-S6 asks for is the queue itself. B needs a lease
protocol whose only purpose is to recreate that ordering across
processes, and still puts the pending-path watcher in the supervisor,
so two processes would read Live's GUI. The hung-read risk in A is
bounded by the press timeout, which every call carries (AC-S6).

Switching is faster (M15), works for an adopted Live without
`--quit-live`, and keeps Live's window and undo history. Its two costs
are handled where they arise: a host from before the switch may serve
the old Set (U12), so `new` always starts a fresh host after the switch
(AC-S12 step 5); and the version of a running Live is read from its
`Info.plist` only when that file has not changed since Live started
("Reading the running Live's version"). `new` therefore has no
`--quit-live` flag.

Per-call `osascript` matches `askToQuit`, keeps each call's timeout
independent, and costs a process start per read, which the 500 ms
save poll and 2 s window reads can afford.

## Rejected options

- **B, command plus lease**: recreates the supervisor's ordering with a
  lease, a protocol no criterion needs (rule 2), and splits GUI reads
  between two processes. Its advantage, output streaming from the
  command, is not asked for: every command prints one result.
- **C, restart per Set**: needs a launched Live or `--quit-live`, pays a
  cold start per Set, and on the Suite would outrun the 60 s default
  while System Events shows no window (M20). Its advantage, a fresh
  process per Set, is achieved for the gateway by a fresh host (AC-S12
  step 5). Revisit if U12 shows a fresh host does not see the switched
  Set.
- **Long-lived `osascript`**: a framing protocol and a failure mode
  shared by every later call, for a speed-up no criterion needs.
- **Reading the Set path from the window title or from Live's log**: the
  title holds only the file name (M13), and the log records no save and
  logs internal documents as loaded (M7, C14).

## Design

### Modules

| Module | New or changed | Holds |
|---|---|---|
| `live/ui.ts` | new | `osascript` calls to System Events, error classification, the press allowlist |
| `live/set-file.ts` | new | Project folder rules, file checks, template checks, template copy and rollback, save confirmation |
| `live/set-ops.ts` | new | The save, new and save-before-down procedures, written against a `SetOpsHost` interface the supervisor implements |
| `live/live-app.ts` | changed | `liveVersion(app, live)` |
| `live/state.ts` | changed | Run record fields `set`, `pendingSet`, `unreadableSet`; `isRunRecord` checks them |
| `live/supervisor.ts` | changed | Request queue, write hold, set-path pruning, pending-path watcher, `save` and `new` ops, `save` flag on `down` |
| `live/client.ts` | changed | `liveSave`, `liveNew`, `save` in `liveDown` |
| `live/commands.ts` | changed | `awh live save`, `awh live new`, `awh live down --save` |
| `test/live/fakes/osascript.cjs`, harness `open` | changed | Menu, window and press behaviour; Set switch |

Only `packages/cli` changes; nothing imports the SDK.

### Run record

Three optional fields join `RunRecord`, each tying a path to the Live
it belongs to:

```ts
interface SetPath {
  /** Absolute path as given, made absolute with `resolve`. */
  path: string;
  /** The verified Live this path is for (Proc without `launched`). */
  forLive: Proc;
}
interface RunRecord {
  // ...lifecycle fields
  set?: SetPath;            // Terms, "Set path"
  pendingSet?: SetPath & { switched: boolean }; // Terms, "Pending Set path"
  unreadableSet?: SetPath;  // AC-S4, a pending path whose read was denied
}
```

`switched` is true when `new` opened the Set in a running Live, false
when Live was started on it. The record keeps `version: 1`: the fields
are optional, and the lifecycle is not yet released.

One rule keeps them consistent, `pruneSetPaths()`, run after every
change to `record.live`: each of the three is deleted unless its
`forLive` is the same process (`sameProc`) as `record.live`. That one
rule covers "their Live is no longer the session's verified Live" and
adoption of a Live the session did not launch (AC-S4).

A supervisor started for the same verified Live keeps the paths (AC-S4,
and the `awh live up` recovery in AC-S1 and AC-S17). `run()` builds a
fresh record, and start row 5 today carries only `launched` over from
the previous record, so row 5 changes: when `sameProc(prev, live)` and
`verify(prev)` hold, it also copies `set`, `pendingSet` and
`unreadableSet` from the previous record, then runs `pruneSetPaths()`,
and starts the pending-path watcher when a `pendingSet` came over. The
other changes:

| Event | `set` | `pendingSet` | `unreadableSet` |
|---|---|---|---|
| `up --set` launch or `new` cold start: PID known (row 25, or row 23, below) | cleared | the Set, `switched: false` | cleared |
| `new` in a running Live: `open` about to be sent | cleared | the Set, `switched: true` | cleared |
| Window shows the pending Set | the pending path | cleared | unchanged |
| Read of the pending Set denied | unchanged | cleared | the pending path |
| A save's check finds another Set shown | cleared | unchanged | unchanged |

Before the PID of a launching Live is known, the Set travels in the
supervisor's existing `launch.set`; nothing is pending yet (AC-S4).
Row 26 clears `launch` when the launch outlives `record.timeoutMs`,
which comes from the `up` that started the supervisor, not from the
request that carried the Set. So every launch that carries a Set
(`up --set` and a cold-start `new`) also sets `this.coldSet = { path,
since }`, which row 26 leaves alone. Row 25 records `pendingSet` from
`coldSet` for the Live it records, since the launch snapshot already
ties that Live to this `open`. Row 23 records it only
for a Live whose start time is at or after `since`, compared at whole
seconds: `Proc.startTime` is `ps`'s `lstart`, which has one-second
resolution, so a Live started in the same second as `since` qualifies.
Recording clears `coldSet`. `coldSet` expires, with a warn-level
log, 5 minutes after `since`: nothing ties a Live process to an `open`
once `open` has returned, so a bound is the only signal, and 5 minutes
is several times the slowest start seen (the Suite's window stayed
hidden for about a minute, M20). Within that window, a Live a person
starts by hand would be taken for the one `open` started; the pending
path then never promotes unless that Live shows the Set, and `save`
says Live has not shown it. Row 26 does not clear it, since a slow
start must still get its pending path; while it is set, row 22 starts
no second launch, so an `up` in that time waits for the Live already
starting, and fails with row 26's "Live did not start" only if no Live
appears within its own timeout.
Row 24 (`open` failed) clears it too, and so does the end of the
session. This keeps AC-S4's and AC-S16's promise that the pending path
is recorded once the PID is known, however long the start takes, and
never ties it to a Live that `open` did not start.

When the switch route's `open` exits non-zero, the pending path stays
recorded (AC-S4 allows no other change). `open` may have been killed
by `runTool`'s 30 s limit after its Apple event reached Live, so a
non-zero exit does not prove Live was never asked. If Live does show
the Set, the watcher promotes it as usual.

Paths are compared by `sameFile(a, b)` in `set-file.ts`: equal device
and inode when both exist, otherwise equal `realpath` of the folder plus
the same base name (Terms, "Shows the Set"). Whether `AXDocument`
gives a Set opened through a symlinked folder (`/tmp`) as the resolved
path is unmeasured (M13 opened them by their `/private/tmp` path), so
the comparison does not depend on it.

### `live/ui.ts`

Every call runs `osascript` with `on run argv`, passes the PID and
titles as arguments (never in the script text, as `askToQuit` does),
sets `LC_ALL=C`, and wraps the body in `with timeout of 10 seconds`
(the press timeout). `execFile` also gets `timeout: 12_000`, so an
`osascript` that hangs outside an Apple event is killed and reported as
`timeout`; the 2 s margin lets the script's own -1712 arrive first, as
`appleScriptSeconds` does for the quit. The first script line is a comment naming the
operation (`-- awh:window`), which the fake `osascript` dispatches on.

```ts
export const PRESS_TIMEOUT_S = 10;

type UiFailure =
  | { kind: "denied"; permission: "Accessibility" | "Automation"; app?: string; detail: string }
  | { kind: "timeout"; detail: string }        // -1712
  | { kind: "no-element"; detail: string }     // -1719, -1728 without the assistive-access text
  | { kind: "error"; detail: string };
type Ui<T> = { ok: true; value: T } | { ok: false; failure: UiFailure };

export function readMenuBar(target: { pid: number } | "frontmost"): Promise<Ui<string[]>>;
export function readFileMenu(pid: number): Promise<Ui<{ title: string; enabled: boolean }[]>>;
export function readMainWindow(pid: number): Promise<Ui<MainWindow>>;
export function press(pid: number, menu: string, item: string): Promise<Ui<void>>;

type MainWindow =
  | { known: true; document: string; edited: boolean }  // decoded path
  | { known: false; reason: string };                    // "cannot tell"
```

- **AC-S6a query.** `readMenuBar` reads `name of every menu bar item of
  menu bar 1` of the session's Live by PID, or of `first process whose
  frontmost is true` when no Live runs. It touches no window.
- **File menu.** One script returns one line per item,
  `<enabled>\t<title>`, joined with linefeeds (titles hold no
  linefeeds); separators, whose name is `missing value`, are skipped.
  Titles are matched exactly in English (M14).
- **Main window.** One script lists, for each window of the process,
  its subrole, its `AXDocument` value and the `AXEdited` value of its
  button whose subrole is `AXCloseButton`, each read in its own `try`.
  `ui.ts` keeps windows whose subrole is not `AXDialog` (the "Save
  changes?" dialog is one, M17) and whose `AXDocument` is a `file://`
  URL that decodes (`fileURLToPath`). When at least one remains and all
  decode to the same path, the main window is known and `edited` is the
  first one's `AXEdited`. Otherwise, including no windows at all (M20)
  and a window with no readable close button, it is "cannot tell"
  (Terms, "Shows the Set").
- **Press.** `press` refuses before spawning anything unless
  `${menu} > ${item}` is in `PRESSABLE = new Set(["File > Save Live
  Set"])` (AC-S2). It never sends keystrokes, and nothing in `ui.ts`
  activates an app or brings it to the front (M10).
- **Error classification** reads the error number in parentheses at
  the end of `osascript`'s stderr, as `askToQuit` does:
  - `-1743`: Automation denied, for System Events (M18);
  - stderr containing `not allowed assistive access`, whatever the
    number: Accessibility denied. The app named before that phrase is
    reported as the app needing it. This text and its number for a
    missing Accessibility grant with Automation allowed are unmeasured
    (U2); task 1 measures them, and the classifier is fixed to what the
    measurement shows before the commands ship. -1719 alone is not
    read as a denial, since M20 gave it for a missing window;
  - `-1712`: timeout, which for the AC-S6a query may be an unanswered
    consent prompt (M18);
  - `-1719`, `-1728`: no such element;
  - anything else: error, with stderr kept.

### `live/set-file.ts`

- `projectFolderOf(path)`: walks from the Set's parent folder up to
  `/` and returns the first folder holding a directory named
  `Ableton Project Info`, or undefined (M11; the requirement takes any
  ancestor, deeper levels than one are unmeasured, U5).
- `checkSetFile(path)`: exists, file writable and folder writable
  (`access(W_OK)`), under a Project folder. Each failure is its own
  result kind, so AC-S8 names the cause.
- `fileState(path)`: `{ dev, ino, size, mtimeNs }` from `stat` with
  `bigint: true`.
- `saveLanded(path, before)`: true when `fileState` differs from
  `before` and an asynchronous `zlib.gunzip` of the file succeeds with the document's
  last element closing the `Ableton` root. A gunzip that throws (a file
  still being written) returns false, so a partial file is read again
  at the next poll and never accepted (U4). A `stat` that fails with
  `ENOENT` also counts as "not landed yet", since the file may be
  briefly absent while Live writes it; step 7's deadline bounds the
  wait. A new inode on each save
  (M12) makes the check pass on the first poll after the rename in the
  measured case. It uses asynchronous `zlib` rather than `ungzipAlc`
  (which is `gunzipSync`) because it runs every 500 ms inside the
  supervisor, and a synchronous gunzip of a Set of tens of MB would
  stall `status` (AC-S6) past the lifecycle's unresponsive limit.
- `readCreatorVersion(template)`: gunzips with `ungzipAlc` (C1), reads
  the `Creator` attribute of the root `Ableton` element, and returns
  its last whitespace-separated word, or a typed failure for a missing
  file, an unreadable file, a file that does not gunzip to a Live Set,
  and a missing `Creator` (AC-S13; formats from M9, M19, C21).
- `checkTemplateFolder(template)`: the template's parent folder holds
  `Ableton Project Info` (AC-S13), its own result kind. `createProject`
  walks exactly that folder.
- `checkDestination(dest, template)`: the AC-S13 list for the
  destination, each a typed result; "already exists" when `dest`
  exists, told apart from "parent folder not empty".
- `createProject(template, dest)`: AC-S12 step 3. It records every
  folder and file it creates, in order, in a `Created` list, then:
  1. creates missing folders above `dirname(dest)` as plain folders;
  2. creates `dirname(dest)` if missing;
  3. walks the template's Project folder with `lstat`, skipping the
     top-level `Backup/` and every `.als` file. Folders are created with
     mode `0o755`; regular files are copied by streaming their content
     into a new file opened with mode `0o644`; symlinks are recreated
     as symlinks; any other file type fails the copy. Streaming instead
     of `copyFile` or `cp` leaves out ACLs, the locked flag and the
     source mode, all of which macOS's `copyfile` carries;
  4. streams the template Set to `dest` the same way;
  5. checks `access(dest, W_OK)` and `access(dirname(dest), W_OK)`.
  On any failure it throws an error naming the step and path, with the
  original as `cause`, after `removeCreated(created)` deletes what it
  made in reverse order. A destination parent that existed (empty)
  before the run is kept (AC-S15).

### Reading the running Live's version (AC-S13)

`liveVersion(app, live?)` in `live-app.ts` reads
`CFBundleShortVersionString` from `<app>/Contents/Info.plist` with
`plutil -extract CFBundleShortVersionString raw -o - <plist>` through
`runTool`, and returns its first word (M9, M19). With a running `live`,
it first compares the plist's `ctime` with Live's start time (the
`lstart` that `Proc.startTime` records): when the plist changed at or
after the second Live started, the app was replaced on disk while Live
ran, and the function fails with "cannot tell which version the
running Live (PID n) is, because the app changed on disk after it
started; quit Live and start it again". `ctime` is used rather than
`mtime` because an installer can keep an archive's `mtime`, while any
replacement, copy or attribute change sets `ctime`. That a Live update
always changes the plist's `ctime` is unmeasured. Any metadata change
to the plist after Live started (permissions, extended attributes,
`touch`) also refuses `new` on the switch route; such a refusal changes
nothing and asks only for a restart of Live. The rule misses an update
that renames an already-extracted bundle into place, if the rename
keeps the plist's older `ctime`; then a template with the old version
passes, and the first save may raise the version dialog of U11.

### `live/set-ops.ts`

The procedures run inside the supervisor's queue, against an interface
the supervisor implements, so they can be read and tested apart from
the state table:

```ts
interface SetOpsHost {
  record(): RunRecord;
  writeRecord(): Promise<void>;
  holdWrites(op: "new" | "down"): Promise<void>;   // stopHost + hold flag
  releaseWrites(): void;                            // clear hold; row 31 starts a host
  openInLive(path: string): Promise<{ code: number; stderr: string }>; // open -g -a
  launchWith(path: string): Promise<void>;          // coldSet + startLaunch(path)
  waitForPromotion(path: string, deadline: number):
    Promise<"shown" | "timeout" | { denied: UiFailure }>;
  waitForAttachedAfter(at: number, deadline: number): Promise<boolean>;
  log(level: "info" | "warn", message: string): void;
  timings: Timings;
}
```

**`saveSet(host, deadline)`**, shared by all three commands
(AC-S7 to AC-S11):

1. Set path known? If not, the first that applies: `launch.set` or
   `coldSet` while Live starts gives "Live is still starting with
   <path>"; no `record.live` gives AC-S1's "Live is not running, so
   there is nothing to save" (row 19 deleted it when Live exited);
   `pendingSet` gives AC-S4's "Live has not shown <path> yet";
   `unreadableSet` gives AC-S7's unreadable message; otherwise AC-S7's
   message.
2. `checkSetFile` (AC-S8).
3. `readMainWindow`. Another Set: clear `set`, write the record, fail
   with AC-S7's message. Cannot tell, or a `no-element` failure: read
   again every `uiReadMs` (2 s) until the deadline, then fail saying
   the main window could not be read (M20). Each retry first checks
   that `record.live` is still set and verifies; when Live has gone,
   it fails with AC-S1's "Live is not running" instead. Denied: AC-S19. Timeout or
   `error`: fail naming the read and keeping `osascript`'s stderr.
4. `edited` false: `stat` the file again; when it exists, save
   confirmed (Terms, "Save confirmed": the file existed when the check
   was made). When it is gone, fail as AC-S8 does.
5. `readFileMenu`. Save Live Set missing: fail listing the titles.
   Disabled: fail saying a dialog is probably open (AC-S11). Any
   failure of the read: fail naming it.
6. `before = fileState(path)`; `press(pid, "File", "Save Live Set")`.
   A press that times out is not yet a failure: the click may block
   while a large Set saves (U4), so step 7 keeps polling to the
   deadline and reports AC-S10 only if the save never lands. A denied
   press fails at once (AC-S19).
7. Every `pollMs` (500 ms) until the deadline: `saveLanded` confirms.
   Every `uiReadMs`, `readFileMenu` and then `readMainWindow`, in that
   order: when Save Live Set is disabled and `edited` is still true,
   run `saveLanded` once more, and only if it is still false stop at
   once with AC-S11's message. Reading the menu first means a save that
   finishes between the two reads shows as `edited` false, not as a
   disabled item beside a stale `edited` true. At the deadline, one
   last `saveLanded`, then AC-S10's message. A step 7 read that times
   out or errors is logged at warn level and skipped; a denied read
   stops at once (AC-S19). Nothing else is pressed.

Denied reads stop the procedure at once and are never retried
(AC-S18).

**`unchangedCheck`** (AC-S11a): `readMainWindow` shows the Set and
`edited` is false. `edited` true fails with AC-S11a's message. Another
Set shown clears `set` (AC-S4) and fails with AC-S7's message; cannot
tell fails saying the main window could not be read; a denied read
fails as AC-S19 says.

**`newSet(host, req, deadline)`** (AC-S12):

0. While `state === "launching"`, `coldSet` is set, or an `up` waiter
   carrying a Set is pending, refuse at once,
   changing nothing: "Live is already being started with <Set or its
   default Set>; wait for awh live up to finish, or run awh live
   down." A second `open` during a launch could open two Sets in one
   starting Live, and every Set reads changed after opening (M16).
1. Checks, changing nothing: `checkTemplateFolder` (the template's
   parent folder is a Project folder), `checkDestination`,
   `readCreatorVersion`, and `liveVersion` for the running Live if any,
   else for the app (AC-S13). "A Live runs" comes from a fresh
   `scanLives`, not from `record.live` alone: when the scan finds a
   target Live the record does not name yet, `newSet` waits for the
   poll to adopt it (up to the deadline) and continues on the
   running-Live route, so `open` never goes into an unsaved running
   Live; when a Live runs, the Set is savable: steps 1 to 3 of
   `saveSet` without the press (AC-S14).
2. With a Live running: `holdWrites("new")`, then `saveSet`. Not
   confirmed: `releaseWrites()`, fail with its error.
3. `createProject`. Failure: rollback is done inside it;
   `releaseWrites()` if held; fail with the cause (AC-S15).
4. With a Live running: `unchangedCheck`; failure removes the created
   Project folder as step 3's rollback does, `releaseWrites()`, and
   fails. Then record `pendingSet = { dest, live, switched: true }`,
   clear `set`, write the record, and `openInLive(dest)`, which runs
   `open -g -a <app> <dest>` (`-g`: do not bring the app to the
   foreground, `open(1)`; AC-S2). When `open` exits non-zero,
   `releaseWrites()` and fail at once naming `open`'s exit code and
   stderr, that Live may still show the previous Set (saved in step
   2) and now takes gateway writes again, that `awh` can no longer save
   that Set, and that the new Set becomes savable only once Live shows
   it. A `runTool` timeout (a `ProbeError` after 30 s) is reported the
   same way, naming the timeout;
   the pending path and the created Project folder are kept, as AC-S16
   keeps them after step 4. Without a Live: `holdWrites("new")` as
   well, so no host starts before the window shows the new Set, then
   `launchWith(dest)`, which passes `-g` to `open` as the switch route
   does (AC-S2; a plain `up --set` keeps the lifecycle's `open -a`).
   `startLaunch` changes so that it takes its
   snapshot scan first and then, in one synchronous step, checks
   `state`, `launch` and `coldSet` again, sets `this.launch`, `coldSet`
   and `state = "launching"` together, and only then calls `open`;
   `pollLaunching` therefore never sees `launching` without `launch`.
   Row 22 also starts no launch while a `new` holds the queue or
   `coldSet` is set, and `handleUp` refuses an `up --set` while
   `coldSet` is set, as it refuses one during a launch today. For
   `new`, `startLaunch` refuses when its snapshot is not empty: a Live
   a person started after step 1 may hold an unsaved Set, and `open`
   into it would stop on "Save changes?". The refusal releases writes,
   keeps the created Project folder, and says to run `new` again.
   So one starting Live never gets two `open`s. When row 24 reports
   that this `open` failed, `newSet` fails at once with its exit code
   and stderr instead of waiting for the deadline. The pending path is
   recorded when the PID is known (see "Run record").
5. `waitForPromotion(dest, deadline)`. When the watcher's read was
   denied, `releaseWrites()` and fail at once with AC-S19's message,
   saying what was already done (the previous Set saved, the Project
   folder created and opened) and that the new Set cannot be saved by
   `awh` (AC-S7's unreadable case). Otherwise `releaseWrites()` (also on
   timeout, so the session has a host, AC-S16), and
   `waitForAttachedAfter(promotedAt, deadline)`: attached through a
   host whose `cli` was recorded after `promotedAt`. Both routes held
   writes until promotion, so the first host after the release is such
   a host. Exit 0 once attached; otherwise fail naming what did not
   happen (AC-S16). The Project folder is kept after step 4.

**`saveBeforeDown(host, deadline)`** (AC-S17): with the session's
Live running, first `saveSet`'s steps 1 to 3 as early refusals,
changing nothing (as `newSet` step 1 does), then `holdWrites("down")`,
then the whole `saveSet` from step 1, so the press-or-skip decision
rests on a read made after writes stopped, then `unchangedCheck`. A refusal in steps 1 to 3 leaves
the host untouched (AC-S4: "act on nothing"). Any later failure:
`releaseWrites()` and fail; `down` then ends nothing. With no
Live running: "nothing to save", and `down` continues. The hold stays
on for the quit that follows; `handleDown` releases it when the quit
fails (below).

### Supervisor changes

- **Queue.** `handle()` sends `up`, `save`, `new` and `down` through one
  FIFO, `this.queue`, that runs one request's work at a time. The
  queue's first step for every request is `await this.started`, as
  `handleDown` does today: `startSupervisor` in `client.ts` returns once
  the socket answers `status`, before `startRows` has run, and a
  request handled earlier would race start row 5's adoption. `status`
  bypasses it (lifecycle AC-37). `up` holds the queue only for its
  arrival checks; the launch itself is started by the poll loop (row
  22) and its wait for "attached" stays a waiter outside the queue, as
  today, so a long `up` never blocks a `down`. Because a launch can
  start outside the queue, `new` checks `state === "launching"` (and
  `coldSet`) itself, as below. `save`, `new` and `down` hold it to
  the end. A `down` waiting behind another request gives up when its own timeout ends, having
  done nothing, and names the request ahead (AC-S6). `snapshot().busy`
  becomes `"up" | "save" | "new" | "down"`, the request holding the
  queue or, as today, `"up"` while waiters remain.
- **Arrival checks.** Each `save`, `new` and `down --save` request first
  runs `sessionMismatch` and the other-app scan, as `handleUp` does
  (AC-S3). A plain `down` keeps its lifecycle checks unchanged.
- **Deadlines in the queue.** Every queued request counts its wait
  against its own timeout. A `save` or `new` whose deadline passes
  while queued does nothing and answers that it timed out behind the
  named request ahead, as `down` does (AC-S6), so a client that has
  given up never has work done after it.
- **Record writes.** `writeRecord` renames one temp file per process
  (`session.json.<pid>.tmp`), which is atomic for one writer at a time.
  The poll loop, the watcher and the queue's procedures now all write,
  so every supervisor write goes through `this.saveRecord()`, which
  chains calls on one promise so they never overlap. An error in the
  watcher's write is logged at warn level and the loop goes on.
- **Host lock.** `startHost` and `stopHost` run under one async mutex,
  `this.hostLock`. Today `startHost` runs from the poll loop and awaits
  `findExtensionsCli` and `identity` before it sets `record.cli`, so a
  `stopHost` from the queue in that window would find nothing to stop.
  Under the lock, a `stopHost` waits for a start in progress to finish
  and then stops it. `startHost` also returns at once, under the lock,
  when a host is already recorded, so it never starts a second
  `extensions-cli`.
- **Write hold.** `holdWrites` sets `this.hold` first, then calls
  `stopHost` under the host lock. `startHost` checks `hold` after taking
  the lock and returns when it is set, and rows 30 to 32 restart no host
  while it is set (the "Writes stopped" exception to lifecycle AC-2).
  `releaseWrites` clears `hold`, sets `backoffMs` to `t.backoffMs` and
  `backoffUntil` to now, and leaves the start to row 31 on the next
  poll (at most `pollMs` later). Every procedure that holds writes
  releases them on every path out of it that does not end the session,
  in a `finally`, so a failure later in the same request (a quit that
  fails after `down --save` saved) never leaves the gateway down.
- **Pending-path watcher.** A separate loop, not the 500 ms poll, so a
  10 s read never stalls the state table. While `pendingSet` is set and
  its `forLive` verifies, it calls `readMainWindow` every `uiReadMs`,
  one read at a time. After each read it checks again that
  `pendingSet` is the same object it read for and that `ending` is not
  set; otherwise it drops the result, so a result that arrives after
  row 19 pruned the paths never writes a path for a gone Live:
  - shows the pending Set: promote (`set = pendingSet`, clear
    `pendingSet`, write the record, log at info). When `switched` is
    true and a host is running, stop it so the next one starts for the
    shown Set (U12);
  - another Set (the previous one during a switch, M15) or cannot tell
    (M20): read again;
  - timeout, `no-element` or `error`: read again, logging an `error`
    at warn level (AC-S4);
  - denied: move the path to `unreadableSet`, write the record, warn
    with the AC-S19 wording, stop reading (AC-S4, AC-S18).
  It stops when the session ends or `pendingSet` is cleared, and
  writes nothing once `ending` is set, so a read that finishes after
  `down` deleted the record cannot write it back.
- **`up --set` (AC-S5).** Before answering an `up` that launched with a
  Set, the waiter also waits for the watcher's first read result. The
  answer gains `warnings: string[]`: a denied read gives AC-S5's
  "cannot be saved" warning, a timeout its "could not be read yet"
  warning. `up` still exits 0.
- **`down` with `save: true`.** After the arrival checks and row 16's
  wait for a launch, `handleDown` runs `saveBeforeDown` before it sets
  `ending` or answers waiting `up`s with "session ending", so a failed
  save leaves the session and its waiters as they were. On failure it
  answers the error, ending nothing, whatever `--force` says. On success, and when Live is to be quit, it
  checks again that the time left is at least `MIN_QUIT_MS` (plus
  `forcePointMs` with `--force`), the guard that today runs only after
  a launch; when the save used too much of the timeout, it releases
  writes and fails with that guard's message, ending nothing. Otherwise
  it continues with the existing quit path, the host already stopped.
  Every branch where the quit fails (rows 9, 10, 12, 14, 15) calls
  `releaseWrites()` before answering, so "Live and the gateway were
  left running" stays true (AC-S17).
- **Timings.** `uiReadMs: 2000` joins `Timings`, overridable through the
  existing hidden `--timings` option for tests.

### Requests and results

```ts
type SaveRequest = { op: "save"; targetApp: string; port: number; timeoutMs: number };
type NewRequest = { op: "new"; targetApp: string; port: number; timeoutMs: number;
                    dest: string; template: string };
type DownRequest = LifecycleDownRequest & { save?: boolean };
type SetResult = { ok: true; set: string; warnings?: string[] } | { ok: false; error: string };
// DownResult gains `notice?: string`, for AC-S17's "nothing to save".
```

### Commands (`client.ts`, `commands.ts`)

| Command | Flags | Before contacting the supervisor |
|---|---|---|
| `awh live save` | `--timeout` (60 s), `--live`, `--port` | No supervisor: AC-S1's messages, using `scanLives` and `readRecord` to tell "Live not running" from "no supervisor" |
| `awh live new <dest.als>` | `--template` (required), `--timeout` (60 s), `--live`, `--port` | No supervisor and no target Live: run AC-S6a's query (frontmost app), step 1's checks (`checkTemplateFolder`, `checkDestination`, `readCreatorVersion`, `liveVersion` from `Info.plist`) and `liveUp`'s own pre-start checks (port, extension built, other-app Live) in the client, so a refusal leaves no supervisor, lock or record behind; then start one as `liveUp` does (`startSupervisor`, command lock) and send `new`, which runs the checks again. No supervisor and a target Live: AC-S1's message |
| `awh live down --save` | the lifecycle flags | `--save` with `--end-supervisor`: refused. No supervisor: AC-S17's messages |

All three refuse a `--timeout` not longer than the press timeout,
naming both values, before acting. An unresponsive supervisor (AC-37)
fails at once naming its PID. Paths are made absolute in the client.
The supervisor runs AC-S6a's query first in every `save`, `new` and
`down --save` (with a Live), before any other step.

### Messages

AC-S19's message for a denial: "macOS denied <Accessibility |
Automation> permission<, which <app> needs>. A person grants it once
in System Settings > Privacy & Security > <Accessibility | Automation>.",
followed by what the command had already done (for example "The Set
was saved; the new Project folder <path> was created"), or, when the
denial came from AC-S6a's query, "awh did not change anything." For a
timed-out AC-S6a query: "The
accessibility query to Live did not answer within 10 s. A permission
prompt may be waiting on the Mac's screen; answer it, then run the
command again." The unreadable-path message of AC-S7 adds that granting
the permission now does not make that Set savable and a person saves it
in Live.

### Fakes and tests

- **Fake `osascript`** dispatches on the `-- awh:<op>` first line;
  scripts without one are the lifecycle's quit. It reads the fake
  Live's UI state from `live-ui.json` (`document`, `edited`) and the
  modes from `live-behaviour.json`: `ui: "ok" | "deny-accessibility" |
  "deny-automation" | "prompt" (sleep past the timeout, -1712) |
  "no-window"`, `denyAfterReads: n`, `fileMenu: "ok" | "missing" |
  "disabled"`, `press: "save" | "noop" | "never" | "still-edited"`, and
  `shows: "set" | "other"`. A `save` press writes the new Set to a
  temporary file, moves the old file to `Backup/<name> [date].als`,
  renames the new one into place (a new inode, M12), and sets `edited`
  false. Any script containing `keystroke` or `key code` is logged as
  `forbidden` and fails; every test asserts no such event.
- **Fake `open`** accepts `-g` before `-a` (today it requires `-a` as
  its first argument). On a cold start the fake Live writes
  `live-ui.json` with its Set argument as `document` and `edited` true
  (M16), so a cold-start `new` has a window to promote. With a running fake Live and a file argument it writes
  `live-ui.json` (`document` = the file, `edited` true, M16) per
  `switch: "now" | "after:<ms>" | "never"`.
- **Fake app `Info.plist`.** The harness writes one into the fake
  `.app` (it has none today) with `CFBundleShortVersionString`, and a
  fake `plutil` on `PATH` reads it, as the other tools are faked, so
  the tests run on CI's Linux runner. A test rewrites the plist after
  the fake Live starts to exercise the `ctime` rule. The harness writes
  the plist at least one second before it starts the fake Live, so the
  unchanged direction does not fall in Live's start second.
- **Requirements' Definition of done.** Tests also cover AC-S15 with
  and without a pre-existing empty destination folder, and the failure
  branch of `createProject`'s writability check through a fake file
  system call that leaves `<dest.als>` read-only (`set-file.ts` takes
  the `open` it creates files with as a parameter, defaulting to
  `fs.promises.open`; the fake creates `<dest.als>` with mode `0o444`).
- **Platform gate.** `chflags uchg` exists only on macOS; that one test
  case is skipped on other platforms with that reason in the skip
  message. The `0444` and `0555` cases run everywhere.
- Tests per criterion, written before the code (rule 5), in
  `packages/cli/test/live/save.test.ts`, `new.test.ts` and
  `down-save.test.ts`, plus unit tests for `ui.ts` classification and
  the allowlist, and for `set-file.ts` against real temporary folders
  (including `0444`, `0555` and `chflags uchg` templates).

## Criteria coverage

| Criterion | How the design meets it |
|---|---|
| AC-S1 | `saveSet` step 1's no-Live branch; supervisor ops `save`, `new`, `down` + `save`; client pre-checks for no supervisor, Live not running, unresponsive supervisor, `--save --end-supervisor` |
| AC-S2 | `PRESSABLE` allowlist checked before spawning; no keystroke or activate in `ui.ts`; `open -g` for the switch; fake fails on `keystroke`/`key code` |
| AC-S3 | `sessionMismatch` and the other-app scan on each request's arrival; AC-30's platform check in the commands |
| AC-S4 | Record fields `set`, `pendingSet`, `unreadableSet`; `pruneSetPaths`; event table; watcher promotes after the command exits; refusals in `saveSet` step 1 |
| AC-S5 | `up --set` waits for the watcher's first read; `warnings` in the result |
| AC-S6 | 10 s Apple-event timeout on every call; FIFO queue; `status` bypasses it; queued `down` gives up at its own timeout naming the request ahead |
| AC-S6a | `readMenuBar` first in every save, new and down-with-save, by PID or of the frontmost app |
| AC-S7 | `saveSet` step 1, with the unreadable-path variant |
| AC-S8 | `checkSetFile` and `projectFolderOf` |
| AC-S9 | `saveSet` steps 4 to 7, printing the Set path |
| AC-S10 | Deadline in `saveSet` step 7; nothing else pressed |
| AC-S11 | File menu read before every press; disabled + `edited` true after a press stops at once |
| AC-S11a | `unchangedCheck` immediately before `open -a` in `new` and before the quit in `down --save`, with the hold still on |
| AC-S12 | `newSet` steps 1 to 5; `createProject`; switch route; fresh host after promotion |
| AC-S13 | `checkTemplateFolder`, `checkDestination`, `readCreatorVersion`, `liveVersion` (running Live with the `ctime` rule, else `Info.plist`) |
| AC-S14 | `newSet` step 1 runs `saveSet`'s savable checks |
| AC-S15 | `createProject` rollback; `releaseWrites` |
| AC-S16 | `newSet` step 5 failure messages; pending path stays; watcher keeps reading; host released on timeout; launching-with-Set message |
| AC-S17 | `saveBeforeDown` in `handleDown`; client messages for the no-supervisor cases |
| AC-S18 | Denied reads stop the watcher and the procedure, never retried; no privacy setting is touched |
| AC-S19 | `UiFailure` classification and the messages above; task 1 pins the Accessibility text |

## Open items carried from the requirements

- **AC-S19's Accessibility code.** Classified by the `not allowed
  assistive access` text rather than by number, since -1719 also means
  a missing window (M20). Unmeasured (U2): task 1 asks the owner to
  remove the Accessibility grant from the shell's host app for one
  `osascript` read, with Automation kept, and records stderr. No
  criterion change is needed whatever it shows.
- **U15.** No new criterion. "Cannot tell" keeps a path pending and
  `save` refuses after the deadline, as the requirements state. The
  target app is the beta by default (lifecycle `DEFAULT_TARGET_APP`),
  and M20 was seen on the Suite.
- **U12.** Not needed: a fresh host starts after every switch.
- **U4.** Covered by `saveLanded`, which never accepts a file that
  does not gunzip completely.
- **Writes after a timed-out switch (raised against AC-S16).** AC-S16
  asks for a host after `new` times out, so `newSet` releases writes
  then. If Live has not yet switched, gateway writes can change the
  previous Set, and the later switch would stop on "Save changes?".
  The watcher stops that host when it promotes the new Set (U12), but
  writes in between land in the previous Set. The requirement stands
  as written; the owner may prefer to keep writes held until the
  promotion.
- **`open -g` with Live.** `open(1)` documents `-g` as not bringing
  the app to the foreground; that Live honours it on a Set switch is
  unmeasured, and task 14's manual run checks which app is frontmost
  after `new`.
- **TCC after the starting shell closes.** M18 measured a detached
  child while its parent shell stayed open. The supervisor outlives the
  shell that started it; whether macOS keeps attributing its Apple
  events to the same app after that shell closes is unmeasured. Task 1
  checks it with the same probe.

## Project rules check

1. **Reuse.** Every lifecycle module and fake is extended, not copied: `startLaunch`, `endLive`, `stopHost`/`startHost`,
   `sessionMismatch`, `otherAppMessage`, `runTool`, `writeRecord`,
   `ungzipAlc`. Checked on `claude/zealous-albattani-979ual`:
   `packages/cli/src/live/{supervisor,live-app,state,procs,client}.ts`
   and `packages/core/src/alc/template.ts` (`ungzipAlc`, exported from
   `@awh/core`).
2. **Simplest.** One queue, one hold flag, one watcher. No `--quit-live`
   for `new`, no relaunch route, no long-lived `osascript`.
3. **Frameworks directly.** `node:child_process`, `node:fs/promises`
   and `plutil` are called directly; `ui.ts` exists because four call
   sites share one error classification.
4. **One representation.** The Set path lives only in the run record;
   `launch.set` is the existing in-memory field for a Live with no PID.
5. **Tests from criteria.** Each criterion row has a test, written
   first; process boundaries are faked (`osascript`, `open`, `ps`); `plutil`
   reads a fake app's real `Info.plist` file.
6. **Never weaken a check.** No lifecycle test or assertion changes;
   new fake modes are additive.
7. **Specific errors.** `UiFailure` kinds, `checkSetFile` and
   `checkDestination` result kinds, "already exists" told apart from
   "not empty", rethrows keep `cause`.
8. **Tiered sources.** Decisions rest on measurements M9 to M20 (C21,
   C22) and Apple's documentation (C8 to C11). The Accessibility error
   text, the `ctime` rule and TCC after the shell closes are stated as
   unmeasured.
9. **Definition of done.** Typical Flows entry for the run in the
   requirements' "Goal"; a negative-control test for each command (a
   refusal that presses nothing and changes no file); occupied-but-empty
   is a Live with a Set `awh` did not open, answered by AC-S7 and
   AC-S14. No gateway op is added.
10. **House rules.** No generator style or display value changes.
11. **Boundaries.** Only `packages/cli` changes; the gateway's bind and
    Origin check are untouched.
12. **Licensing.** No new dependency. Test templates are produced by
    the fakes, not copied from Ableton.
13. **Knowledge entries.** None added.
14. **Fakes, not mocks.** Extends the lifecycle fakes; no mocks of the
    unit under test.
