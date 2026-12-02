# Requirements: save and new Set (`awh live save | new`, `down --save`)

- Status: draft, 2026-12-01; revised after the measurements of
  2026-12-02 (`research.md` M10 to M20). Needs owner approval before
  design; what is still open is under "Open questions".
- Research: `research.md` in this folder
- Depends on: `docs/specs/live-lifecycle/` (draft, not yet on
  `main`). Its terms (target app, gateway
  port, supervisor, session, run record, verified, attached, launched)
  are used here unchanged, and its criteria are cited as lifecycle AC-n.

## Goal

Save the Set open in the session's Live, and start a new Set that can be
saved, from a terminal, with nobody at Live's GUI. With these, an
unattended run can do:

```
T="$HOME/Templates/Starter Project/Starter.als"
awh live new ~/Starters/a/A.als --template "$T"
# starts Live on A; the agent builds A through the gateway
awh live new ~/Starters/b/B.als --template "$T"
# saves A, then opens B; the agent builds B
awh live down --save
# saves B and quits Live normally
```

and leave each Set on disk for the owner to review, with no force quit
and no crash-recovery dialog on the next start. The run starts with
`awh live new`, not a bare `awh live up`: a bare `up` opens Live's
default Set, whose file `awh` does not know and cannot save (AC-S7).

## Why this shape

- No API saves or opens a Set, and Live has no scripting dictionary
  (`research.md`, "No API saves or opens a Set"). The only way found to
  run Live's own save is pressing File > Save Live Set through macOS
  accessibility (research, candidate A).
- Live saves in place only a Set that sits inside a Project folder;
  otherwise it opens a Save As panel, and nothing unattended can drive
  that panel. Save Live Set As and Save a Copy open it at once, and New
  Live Set gives an Untitled Set outside any project, whose first save
  opens it. So `awh` never presses those, and a new Set is made by
  copying a template into a fresh Project folder and opening the copy
  (research, "Getting a target path without a person").
- Writing `.als` files offline cannot capture what was built in Live
  (research, candidate B). It stays a separate, later feature.

## Scope

macOS, one Live application running, Live's UI in English, and a
logged-in macOS user session where a person has granted the permissions
in AC-S19 once.

## Terms

- **Project folder.** A folder that holds a folder named
  `Ableton Project Info`.
- **Set path.** The absolute path of the Set file the session's Live has
  open, as the session knows it (AC-S4). When none is recorded, the Set
  path is unknown.
- **Pending Set path.** The path of a Set `awh` asked Live to open that
  the main window does not show yet (AC-S4).
- **Main window.** Live's document window, not a dialog or panel in
  front of it.
- **Shows the Set.** The main window's `AXDocument` attribute, a
  percent-encoded `file://` URL decoded to a path, names the same file
  as the Set path: same device and inode, or, when either file is
  gone, the same path after resolving symlinks in its folder. When
  `AXDocument` is missing or cannot be decoded, or System Events
  reports no main window (M20), the check cannot tell,
  which counts neither as showing the Set nor as showing another one,
  and the supervisor reads again. The title holds only the file name
  and cannot tell Sets apart (`research.md`, M13).
- **Unchanged check.** Reading the `AXEdited` attribute of the main
  window's close button: false means Live counts the Set as unchanged
  (M13). Save Live Set is enabled exactly when it is true (M14).
- **Writes stopped.** The supervisor has stopped the extension host and
  does not restart it until the step that needed it is over, so no
  gateway write can change the Set in between. This is an exception to
  lifecycle AC-2, which otherwise restarts the host after any exit; when
  the supervisor restarts it, the AC-2 backoff starts again at 2 s.
- **Savable.** The Set path is known, the file exists, the file and its
  folder are writable, the file's parent folder or one of its
  ancestors is a Project folder (M11), and the main window shows the
  Set.
- **Menu press.** Pressing a named item of Live's menu bar through
  System Events, addressed to the process whose `unix id` is the
  session's verified Live PID, never to a process found by name
  (research, "Addressing the right Live").
