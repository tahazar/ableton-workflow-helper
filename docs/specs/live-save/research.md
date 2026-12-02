# Research: saving and opening Sets from the CLI

- Status: draft, 2026-12-01; measurements added 2026-12-02
- Question: how can `awh` save the open Set, and open a new one that can
  itself be saved, with nobody at Live's GUI? What exists already, which
  approaches work, and which facts about Live and macOS still need a
  measurement on the owner's Mac?

## Sourcing note

Ableton's Live 12 manual and Apple's automation documentation were read
on 2026-12-01. Neither says how Live behaves when its menus are driven
from a script, so those facts come from measurements, from files Live
wrote during the live-lifecycle checks, or are marked unverified with a
check to run. Facts measured for the live-lifecycle spec
(`docs/specs/live-lifecycle/research.md`, not yet on `main`) are
repeated under "Measured on the Mac" so this document
stands on its own. Before 2026-12-02 nothing here drove or quit Live;
the live-save checks (M10 to M20) did, on throwaway Sets.

## What exists and can be reused

- **Lifecycle supervisor.** The live-lifecycle spec (draft) makes one
  background `awh` process the only one that launches or quits Live, and
  identifies Live by PID, executable path and start time. Saving and
  opening act on the same Live and can race with `down`, so they belong
  in the same supervisor and its request queue. That spec is not yet
  approved or built; this feature depends on it.
- **Gzipped XML helpers.** `ungzipAlc` and `gzipAlc` in
  `packages/core/src/alc/template.ts` already read and write Live's
  gzipped XML (C1). Reading an `.als` header (to check which Live wrote a
  template, or that a saved file is complete) reuses them.
- **Template capture.** The `.alc` generator never builds Live's schema by
  hand: it keeps a file Live wrote and edits only known parts (C1, C2).
  Any offline `.als` work would follow the same rule.
- **Capability matrix.** `docs/research/live-capability-matrix.md`
  section 7 already lists open, save and close of a Set as unreachable
  from the SDK and the Live Object Model (C3).

## No API saves or opens a Set

- The SDK's `Song` class has tracks, scenes, cue points, tempo, grid and
  scale, and methods to create, delete and duplicate tracks, scenes and
  cue points. `Application` has only `song`. Nothing returns the Set's
  file path, saves, opens, or reports unsaved changes (C4). The
  `importIntoProject` method copies a file into the current Project
  folder; it does not save the Set (C4).
- Live has no AppleScript dictionary. Neither installed app's
  `Info.plist` sets `NSAppleScriptEnabled` or `OSAScriptingDefinition`,
  and neither bundle has an `.sdef` (C5). So Apple events reach Live only
  as the core events every app answers (`open`, `quit`), which the
  lifecycle work already uses, and as UI scripting through System Events.

## Candidate A: Live's menu bar through System Events

Selected for saving in place. It is the only route found that runs
Live's own save code, so the file is exactly what Live writes.

- **How.** `tell application "System Events"` then
  `click menu item "Save Live Set" of menu "File" of menu bar 1` of the
  Live process. Apple documents this pattern for apps without scripting
  support (C6). Pressing File > Save Live Set this way saved a Set on
  2026-12-01 (C7).
- **Addressing the right Live.** The stable Suite and the beta share the
  process name `Live` (C7), so `process "Live"` is ambiguous. System
  Events' process class has a read-only `unix id` property (C8), so the
  script can address `first process whose unix id is <pid>`, using the
  supervisor's verified PID.
- **Permissions.** UI scripting needs Accessibility permission, which
  the user must grant per app; until then the script fails with an error
  (C9, C10). Sending Apple events to System Events also needs Automation
  permission, granted by clicking Allow in a system dialog (C11). Both
  are one-time steps a person does in System Settings; `awh` cannot grant
  them. Which app the permission attaches to when `osascript` runs from
  a detached supervisor, over SSH, or from a launchd job is unverified
  (U2).
- **Front or back.** Apple's examples set the target `frontmost` or call
  `activate` before choosing a menu item (C6). Whether a press works
  while Live is behind another app, minimized, on another Space, or with
  the screen locked is unverified (U1, U3). Keystrokes (`keystroke "s"
  using command down`) go to whichever app is in front, so they could
  type into another app; the menu press does not depend on focus in the
  same way and is preferred.
