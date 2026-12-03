# Tasks: save and new Set (`awh live save | new`, `down --save`)

One task per session. Each task is small enough to review in one sitting
and names the criteria it moves toward passing. Implementation starts
from the lifecycle code (`packages/cli/src/live/`), so it waits for that
work to reach `main` or branches from it.

- [ ] 1. Measure on the Mac, with the owner's go-ahead: the `osascript`
      stderr and number for a missing Accessibility grant with
      Automation allowed, and whether a supervisor's System Events
      reads still work after the shell that started it closes. Record
      both in `research.md` (U2) and fix the classifier rule in
      `design.md` if the text differs. (AC-S19)
- [ ] 2. Fakes: `osascript` dispatch on `-- awh:<op>` with the UI modes,
      the forbidden-keystroke log, the `open` Set switch (with `-g`),
      the cold-start `live-ui.json`, an `Info.plist` with
      `CFBundleShortVersionString` in the fake app, and a fake
      `plutil`. (AC-S2, test support)
- [ ] 3. Acceptance tests for every criterion against those fakes,
      reviewed before any code; they fail for the missing commands.
      (all)
- [ ] 4. `live/ui.ts`: the four calls, error classification and the
      press allowlist, with unit tests. (AC-S2, AC-S6, AC-S6a, AC-S18,
      AC-S19)
- [ ] 5. `live/set-file.ts`: Project folder walk, file checks, save
      confirmation, `Creator` read, destination checks, template copy
      and rollback, with unit tests on real temporary folders,
      including `0444`, `0555` and `chflags uchg` templates.
      (AC-S8, AC-S12 step 3, AC-S13, AC-S15)
- [ ] 6. `liveVersion` in `live-app.ts`, with the `ctime` rule. (AC-S13)
- [ ] 7. Run record fields, `isRunRecord`, `sameFile`, `pruneSetPaths`,
      start row 5 carrying the paths over for the same Live, `coldSet`,
      and the pending path recorded by rows 25 and 23. (AC-S4, AC-S16)
- [ ] 8. Supervisor queue with per-request deadlines, serialised
      record writes, host lock, write hold with release on every
      failure path, and `busy` values, with `up` and `down` moved onto
      the queue and the lifecycle tests unchanged. (AC-S6, AC-S1,
      AC-S17)
- [ ] 9. Pending-path watcher and `up --set` warnings. (AC-S4, AC-S5,
      AC-S18)
- [ ] 10. `live/set-ops.ts` `saveSet` and the `save` op, client and
      command. (AC-S1, AC-S3, AC-S6a, AC-S7 to AC-S11)
- [ ] 11. `down --save`: `saveBeforeDown`, `unchangedCheck`, client
      messages without a supervisor. (AC-S11a, AC-S17)
- [ ] 12. `newSet` and the `new` op, client and command, cold start
      included. (AC-S12 to AC-S16)
- [ ] 13. The `awh` skill's Typical Flows entry for the run in the
      requirements' "Goal", and the end-to-end tests: that run, a
      gateway write during `new` and `down --save`, and a window that
      shows the new Set only after `new` timed out. (definition of
      done)
- [ ] 14. Manual check on the Mac with the owner's go-ahead: the run in
      "Goal" on the beta with throwaway Sets, recorded in the lifecycle
      handoff's style. (all)