- **Panel command.** Any Live menu command that can open a file panel:
  New Live Set, Open Live Set, Save Live Set As, Save a Copy, Save Live
  Set As Template, Collect All and Save, and any item whose title ends
  in `...` (Live uses three ASCII dots, M14).
- **Press timeout.** The Apple-event timeout `awh` puts on each
  `osascript` call: 10 s. A command whose `--timeout` is not longer than
  the press timeout fails before acting and says why, as lifecycle AC-25
  does for `--force`.
- **Save confirmed.** Either the unchanged check showed the Set as
  unchanged before any press and the file at the Set path existed
  when that check was made, or, after a menu press, the Set file
  itself differs from its state just before the press (inode, size,
  mtime or content hash) and gunzips completely to a document whose
  root element is closed. A new `Backup/` entry alone does not count:
  Live may write it before the Set file (U4).

## Acceptance criteria

### All save and new commands

- **AC-S1** `awh live save`, `awh live new` and `awh live down --save`
  shall act only through the session's supervisor, which handles them in
  its request queue with `up` and `down`. The other cases:
  - `awh live new` with no Live running starts the session itself
    (AC-S12).
  - `awh live save` with no target-app Live running acts on nothing,
    exits non-zero, and says that Live is not running, so there is
    nothing to save. It says the same when a supervisor runs but its
    Live has exited.
  - `awh live save` with a target-app Live running and no supervisor
    acts on nothing, exits non-zero, and says that no supervisor runs.
    `awh live new` does the same in that case. When the run record still
    verifies that Live, both say that `awh live up` restarts the
    supervisor for it (lifecycle AC-8), which keeps the Set path
    (AC-S4).
  - `awh live down --save` follows AC-S17.
  - When the supervisor is unresponsive (lifecycle AC-37), all three
    exit non-zero at once, naming its PID. `--save` together with
    `--end-supervisor` is refused before acting: a supervisor ended that
    way cannot save.
- **AC-S2** No command shall press a panel command, or send keystrokes to
  any app. Menu presses go through one allowlist of exact titles that
  holds only File > Save Live Set, and a press outside it is refused
  before any `osascript` runs. The only other actions on Live's GUI are
  reads of menus and window attributes. Nothing brings Live to the
  front: the press works with Live behind another app (M10).
- **AC-S3** When a Live process from another app runs, each command shall
  act on nothing and exit non-zero, naming it, as lifecycle AC-12 does.
  The supervisor applies this check and lifecycle AC-35 (`--live` and
  `--port` must match the session) again when it handles each save, new
  and `down --save` request, as lifecycle AC-36 does for `up`. On a
  platform other than macOS, `save` and `new` fail as lifecycle AC-30
  says.
- **AC-S4** When `awh live up --set <file>` or `awh live new` asks Live
  to open a Set, the supervisor shall record it in the run record as the
  pending Set path, with the PID and start time of the Live that will
  open it, and clear the Set path. When that Live is not running yet
  (a cold start, or the route that quits and relaunches Live), the
  Set path stays cleared and nothing is pending until its PID is
  known; the pending path is recorded then, before the main window is
  first read. The supervisor, not the command, promotes the pending
  Set path to the Set path when the main window shows the pending Set,
  also after the command has timed out. The supervisor keeps reading
  the main window every few seconds until it promotes the path, and
  stops when the session ends or the pending path is cleared; a denied
  read clears the pending path and logs why at warn level.
  While a pending Set path is recorded, `awh live save`, `awh live new`
  and `awh live down --save` act on nothing, exit non-zero, and say
  that Live has not shown that Set yet: it is still loading, or a
  dialog in Live (such as "Save changes?" for the previous Set) waits
  for a person to answer it. The supervisor clears both paths when
  their Live is no longer the session's verified Live, and when a Live
  the session did not launch is adopted (lifecycle AC-5, AC-8), unless
  it is that same verified Live. It clears the Set path when a check
  finds the main window shows another Set. A supervisor started for
  the same verified Live keeps both. Nothing else changes them; in
  particular `awh live status` never does.
  When a denied read clears the pending path (here or in AC-S5), the
  run record keeps that path as unreadable, with the same PID and
  start time, so AC-S7 can name it. The supervisor clears the
  unreadable path under the same rules as the other two, and when it
  records a new pending path. A read that times out is not a denied
  read: the supervisor keeps reading.