- **Menu titles.** The manual names the commands Save Live Set, Save
  Live Set As and New Live Set (C12). Menu titles follow Live's UI
  language, which the SDK exposes as `environment.language` (C4). Exact
  titles are in M14 (three ASCII dots, not an ellipsis character);
  their state while a dialog is open is unverified (U8).
- **Knowing the save finished.** No API or log line marks a save. Files
  from the 2026-12-01 checks show what a save in place leaves behind:
  the Set file is rewritten (new size and mtime), and the previous
  version moves to `Backup/<Set> [YYYY-MM-DD HHMMSS].als` in the Project
  folder, stamped with the save time (C13). Live's `Log.txt` shows only
  `Begin SavePrefs`/`End SavePrefs` at that second, a line it also writes
  at other times, so the log is not a usable signal (C14). Candidate
  signals, in order of strength: the Set file's mtime is later than the
  press and the file gunzips completely to a document ending in
  `</Ableton>`; a new `Backup/` entry named for that second. Whether Live
  writes the file in place or through a temporary file and rename, and
  so whether a reader can see a partial file, is unverified (U4).
- **Dialogs during a save.** A save can stop on a dialog (for example a
  Set from another Live version, or a write error). Whether Live's
  dialogs appear as accessibility windows of its process, so `awh` can
  tell "waiting on a dialog" from "still writing", is unverified (U11).

## Getting a target path without a person

- **Live saves in place only inside a Project folder.** The manual says
  Sets must be saved inside projects (C15). Live refuses to save a Set
  that is not inside a folder holding `Ableton Project Info/`, and shows
  Save As instead (C7).
- **Save As, Save a Copy and New Live Set all need a file panel.** Save
  As and Save a Copy ask for a name and location (C12). New Live Set
  gives an Untitled Set outside any project, so its first save opens the
  same panel. The live-lifecycle checks reported that the panel runs in
  a separate process that background UI automation cannot drive; that
  is unmeasured here (U9 records the process and whether it can at least
  be cancelled). A panel left open holds Live modal with nobody to close
  it, so `awh` must never press a command that can open one, whatever U9
  shows.
- **A Project folder made by `awh` works.** On 2026-12-01 a checker
  created `A Project/` with an empty `Ableton Project Info/` folder and
  copied `A.als` into it (all three stamped 15:33:24). At 15:33:51 Live
  rewrote `A Project/A.als` in place and moved the old copy to
  `Backup/A [2026-12-01 153351].als`, with no Save As panel (C13). This
  is inferred from file timestamps, not watched, so U5 confirms it.
- **So "new Set" means: copy, then open.** `awh` creates
  `<dir>/<Name>.als` inside a fresh Project folder by copying a template
  Set (with the rest of the template's Project folder, so relative sample
  references keep working), then opens it with `open -a <app> <file>`.
  The Set is savable in place from the start, and no panel is ever
  needed. The manual warns that saving into a pre-existing Project folder
  "can cause problems" (C16); a fresh folder per Set avoids that.
- **Opening a Set in a running Live.** `open -a` returns 0 at once even
  when Live then stops on "Save changes?" for the current Set (C17).
  Live counts a Set as changed right after opening it when this Live did
  not save the file (C17), so the copied template will read as changed
  until its first save, and the current Set must be saved before another
  is opened. A Set this Live just saved stays unchanged with the
  extension attached, and switching or quitting then raises no dialog
  (M15); every Set reads as changed right after opening (M16).
- **The gateway after a Set switch.** The live-lifecycle checks showed
  the extension host serving a stale Set after Live restarts (C17).
  Whether it follows a Set switch inside the same Live is unverified
  (U12). If it does not, opening a new Set needs an extension-host
  restart, or a Live restart through `down` and `up --set`.
- **Knowing which Set is open.** The SDK gives no file path (C4). Live's
  log names each document it loads (`Loading document "<path>"`), but it
  also logs internal defaults such as the default MIDI track `.als` when
  a track is created (C14), so the last log line is not reliably the
  open Set. The main window's `AXDocument` attribute gives the open
  Set's file URL, and the title only its file name (M13).

## Candidate B: writing `.als` files offline

