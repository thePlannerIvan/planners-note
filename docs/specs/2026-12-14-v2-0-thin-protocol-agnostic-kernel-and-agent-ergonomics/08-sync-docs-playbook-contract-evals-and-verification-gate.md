# 08: Sync `Planners-note` docs, playbook, runtime contract, evals & cross-skill verification gate

**What to build:** Bring `Planners-note`'s agent playbook, runtime contract, backend manifest, README, evals, contract-sync gate, full test suites (including seeded property-based tests), and library validation gate into 100% synchronized v2.0 completion, and refresh the library test-count baseline after retiring obsolete legacy tests.

**Blocked by:** #05 (Eliminate 4-layer DSH Mermaid leakage via lazy read-only command-channel loading and real DSH WebView E2E), #06 (Decompose frontend controller, rename `#reviewMicroBar`, purify `flag` UI copy & add locked-task recovery UI), #07 (Migrate `editor` onto `Planners-note`'s thin public ESM API seam and neutral `detail` metadata)

**Status:** done

- [x] Rewrite `Planners-note`'s `SKILL.md` applying `writing-for-agents` concise positive discipline:
  - Zero references to `validate-assets`, `doc-assets/1`, `--mermaid`, `mermaid_upgraded`, `review_open` Mermaid reload rituals, `heartbeat`, `--ttl`, `cmdk`, or `editor`-specific web/primary-source fact-verification policy.
  - Document atomic local `wait` wake-and-claim (removing the redundant `tasks --take` round-trip in local mode while retaining `--take` for DSH wakeups), same-session `claimed` resumption, and `--release` / `--cancel` crash recovery.
  - Document minimal canonical `suggest` (`--file` / `--json-stdin` / `--dismiss`), partial-success retry using `rejected[]` candidate diagnostics, compact receipts with inline `resolved`, single canonical `--dismiss`, and active-only `tasks` (`--all` for history).
- [x] Synchronize `contracts/planners-note.md`, `review-backend.json`, `README.md`, and `evals/evals.json` as the single v2.0 source of truth (including `queue.json` `planners-note-queue/2`, `mermaid_bundle` in `read_only_commands.values`, `task_release` / `task_cancel`, the thin public ESM API seam, and the updated CLI/HTTP/SSE route tables).
- [x] Update the bidirectional contract-sync `门禁（Gate）` test to enforce every v2.0 invariant and explicitly guard against regression of retired symbols (`validate-assets`, `doc-assets/1`, `heartbeat`, `--ttl`, `--mermaid`, `mermaid_inlined`, `mermaid_upgraded`, `verifyHint`, `cmdk`, `#reviewDock`, `notes.json`/`tasks.json`).
- [x] Run the complete `Planners-note` verification suite (unit, queue/merge/history, lease/wait, router/security, contract-sync, browser E2E, and seeded property-based tests) plus `editor`'s full test suite and confirm 100% pass.
- [x] Run library-wide validation (`validate_library.py --source-only --json`) confirming `ok: true` and `0` hard errors across the full library (public hygiene, secrets, watermarks, adapters, docs, test counts); `_maintenance/test-count-baseline.json` has been refreshed at wave-close (`planners-note: 20/214/218`, `editor: 2/62/49`), while runtime skill sync and public GitHub push remain deferred until explicit user approval.