- **AC-S5** When `awh live up --set` finds the main window cannot be
  read for lack of permission, it still comes up as lifecycle AC-7
  says, the pending Set path is cleared and kept as unreadable as
  AC-S4 says, and it warns that the Set cannot be saved, wording the
  cause as AC-S19 does. When the read only timed out, it comes up the
  same way, warns that the main window could not be read yet, and the
  supervisor keeps reading (AC-S4).
- **AC-S6** Each `osascript` call shall run with the press timeout. When
  it times out, the command reports it as AC-S10 or AC-S19 says. While a
  request is being handled the supervisor answers `status` at once (as
  `busy`, lifecycle AC-37), and a `down` request waits in the queue
  until the whole request ahead of it is done, so Live is never quit in
  the middle of a save. The wait counts toward `down`'s own timeout;
  when that runs out while queued, `down` exits non-zero, having done
  nothing, and names the request ahead of it.
- **AC-S6a** Before it changes any file, stops writes or presses
  anything, `awh live save`, `awh live new` and (when the session's Live
  is running) `awh live down --save` shall make one read-only
  accessibility query, so a missing permission fails as AC-S19 says
  before any work is done. The query reads the menu bar of the session's
  Live, or, when no Live is running, of the frontmost app, which needs
  the same two permissions.

### `awh live save`

- **AC-S7** When the Set path is unknown, `awh live save` shall press
  nothing, exit non-zero, and say that `awh` cannot save a Set it did not
  open and that a person can save or close it in Live. It suggests no
  way to end the session that loses the Set's changes. When the run
  record holds an unreadable path (AC-S4), it instead names that path
  and the missing permission, worded as AC-S19 says, and says that
  granting the permission now does not make this Set savable: a
  person saves it in Live.
- **AC-S8** When the Set path is known but neither its parent folder nor
  any of its ancestors is a Project folder, `awh live save` shall press
  nothing, exit non-zero, and say that Live would open a Save As panel
  that nothing can close unattended. When the file no longer exists, or
  the file or its folder is not writable, it does the same and names
  that cause; how Live reacts to saving there is unmeasured (U11) and
  may be the same panel.
- **AC-S9** When the Set is savable, `awh live save` shall, unless the
  unchanged check shows the Set unchanged, press File > Save Live Set.
  It shall exit 0 once the save is confirmed, printing the Set path.
- **AC-S10** When the save is not confirmed within the command's timeout
  (default 60 s, `--timeout <seconds>`), `awh live save` shall exit
  non-zero, say that Live may be waiting on a dialog, and leave Live and
  the session running. It shall press nothing else.
- **AC-S11** When File > Save Live Set is missing from the File menu,
  `awh live save` shall press nothing, exit non-zero, and print the File
  menu's item titles. When it is disabled, it shall do the same and say
  that a dialog is probably open in Live, except when the unchanged
  check shows the Set unchanged, which counts as save confirmed. A
  press on a disabled item exits 0 and writes nothing (M14), so the
  state is read before every press. When, after a press, the item is
  disabled and `AXEdited` is still true, the command stops at once
  with this message instead of waiting for AC-S10's timeout.
- **AC-S11a** Only for `awh live new` and `awh live down --save`: after
  their save is confirmed, and immediately before `new` opens another
  Set or `down --save` asks Live to quit, the supervisor shall make the
  unchanged check (writes are still stopped, so no gateway write can
  change the Set in between). When it shows the Set as changed, it shall
  neither open nor quit, restart the extension host, exit non-zero, and
  say that Live still counts the Set as changed after the save, so
  opening or quitting would stop on "Save changes?". On Live
  12.4.25b2 a saved Set read as unchanged and both routes ran with no
  dialog, with and without the extension (M15); this check guards
  against a Live that behaves otherwise.