Rejected as the way to save a Set built in Live. Kept as a separate,
later feature (offline Set generation).

- The gateway's view of a Set is what `LiveBridge` exposes: a Set
  summary, clips and notes, device parameters, mixer values, tempo
  (C18). It has no plug-in state (Serum and other VST3 state is an opaque
  blob that the SDK does not expose), no clip envelopes or arrangement
  automation, no routing, no warp details beyond markers, and nothing for
  most of what a Set file holds. A file rebuilt from it would lose work
  that the agent or the template put in Live.
- Live rejects files with unknown attributes and can crash on a wrong
  value in a known field, so the only safe way to write its XML is to
  edit a file Live wrote (C2). That fits generating Sets from a template
  before Live opens them, not capturing a Set after editing in Live.
- Version tolerance is one-way: an older Live refuses a file saved by a
  newer one, while a newer Live opens older files and upgrades them
  (C20). That note rests on measurements by a community project, not
  Ableton, so U14 checks it. This also applies to templates copied for a
  new Set.
- It also does not solve the quit problem: Live still holds the edited
  Set as changed and still asks to save on quit.

## Candidate C: other routes considered

- **Keystrokes through System Events** (`keystroke "s" using command
  down`). Same permissions as candidate A, but needs Live frontmost and
  sends keys to whatever app has focus. Rejected in favour of the menu
  press.
- **Posting key events to Live's PID** (`CGEventPostToPid`, from a small
  compiled helper). Avoids focus, but needs a native helper, the same
  Accessibility permission, and Live may ignore events not from the
  window server. No source says how Live treats them. Considered only if
  the menu press fails in the background (U1).
- **A compiled accessibility helper** (Swift, calling `AXUIElement`
  directly) instead of `osascript`. Same permission and capability; it
  adds a build step for no gain unless `osascript` proves too slow or its
  permission attribution is unworkable (U2).
- **Crash-recovery files.** Live keeps `Undo/` and `Crash/` folders with
  recovery state under `~/Library/Preferences/Ableton/Live <version>/`
  (C19). Rebuilding a Set from them after a force quit relies on an
  undocumented, private format. Rejected.
- **Max for Live and Remote Scripts.** The Live Object Model has no save
  (C3), and Ableton documents no Remote Script API for it. Rejected.
- **Restart per Set.** Instead of switching Sets in one Live, end each
  Set with save and quit, then `up --set` the next. Slower (a cold start
  each time) but every Set gets a fresh Live and extension host. Kept as
  the fallback if U12 rules out switching. Both routes need a saved Set
  to read as unchanged, which M15 showed on Live 12.4.25b2.

## Measured on the Mac

From the live-lifecycle checks on Live 12.4.25b2, macOS 15.5,
2026-12-01, and from reading files on the same Mac the same day.

- **M1.** A Set opened from a file this Live did not save counts as
  changed at once; quitting or opening another Set then stops on "Save
  changes?". `open -a <app> <file>` returns 0 at once either way (C17).
- **M2.** `osascript -e 'quit app "<app name>"'` reaches only that app
  when the Suite and the beta both run; SIGTERM is a force quit that
  loses changes and leaves crash recovery (C17).
- **M3.** Live 12 Beta and Suite share process name `Live` and bundle
  ID `com.ableton.live` (C7).
- **M4.** Live's menu bar is reachable through accessibility: pressing
  File > Save Live Set that way saved a Set. A Set saved by the target
  Live inside a Project folder later opened unchanged (C7).
- **M5.** Live refuses to save a Set outside a Project folder and offers
  only Save As (C7).
- **M6.** A save in place rewrites the Set file and moves the previous
  version to `Backup/<Set> [YYYY-MM-DD HHMMSS].als`; an empty
  `Ableton Project Info/` folder made outside Live was enough for that
  save (C13, inferred from timestamps).
- **M7.** Live's log has no line for a Set save, only a preferences save
  at the same second (C14).
- **M8.** Neither installed Live has an AppleScript dictionary (C5).
- **M9.** A Set saved by the beta starts `<Ableton MajorVersion="5"
  MinorVersion="12.0_12402" SchemaChangeCount="5" Creator="Ableton Live
  12.4.25b2" …>`, and the beta's `CFBundleShortVersionString` is
  `12.4.25b2 (2026-11-16_068f0b9fb0)`, so the template check compares
  the last word of `Creator` with the first word of that string (C21).

