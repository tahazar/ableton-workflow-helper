# Requirements: Live lifecycle (`awh live up | status | down`)

- Status: draft, 2026-12-01 (needs owner approval before design)
- Research: `research.md` in this folder

## Goal

Bring Live and the AWH gateway up, check them, and take them down from a
terminal, so nobody has to touch Live's GUI to start a working session. A
script or an LLM agent can then run `awh live up`, do its work, and run
`awh live down`, and a person can do the same over SSH.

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

macOS, Live 12 Suite beta with Developer Mode on, the gateway extension run
through `extensions-cli run` (the only activation path verified so far;
`docs/dev-loop.md`, M0 checklist), and the AWH Remote device optional.

## Acceptance criteria

- **AC-1** When Live is not running and the owner runs `awh live up --set
  <file.als>`, the system shall open that Set in Live, start the gateway
  extension, wait until `GET /ping` on the gateway answers with the SDK
  bridge, print one line per component (Live, gateway, AWH Remote), and
  exit 0.
- **AC-2** When Live is running and the gateway already answers, `awh live
  up` shall start nothing new, report each component as already up, and
  exit 0.
- **AC-3** When the gateway does not answer within the timeout (default 60
  s, set with `--timeout <seconds>`), `awh live up` shall exit non-zero,
  name the component that did not come up, point at the log to read
  (`ExtensionHost.txt` for the gateway), and stop the processes it started
  in that call.
- **AC-4** When `--require-remote` is given, `awh live up` shall also wait
  for the AWH Remote device to answer `/awh/ping`, and fail as in AC-3 if it
  does not. Without the flag, a silent Remote device is reported as absent
  and is not an error.
- **AC-5** `awh live status` shall report, for each component, whether it is
  up, with the gateway's bridge kind and the Remote device's version when
  they answer, in text or in `--json`. It shall exit 0 when the gateway
  answers and non-zero when it does not.
- **AC-6** `awh live status` shall work on any platform and against any
  gateway port (`--port`), so a machine that reaches the Mac through a
  forwarded port can check it.
- **AC-7** `awh live down` shall stop the extension host that `awh live up`
  started and ask Live to quit normally. It shall never discard unsaved
  work on its own: when Live is still running after the timeout, it shall
  exit non-zero and say that Live is probably waiting on a dialog.
- **AC-8** `awh live down --force` shall end Live without waiting on any
  dialog, and its help text shall say that unsaved changes are lost.
- **AC-9** When the Live application cannot be found (no `--live <app>`, no
  `AWH_LIVE_APP`, and no install at the default path), `awh live up` shall
  fail before starting anything and name every path it checked and the flag
  and variable that set it.
- **AC-10** When `extensions-cli` cannot be found, `awh live up` shall fail
  before starting anything and say how to install it (`pnpm setup:sdk`).
- **AC-11** On a platform other than macOS, `awh live up` and `awh live
  down` shall fail with a message that names the supported platform, and
  start or stop nothing.
- **AC-12** When the file that records what `awh live up` started is
  corrupt, `awh live down` and `awh live status` shall warn, name the file,
  and carry on as if nothing was recorded.
- **AC-13** (deferred) When Live shows a dialog at start-up, `awh live up`
  shall say so instead of timing out silently. Detecting a dialog needs the
  research in "Where this fits", item 4.

## Definition of done

The repository's rules for a new `awh` command (`.groundwork/project-rules.md`,
rule 9): a Typical Flows entry in the `awh` skill, a negative-control test
for each command, and an answer for the occupied-but-empty case (Live
running with no gateway: AC-2 starts the gateway only).

## Not in scope

Saving or creating Sets, templates, batches, dismissing dialogs, Windows, and
the packaged `.ablx` activation path. Each is listed above or in
`docs/dev-loop.md`.

## Open questions (owner checks on the Mac)

See `research.md`, "Unverified". Each answer may change the design but not
these criteria.