### `awh live new`

- **AC-S12** `awh live new <dest.als> --template <template.als>` (other
  flags: `--timeout`, `--live`, `--port`, and `--quit-live` for the
  restart route in step 4) shall:
  1. check the template, the destination (AC-S13) and, when a Live is
     running, that the open Set is savable (AC-S14), and change nothing
     if a check fails;
  2. when a Live is running, stop writes, then save its Set as `awh live
     save` does (AC-S7 to AC-S11); if the save is not confirmed, restart
     the extension host and stop with that error;
  3. create any missing folders above the destination's parent as plain
     folders, and make the parent a Project folder holding a copy of
     everything in the template's Project folder except `Backup/` and
     every `.als` file, plus the template Set copied to `<dest.als>`;
     the copy leaves out ACLs and the locked flag and makes every
     created folder writable by the owner before copying into it, and
     every copied file writable after, since a macOS copy keeps a
     read-only template's mode; it then checks that `<dest.als>` and
     its folder are writable and otherwise fails as AC-S15 says, so
     the new Set never fails "savable" after the agent has built it;
  4. after AC-S11a passes, open `<dest.als>` in the running Live (an
     exception to lifecycle AC-11, which refuses to open a Set in a
     running Live because of "Save changes?"; AC-S11a rules that out
     here), by switching Sets in it or, if the design picks it, by
     quitting and relaunching it (that route needs a Live the session
     launched, or `--quit-live`, as lifecycle AC-22 does, and otherwise
     fails in step 1); when no Live is running, bring the session up as
     `awh live up --set <dest.als>` does (lifecycle AC-7); either way,
     record `<dest.als>` as the pending Set path (AC-S4);
  5. once the main window shows the new Set and the supervisor has
     promoted it to the Set path, start an extension host, and exit 0
     once the gateway is attached through a host started after that. A
     host from before the switch would still serve the previous Set
     (`research.md`, U12).
- **AC-S13** `awh live new` shall fail before changing anything, naming
  the path and the reason, when:
  - no template is given;
  - the template does not exist, is not readable, or does not gunzip to
    a Live Set;
  - the template's parent folder is not a Project folder;
  - `<dest.als>` does not end in `.als`;
  - the destination's parent folder exists and is not empty ("already
    exists" when `<dest.als>` itself exists, told apart from other
    errors), or exists as a file;
  - the destination's parent folder is inside the template's Project
    folder, or any of its ancestors up to `/` is a Project folder (the
    manual warns against saving into an existing project, `research.md`
    C16);
  - the template has no `Creator` header, or its last word (for
    example `12.4.25b2` in `Ableton Live 12.4.25b2`) is not exactly the
    version of the Live that will open `<dest.als>`: the running
    Live's when Sets switch inside it (how that is read is a design
    obligation), otherwise, on a cold start or the relaunch route, the
    first word of the app's `CFBundleShortVersionString`, for example
    `12.4.25b2` (both formats in `research.md`, M9; a Suite header is
    checked in U14).
    A newer Live's file is refused by an older Live (research, C20),
    and an older one's may raise a version dialog on its first save
    (U11, U14). So every Live update needs the template saved again,
    and the message says to open the template in the target Live and
    save it there.
- **AC-S14** When a Live is running and its Set is not savable, `awh live
  new` shall act on nothing and exit non-zero with the message of AC-S7
  or AC-S8: opening another Set over an unsaved one stops Live on "Save
  changes?" while `open` reports success.
- **AC-S15** When step 3 fails (a copy error, a full disk), `awh live
  new` shall remove every file and folder it created in this run,
  keeping a destination parent folder that existed empty before the
  run, restart the extension host if step 2 stopped it, exit non-zero,
  and keep the error as the cause. The Set saved in step 2 stays open.