From the live-save checks on Live 12.4.25b2, macOS 15.5, 2026-12-02,
with throwaway copies of a Set the beta saved, in fresh Project folders
made with `mkdir`, each Set about 250 KB, on one Mac (C22). `osascript`
ran from a shell whose host app already had Accessibility and Automation
permission.

- **M10 (U1).** With Finder frontmost, pressing File > Save Live Set by
  PID saved the Set. Live stayed in the background, and `osascript`
  exited 0 and printed the menu item's reference.
- **M11 (U5).** A Project folder made with `mkdir -p "T Project/Ableton
  Project Info"` was enough: the press rewrote `T Project/T.als` in
  place with no panel. A Set one folder deeper (`D Project/sub/D.als`)
  also saved in place, with its backup at `D Project/Backup/sub/D
  [date].als`, so a Project folder one level above the parent counts
  too; deeper levels were not tried. Sets
  copied under a new file name saved the same way.
- **M12 (U4, partly).** Each save gave the Set file a new inode, and the
  previous inode moved into `Backup/` under the dated name. The size
  changed by a few bytes or not at all, so inode and mtime, not size,
  show a save.
- **M13 (U7).** The main window's title is the Set's file name without
  `.als`, with no Project folder name. The window's `AXDocument`
  attribute is the open Set's percent-encoded `file://` URL (the Sets
  were opened by their `/private/tmp/...` path), and it followed every
  Set switch. There is no `AXModified`; the `AXEdited` attribute of the
  window's close button is the changed state: true after any open, false
  right after a save.
- **M14 (U8, U13).** The File menu, in order: New Live Set, Open Live
  Set..., Open Recent Set, Close Window, Install Pack..., Add Folder to
  Browser..., Manage Files, Open Live Set Backups, Save Live Set, Save
  Live Set As..., Save a Copy..., Collect All and Save, Save Live Set As
  Template..., Save Live Set As Default Set..., Export Audio/Video...,
  Export MIDI Clip..., with separators between groups. The ellipses are
  three ASCII dots. In every state observed (after opening, after a
  save, after a Set switch), Save Live Set was enabled exactly when
  `AXEdited` was true. Pressing it while disabled also exits 0, and
  writes nothing.
- **M15 (U6).** After a save, `open -a` of another Set switched Sets in
  about 4 s with no dialog, and a quit by name ended Live within 5 s with
  no dialog. Both held with no extension running and with `extensions-cli
  run` attached (an `awh status` read through the gateway left `AXEdited`
  false).
- **M16.** Every Set read as changed right after opening, including one
  this app had saved before, whether opened at Live's start or into a
  running Live. A Set reads unchanged only after a save in the running
  Live. This narrows M4: "opened unchanged" did not repeat.
- **M17.** The "Save changes?" dialog is a window of Live's process with
  subrole `AXDialog`, no title and no buttons through accessibility. It
  reads `Save changes to "<Set>" before closing?` with Don't Save, Cancel
  and Save. A quit by name sent while it was up timed out with -1712.
