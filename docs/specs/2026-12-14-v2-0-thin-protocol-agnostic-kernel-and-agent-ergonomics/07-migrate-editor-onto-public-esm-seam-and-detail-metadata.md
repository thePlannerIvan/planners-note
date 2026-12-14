# 07: Migrate `editor` onto `Planners-note`'s thin public ESM API seam and neutral `detail` metadata

**What to build:** Cut `editor`'s five direct cross-repo internal imports over to `Planners-note`'s single documented thin public ESM API seam, move `"核查方向："` formatting cleanly into `editor` via `Planners-note`'s neutral `detail` field, and align `editor` with v2.0 compact/partial-success receipts and single canonical `--dismiss`.

**Blocked by:** #02 (Decompose oversized backend queue & CLI/worker modules and expose the thin public ESM API seam), #04 (Purify `flag` primitive, single canonical `--dismiss`, minimal `suggest` with fail-fast reject `stale`, partial-success batching & compact receipts)

**Status:** done

- [x] Update `editor`'s proofreading bridge to import exclusively from `Planners-note`'s single documented public ESM API entrypoint, eliminating all five direct internal `scripts/lib/*` imports and internal CLI path reach-ins for programmatic calls.
- [x] Map `editor`'s `l3[].direction` into `Planners-note`'s neutral `detail` field (formatting `editor`'s own domain prefix such as `"核查方向：..."` inside `editor` before pushing, and reading `detail` back cleanly in `editor`'s `summary` / `status` / `verify-list` outputs).
- [x] Adapt `editor`'s `push` command to pass canonical v2.0 suggestion payloads (using programmatic `{ from, to }` offsets where pre-masked against code spans, open `source: "editor"` tag, and `detail`) and consume `pushSuggestions`'s compact / partial-success receipt cleanly (surfacing any unexpected rejection loudly).
- [x] Verify `editor`'s CLI instructions and `SKILL.md` reflect atomic local `wait` (no redundant `tasks --take` in local mode) and single canonical `suggest --dismiss <id>` without touching `planners-proposal`, `planners-bypage`, or `planners-board` (per cross-skill v2.0 reconciliation: `planners-proposal` v2.0 retires its legacy co-creation eval, and `planners-bypage` v2.0 handles retiring `doc-assets/1`).
- [x] Run `editor`'s full proofreading and regression test suite end-to-end against `Planners-note` v2.0 and confirm 100% pass with zero direct imports of internal `Planners-note` modules.