- **AC-S16** When steps 4 and 5 do not complete within the timeout, `awh
  live new` shall exit non-zero, keep the created Project folder, leave
  the session running with an extension host started (so `awh live
  status` shows what Live has open), and name what did not happen: Live
  did not show the Set (still loading, or a dialog in Live that a person
  answers, `research.md` M17; a "Save changes?" for the previous Set
  should not appear after its save, M15), or the gateway did not attach
  for the new Set. The pending Set path stays recorded, so the Set
  becomes savable once Live shows it (AC-S4). On a cold start or
  relaunch whose Live had no PID yet when the command timed out, the
  supervisor still records the pending path once the PID is known; until
  then `awh live save` says that Live is still starting with that Set,
  not AC-S7's message. The 60 s default also covers a cold start of Live
  when none was running, whose length is open in the lifecycle spec.

### `awh live down --save`

- **AC-S17** `awh live down --save` shall:
  - with a supervisor running and the session's Live running, stop
    writes and save as `awh live save` does (AC-S7 to AC-S11). Only when
    the save is confirmed and AC-S11a passes does it continue as `awh
    live down` (lifecycle AC-22 to AC-25, AC-38), with the extension
    host already stopped. Otherwise it restarts the extension host,
    stops with that error and ends nothing, `--force` or not, so
    `--force` never discards work that `--save` could not keep.
  - with the session's Live not running, have nothing to save, say so,
    and continue as `awh live down`.
  - with no supervisor running and a verified Live in the run record,
    act on nothing, exit non-zero, and say that the supervisor is not
    running, that `awh live up` restarts it for that Live (keeping the
    Set path) so `down --save` can run, and that `awh live down` without
    `--save` follows lifecycle AC-27.
  - with no supervisor running and a target-app Live running that the
    run record does not verify, act on nothing, exit non-zero, and say
    that `awh` cannot save that Live's Set.

### Permissions

- **AC-S18** The supervisor shall not retry a call that failed for lack
  of permission, and `awh` shall not change any privacy setting.
- **AC-S19** When a query or press fails because Accessibility or
  Automation permission is denied, the command shall exit non-zero and
  name the permission, the app macOS reports as needing it (when the
  error names one, U2), and the System Settings pane, and say that a
  person grants it once. When the read-only query of AC-S6a times out,
  it shall say that a permission prompt may be waiting on the Mac's
  screen, since an unanswered consent prompt ends with the query's
  timeout (-1712, M18). A timeout of a press is reported as AC-S10
  says. A denied Automation grant is -1743 (M18); the code for a
  missing Accessibility grant comes from `research.md` U2.

## For the design

Each of these is an obligation the design states and tests:

- How the supervisor runs `osascript` (one process per call or a
  long-lived one).
- The exact menu-item and window-attribute reads, and the unchanged
  check, from M13 and M14.
- How "Save confirmed" polls, and how it avoids reading a file Live is
  still writing (U4; each save gives the file a new inode, M12).
- Whether a new Set switches inside the running Live or restarts Live
  (M15, U12).
- How the template's `Creator` and the version of the Live that will
  open the new Set are read (AC-S13), reusing `ungzipAlc`, including
  a running Live that was updated on disk, so it is older than its
  `Info.plist`.

## Known limits

- A person must grant Accessibility and Automation permission once, in
  a logged-in macOS session. Queries worked from a shell whose host app
  holds the grants and from a child detached from it. A launchd job is
  asked for consent under its own executable's path (`/bin/zsh` for a
  shell script), and an unanswered prompt fails as -1712 when the
  press timeout ends it (M18). Granting a shell that way grants every
  script it runs, so the design names a dedicated executable for any
  launchd route. Over SSH is unmeasured (U2).
- Saving with Live behind another app works (M10). Saving with Live
  minimized, on another Space or with the screen locked is unmeasured
  (U1, U3). AC-S2 never brings Live to the front, so if a press fails
  there the save is not confirmed and fails as AC-S10 says, and a
  person restores Live's window.