- **M18 (U2).** Two `osascript` calls (System Events' `get name of
  first process whose frontmost is true`, and a read of Finder's menu
  bar item names) worked from a zsh shell hosted by a desktop app that
  holds both grants, and from a child of that shell started with
  `nohup … &!` while the shell stayed open. Run as a launchd job
  (`launchctl submit`, parent `launchd`, run twice before `launchctl
  remove`), both calls timed out after their 10 s Apple-event timeout
  with -1712 each time, with no permission error code. A rerun on
  2026-12-02 showed why in the user `tccd` log: for each call it logged
  "Prompting for access to indirect object System Events by zsh", the
  job's executable `/bin/zsh` being the responsible process, then
  "prompt timed out after 10 seconds" when the Apple event's own
  timeout ended the request. Each call prompted again. So a launchd job
  is asked for Automation consent under its own executable's path, and
  a prompt nobody answers within the Apple-event timeout fails as
  -1712. With a 60 s timeout the prompt stayed up, and a person
  clicked Don't Allow: the call failed with `Not authorized to send
  Apple events to System Events. (-1743)`, and the next call from the
  same job failed the same way at once, with no prompt. A host without
  grants, closing the parent shell, and a missing Accessibility grant
  with Automation allowed were not tried.
- **M19 (U14, Suite header).** A Set saved by Ableton Live 12 Suite
  12.3.6 starts `<Ableton MajorVersion="5" MinorVersion="12.0_12300"
  SchemaChangeCount="1" Creator="Ableton Live 12.3.6" Revision="…">`,
  and the Suite's `CFBundleShortVersionString` is `12.3.6
  (2026-02-24_3ba2aa8bc4)`, so M9's rule holds for a release build. The
  Set was a copy of one saved by 12.3.2, opened with no dialog and saved
  in place by the menu press. A screenshot taken while System Events
  saw no windows (M20) showed the Set loaded and no dialog.
- **M20.** For about a minute after the Suite started on that Set,
  System Events returned no windows for its process (`every window`
  empty; `window 1` failing with `Can't get window 1 of process 1 whose
  unix id = 1986. Invalid index. (-1719)`), though the window showed the
  Set, `CGWindowListCopyWindowInfo` listed it titled `S`, and the menu
  press worked. The cause is unknown (U15).

## Unverified

Each needs a run on the owner's Mac with throwaway Sets in a temporary
directory, never a Set with real work. Record the Live version, macOS
version and date with each result.

- **U1. Pressing a menu item in the background.** Measured behind
  another app (M10); minimized and on another Space remain. With Live
  behind another app (then minimized, then on another Space), run
  `osascript -e 'tell application "System Events" to click menu item
  "Save Live Set" of menu "File" of menu bar 1 of (first process whose
  unix id is <pid>)'`. Record whether the Set file is rewritten, whether
  Live comes to the front, and what `osascript` prints and returns.
- **U2. Which app needs the permissions.** Shell, detached child and
  launchd job measured, and a denied Automation prompt returns -1743
  (M18). Left: over SSH, the code for a missing Accessibility grant
  with Automation allowed (expected -1719 or -25211), and which entry
  appears in System Settings > Privacy & Security.
- **U3. Locked screen and sleep.** Repeat U1 with the screen locked, with
  the display asleep, and with another user switched in (if available).
- **U4. How Live writes the file.** The inode changes on each save
  (M12); whether a reader can see a partial file remains. During a save
  of a large Set (tens of MB), poll the Set file's size and inode every
  10 ms (`stat -f "%i %z %m"`). Record whether the inode changes
  (temporary file and rename) or the size grows in place, and how long
  from the press until the file gunzips completely. Note when the
  `Backup/` entry appears relative to the new file.
- **U5. A Project folder made by hand.** Measured (M11). Left: a
  Project folder two or more levels above the Set.
- **U6. Unchanged after save.** Measured (M15).
- **U7. The window title.** Measured (M13).
- **U8. Menu titles and state.** English titles measured (M14); another
  language and the state while a dialog is open remain. Record `name of
  every menu item of menu "File" of menu bar 1` for the process, with
  Live in English and in one other language, and `enabled` of Save Live
  Set while a "Save changes?" dialog is open.
- **U9. The Save As panel.** Press Save Live Set As in a throwaway Set,
  and record which process shows the panel (`ps -axo pid,comm`), whether
  `get every window` of that process through System Events sees it, and
  whether `key code 53` (Escape) sent to it closes it without bringing
  anything to the front. This decides whether an accidental panel can be
  recovered from; the design does not rely on it.
- **U10. Two Lives.** With the Suite and the beta both running, press
  Save Live Set by the beta's PID and record that only the beta's Set is
  written.
- **U11. Dialogs while saving.** Save a Set that was written by the
  older Suite (12.3.6 since 2026-12-01) from the beta, and a Set whose
  folder is read-only. Record what Live shows, whether it is visible
  through accessibility as a window or sheet of the Live process, and
  its title and buttons.
- **U12. The gateway after a Set switch.** With the extension attached,
  open another Set with `open -a`. Record whether `awh status` shows the
  new Set (track count and names) without restarting `extensions-cli`.
- **U13. Save on an unchanged Set.** Measured (M14).
- **U14. Template from another Live version.** Open, in the beta, a copy
  of a Set saved by the newer Live 13 beta (if installed), and one saved
  by the older Suite. Record any dialog on opening and on the first save,
  and whether it is visible through accessibility. The Suite's
  `Creator` header is measured (M19).
- **U15. Windows missing from System Events.** Repeat M20: start the
  Suite and the beta on a Set, and read `every window` of each by PID
  every few seconds for two minutes. Record when the main window
  appears, and whether Spaces, full screen or which app is frontmost
  changes it. AC-S4 cannot promote a pending path while it lasts, so a
  cold-start `awh live new` on the Suite may outrun its 60 s default
  timeout (AC-S16).

```citations
- id: C1
  claim: The repository already reads and writes Live's gzipped XML with ungzipAlc and gzipAlc.
  source: file:packages/core/src/alc/template.ts
  tier: 1
  quote: export function gzipAlc(xml: string): Buffer {
- id: C2
  claim: Live rejects unknown attributes and crashes on wrong values, so files are edited from a Live-written template.
  source: file:docs/research/alc-live-library.md
  tier: 1
  quote: So: emit exactly what Live 12 emits, never invent elements.
- id: C3
  claim: Open, save and close of a Set are not reachable from the SDK or the Live Object Model.
  source: file:docs/research/live-capability-matrix.md
  tier: 1
  quote: "| Open/save/close Set | Not in SDK; not in LOM | Owner does it |"
- id: C4
  claim: The SDK's Application exposes only song; Song has no save, open or file path; environment exposes the UI language.
  source: file:vendor/ableton-sdk/sdk/package/dist/index.d.mts
  tier: 1
  quote: "declare class Application<Version extends ApiVersion> extends DataModelObject<Version> { static readonly className = \"Application\"; get song(): Song<Version>; }"
  override: vendor/ableton-sdk/ is gitignored (the SDK is not redistributable), so the file exists only in the main checkout; checked by hand against extensions-sdk 1.0.0-beta.1 on 2026-12-01
- id: C5
  claim: Neither installed Live declares an AppleScript dictionary.
  source: file:docs/specs/live-save/research.md
  tier: 1
  quote: Neither installed Live has an AppleScript dictionary
  measured: Info.plist and Contents/Resources of Ableton Live 12 Beta 12.4.25b2 and Ableton Live 12 Suite 12.3.5, macOS 15.5, 2026-12-01
- id: C6
  claim: Apple documents UI scripting through System Events for apps without scripting support, with the app brought to the front first.
  source: https://developer.apple.com/library/archive/documentation/LanguagesUtilities/Conceptual/MacAutomationScriptingGuide/AutomatetheUserInterface.html
  tier: 1
  quote: tell process "Safari" set frontmost to true click menu item "Pin Tab" of menu "Window" of menu bar 1
  retrieved: 2026-12-01
- id: C7
  claim: Process name, bundle ID, menu-bar save through accessibility, and the Project-folder rule, measured on the owner's Mac.
  source: file:docs/specs/live-save/research.md
  tier: 1
  quote: pressing File > Save Live Set that way saved a Set
  measured: Live 12.4.25b2 and 12.3.5, macOS 15.5, 2026-12-01 (live-lifecycle checks)
- id: C8
  claim: System Events' process class has a read-only unix id property.
  source: file:docs/specs/live-save/research.md
  tier: 1
  quote: process class has a read-only `unix id` property
  measured: /System/Library/CoreServices/System Events.app/Contents/Resources/SystemEvents.sdef, macOS 15.5, 2026-12-01
- id: C9
  claim: UI scripting needs accessibility permission, granted by the user per app, and fails with an error until then.
  source: https://developer.apple.com/library/archive/documentation/LanguagesUtilities/Conceptual/MacAutomationScriptingGuide/AutomatetheUserInterface.html
  tier: 1
  quote: For security and privacy reasons, the user must manually enable it on an app-by-app (including script apps) basis.
  retrieved: 2026-12-01
- id: C10
  claim: A third-party app must be granted Accessibility access in Privacy & Security settings.
  source: https://support.apple.com/guide/mac-help/allow-accessibility-apps-to-access-your-mac-mh43185/mac
  tier: 1
  quote: you must specifically grant the app access to your Mac in Privacy & Security settings.
  retrieved: 2026-12-01
- id: C11
  claim: Automating another app needs the user to click Allow in a system dialog; the grants are listed under Automation.
  source: https://support.apple.com/guide/mac-help/allow-apps-to-access-your-mac-automation-mchl108e1718/mac
  tier: 1
  quote: To authorize an app or a website to automate or control other apps on your Mac, click Allow in the dialog.
  retrieved: 2026-12-01
- id: C12
  claim: Live's File menu has Save Live Set, and Save Live Set As and Save a Copy take a new name and location.
  source: https://www.ableton.com/en/live-manual/12/managing-files-and-sets/
  tier: 1
  quote: You can use the Save Live Set As command to save the current Live Set under a different name and/or in a different directory location
  retrieved: 2026-12-01
- id: C13
  claim: A save in place rewrote the Set and moved the old version to Backup, in a Project folder made outside Live.
  source: file:docs/specs/live-save/research.md
  tier: 1
  quote: Live rewrote `A Project/A.als` in place and moved the old copy to
  measured: file timestamps in the live-lifecycle checker's scratch folder, Live 12.4.25b2, macOS 15.5, 2026-12-01
- id: C14
  claim: Live's log has no Set-save line and also logs internal default documents as loaded documents.
  source: file:docs/specs/live-save/research.md
  tier: 1
  quote: Live's log has no line for a Set save, only a preferences save
  measured: ~/Library/Preferences/Ableton/Live 12.4.25b2/Log.txt, 2026-12-01
- id: C15
  claim: Live requires Sets to be saved inside projects.
  source: https://www.ableton.com/en/live-manual/12/managing-files-and-sets/
  tier: 1
  quote: Sets must be saved inside projects, so that Live can keep track of and manage all of the various components of the Live Set
  retrieved: 2026-12-01
- id: C16
  claim: The manual warns against saving into pre-existing Project folders.
  source: https://www.ableton.com/en/live-manual/12/managing-files-and-sets/
  tier: 1
  quote: saving to pre-existing Project folders can cause problems, and should be reserved for special cases.
  retrieved: 2026-12-01
- id: C17
  claim: open -a returns at once, a Set not saved by this Live counts as changed, a quit by name reaches one app, SIGTERM force-quits, and the host serves a stale Set after a restart.
  source: file:docs/specs/live-save/research.md
  tier: 1
  quote: A Set opened from a file this Live did not save counts as changed at once
  measured: Live 12.4.25b2 and 12.3.5, macOS 15.5, 2026-12-01 (live-lifecycle checks)
- id: C18
  claim: The gateway's view of a Set is the LiveBridge interface.
  source: file:packages/core/src/bridge/types.ts
  tier: 1
  quote: export interface LiveBridge {
- id: C20
  claim: Older Lives refuse files saved by newer Lives; newer Lives open older files.
  source: file:docs/research/alc-live-library.md
  tier: 1
  quote: Newer-saved files refuse to open in older Lives
- id: C21
  claim: The .als Creator header and the app's CFBundleShortVersionString carry the same version token.
  source: file:docs/specs/live-save/research.md
  tier: 1
  quote: so the template check compares the last word of `Creator` with the first word of that string
  measured: header of a Set saved by Live 12.4.25b2 and the beta's Info.plist, macOS 15.5, 2026-12-01
- id: C22
  claim: Live 12.4.25b2 saved by a background menu press, saved in place under a hand-made or ancestor Project folder, exposed the Set path as AXDocument and the changed state as AXEdited, and switched or quit without a dialog after a save.
  source: file:docs/specs/live-save/research.md
  tier: 1
  quote: With Finder frontmost, pressing File > Save Live Set by
  measured: Live 12.4.25b2 (M10 to M17), System Events and Finder only (M18), Live 12.3.6 (M19, M20), macOS 15.5, one Mac, 2026-12-02, throwaway Sets of 60 to 250 KB in a temporary folder (live-save checks)
- id: C19
  claim: Live keeps Undo and Crash recovery folders in its preferences folder.
  source: file:docs/specs/live-save/research.md
  tier: 1
  quote: Live keeps `Undo/` and `Crash/` folders with
  measured: ~/Library/Preferences/Ableton/Live 12.4.25b2/, 2026-12-01
```
