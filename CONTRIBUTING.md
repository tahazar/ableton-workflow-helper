# Contributing

A personal project; issues and PRs are welcome. A few things matter more
here than in a typical repo.

## The Ableton Extensions SDK is not in this repo

The gateway extension builds against the [Ableton Extensions
SDK](https://ableton.github.io/extensions-sdk/), which ships with Live 12
Suite (currently beta) and is not redistributable. Obtain it from Ableton,
extract it to `vendor/ableton-sdk/`, and never commit it. The `.gitignore`
enforces this, and PRs that include SDK files, Ableton documentation, or the
Live manual will be closed. The same applies to audio from third-party
datasets: measurement records (derived JSON) are fine, source audio is not.

The SDK is beta software and its behavior changes between drops. Known
limitations and bugs are tracked in `docs/sdk-feedback.md`; add new ones
there with a minimal reproduction.

## Development without Live

Almost everything is developed and tested against `awh serve-fake` (an
in-memory Live Set), with no Live installation:

```sh
pnpm install && pnpm build && pnpm test        # Node suites
pnpm lint                                      # oxlint
python3 -m venv .venv && .venv/bin/pip install -e 'analysis[dev]'
.venv/bin/python -m pytest analysis            # Python suite
```

Both suites must pass. CI (`.github/workflows/ci.yml`) runs both on every
pull request. `pnpm coverage` and `pytest --cov` (from `analysis/`) print
coverage tables. Changes that touch real-Live behavior get an entry in
the relevant validation checklist in `docs/dev-loop.md`, to be checked off
in Live.

Integration tests are named as such. CLI tests whose `describe` starts
with `integ:` run the analysis engine through `AWH_PYTHON` or the `.venv`
above, and skip with a printed reason when neither exists; CI sets
`AWH_REQUIRE_INTEG=1`, which turns a missing Python into a failure. They
also skip until `pnpm build` has produced the CLI. Python tests marked
`integ` need basic-pitch and skip with a reason without it; CI deselects
them with `-m "not integ"`.

## House rules

Summary of `docs/lessons-learned.md`, which is binding:

- Every new CLI command needs a Typical Flows entry in the `awh` skill.
  `packages/core/test/skill-flows.test.ts` enforces this.
- Detectors and analyzers ship with a negative-control test (a case that
  must not trigger), not only happy paths.
- Zero items is a state, not an error. Destructive commands must refuse
  filters that degenerate to match-everything.
- Built-in generator styles are locked: refactors must produce byte-identical
  output, proven by the frozen-copy regression tests. New behavior ships as
  data (knowledge-entry specs), not edits to the built-ins.
- Raw SDK parameter values are unmapped. Anything claiming a display value
  (dB, ms, a ratio) must cite an observed raw↔display pair recorded in
  a knowledge entry or say it is unverified.

## Knowledge base entries

Knowledge entries are private and live outside this repository (the CLI
reads them from `$AWH_KB_ROOT`), so don't add them here. They follow
`docs/knowledge-format.md`: tier discipline
(`verified` means checked against a real device or measurement, `sourced`
requires citations you read, `draft` is anything constructed), no invented
sources, and executable blocks must parse. Run the relevant command against
`awh serve-fake` before submitting. Regenerate the index with
`awh kb index`; don't edit `INDEX.md` by hand.

## Licensing

MIT for everything in this repo. No GPL or AGPL dependencies in the
dependency tree (LGPL transitive dependencies are tolerated but must be
flagged in `analysis/README.md`). Data mined from external datasets keeps
its attribution embedded in the measurement records.