- Menu titles are matched in English. Other UI languages fail as AC-S11
  says.
- Samples from outside the Project folder are not collected (Collect
  All and Save is a panel command), so a Set that uses them depends on
  those files staying where they are.
- A Set `awh` did not open (Live's default Set, or one a person opened)
  cannot be saved, since its path is unknown and Save As is never
  pressed.
- Each Live update makes existing templates fail AC-S13 until they are
  saved again in the new Live. The Suite's update from 12.3.5 to 12.3.6
  on 2026-12-01 makes every template saved in 12.3.5 fail.

## Definition of done

The repository's rules for a new `awh` command
(`.groundwork/project-rules.md`, rule 9): a Typical Flows entry in the
`awh` skill (the run in "Goal"), a negative-control test for each
command, and an answer for the occupied-but-empty case (Live running
with a Set `awh` did not open: AC-S7, AC-S14).

Tests fake only process boundaries, as the lifecycle tests do, and never
see a real Live:

- a fake `osascript` that answers menu and window-attribute reads
  (`AXDocument`, `AXEdited`) for the fake Live's PID, and on a Save
  Live Set press gives the fake Set file a new inode and moves the old
  one to `Backup/`, with modes for denied permission, a pending
  permission prompt (timeout), a missing item, a disabled item whose
  press exits 0 and does nothing, a window showing another Set, an
  unchanged Set, a Set still changed after its save, and a save that
  never completes;
- a fake `open` that switches the fake Live's open Set and its
  `AXDocument`, at once, after a delay longer than the timeout, or
  never (a "Save changes?" state);
- the fake Extension Host from the lifecycle tests;
- a unit test that the press allowlist refuses every title but Save
  Live Set (AC-S2), and a check that no test ever asks the fake
  `osascript` for a keystroke;
- an end-to-end test of the run in "Goal" against these fakes, one
  where a gateway write arrives while `new` or `down --save` saves, and
  one where the window shows the new Set only after `new` has timed out;
- tests of AC-S15 with and without a pre-existing empty destination
  folder, and of AC-S12 step 3 with a read-only (`0444`) template, a
  read-only (`0555`) template folder and a locked (`chflags uchg`)
  template, plus a fake file system call that leaves `<dest.als>`
  read-only, for the failure branch of step 3's writability check;
- a fake running-Live version that differs from `Info.plist`, for
  AC-S13 on both the switch and the relaunch route;
- a fake `osascript` mode that denies permission after a given number
  of reads, for AC-S4's denied read after AC-S6a's query succeeded;
- real files for templates and destinations in a temporary directory.

## Not in scope

Save As to an arbitrary path, saving a Set whose path `awh` does not
know, dismissing dialogs, collecting external samples, writing `.als`
files offline, Windows, non-English UI languages, and a save state in
`awh live status`.

## Open questions

- Measured: U1, U5, U6, U7, U8, U13 and the Suite `Creator` header
  (M10 to M19), and U2 for a terminal, a detached child, a launchd
  job and a denied Automation prompt (M18).
- Before approval: whether AC-S19 needs the code for a missing
  Accessibility grant. A denied Automation grant is measured as -1743
  (M18), but the Accessibility case is not, and M20 shows -1719 also
  for a missing window, so a denied read must be told apart by more
  than that number. Also whether U15 (the Suite's windows
  missing from System Events for about a minute after start, M20)
  needs a criterion: as written, "Shows the Set" cannot tell, AC-S4
  keeps the path pending, and `save` refuses rather than guessing.
- During design: U3, U4, U9 to U12 and the rest of U14. AC-S12 starts
  a fresh extension host after every switch whatever U12 shows, and
  AC-S13 refuses templates from another Live version.
- Whether a new Set switches inside the running Live or restarts Live
  (research, "Restart per Set"). Both work without a dialog after a
  save (M15); switching is faster, and a restart avoids U12.
