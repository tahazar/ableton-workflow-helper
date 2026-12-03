# Handoff: live-lifecycle Mac checks

- Written: 2026-12-01, by the cloud session that wrote the spec
- For: a Claude Code session on the owner's Mac, in
  `~/Workspaces/ableton-workflow-helper`
- Branch: `claude/zealous-albattani-979ual` (draft PR #35). Pull it
  first; other sessions may push to it, so pull again before pushing.

## Where things stand

The owner wants to drive Live from the CLI without touching its GUI, up to
unattended batches where an LLM builds song-starter Sets for review. The
first feature is `awh live up | status | down`.

- `requirements.md`: 12 acceptance criteria plus one deferred, status
  **draft**. The owner approves them by changing the status to
  `approved`. Do not approve them on the owner's behalf.
- `research.md`: reuse list, Node process facts, SDK beta status as of
  2026-12-01, and four unverified facts about Live (U1 to U4). Each is
  backed by a citation (C12 to C15) that is still `status: unverified`.
  U5 is settled: Ableton documents no `Options.txt` option that
  suppresses dialogs.
- Nothing is implemented yet. Design comes after approval and these
  checks.

The cloud session could not do this part: it cannot reach Live, the
owner's Chrome or Centercode, and the Mac's Remote Control folder was not
offered to cloud sessions.

## Tasks, in order

Use a throwaway Set for everything. Never run these against a Set with
real work in it, and save nothing over the owner's projects.

1. **SDK version.** Download the latest Extensions SDK from Centercode
   (owner's login), put it under `vendor/ableton-sdk/`, run `pnpm
   setup:sdk`, and record whether `EXTENSIONS_API_VERSIONS` lists anything
   above `1.0.0`. If it does, diff the new `.d.ts` against
   `packages/extension/types/ableton-sdk-shim.d.ts` and list what is new.
   Note the Live beta in use (12.4.x or 13.0bN) and the app's exact path.
2. **U1: does `extensions-cli run` start Live?** With Live quit, run
   `pnpm build:extension`, then `extensions-cli run` from
   `packages/extension`. Record whether Live launches, what the CLI
   prints, and whether `awh ping` answers. Then repeat with Live already
   open.
3. **U2: what happens when Live quits?** With `extensions-cli run`
   connected, quit Live normally. Record whether the CLI exits (and its
   exit code) or keeps running. Start Live again and record whether
   `awh ping` recovers without restarting the CLI.
4. **U3: process name and `open -a`.** With Live running, record
   `pgrep -lf Ableton` (or `ps -axo pid,comm | grep -i ableton`). Then
   open throwaway Set A with `open -a "<app path>" A.als`, make an edit,
   and run `open -a "<app path>" B.als`. Record whether Live asks to save
   A, switches silently, or does nothing.
5. **U4: quitting through AppleScript.** With an edited throwaway Set,
   run `osascript -e 'quit app "<app name>"'`. Record whether the
   save-changes dialog appears and what `osascript` returns. Repeat with
   an unedited Set and record whether Live quits without a dialog.
6. **Packaged `.ablx` retry.** The beta notes say installing an extension
   now shows a confirmation dialog (12.4.5b4 and 12.4.15b1), and the
   failed attempt in `docs/dev-loop.md` (M0 checklist) predates that.
   Package with `extensions-cli package . -o awh-extension.ablx`, install
   it through Settings → Extensions, confirm the dialog, restart Live,
   and record whether `awh ping` answers. A working packaged install lets
   `awh live up` skip `extensions-cli run`.

## Recording results

- For each of U1 to U4 in `research.md`: replace the "Unverified" bullet
  with what was observed, and turn its citation into a measurement: keep
  the `id` and `claim`, drop `status: unverified`, and say in the bullet
  which Live version and date it was observed on. Keep the citations
  block passing: `python3 .groundwork/bin/check_citations.py
  docs/specs/live-lifecycle/research.md`.
- SDK version and packaged-install results go in `research.md` under
  "SDK and beta status" and, for the `.ablx`, in the M0 checklist in
  `docs/dev-loop.md`.
- If a result contradicts an acceptance criterion (for example, AC-7
  assumes a normal quit can wait on a dialog), say so in `research.md`
  and flag it to the owner. Do not edit the criteria.

## Rules for this branch (from `CLAUDE.md`)

- One logical change per commit, conventional-commit subject, authored as
  the owner (`Taha Zar`, the address in the existing history), with no AI
  attribution or co-author trailers, in commits or in the PR.
- Nothing non-redistributable gets committed: no SDK files, no Ableton
  docs, no `.ablx`. `vendor/ableton-sdk/` stays untracked.
- Run the checks in `CLAUDE.md` before each commit (docs-only commits
  still need `pnpm fmt:check` and the citation check).
- Push to `claude/zealous-albattani-979ual` only.

## After this

When the owner has approved the requirements and U1 to U4 are answered,
the next stage is `design.md` in this folder: how `up` orders its steps
(from U1), how `down` asks Live to quit (U4), where the state file lives
(`readStateFile`), and the fake executables the tests put on `PATH`
in place of `open`, `extensions-cli` and Live.
