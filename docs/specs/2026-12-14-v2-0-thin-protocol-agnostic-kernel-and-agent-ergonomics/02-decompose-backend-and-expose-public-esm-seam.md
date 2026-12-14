# 02: Decompose oversized backend queue & CLI/worker modules and expose the thin public ESM API seam

**What to build:** Prefactor `Planners-note`'s oversized backend queue and CLI/surface/worker monoliths along clean domain boundaries and expose a single, thin, documented public ESM programmatic API seam so downstream v2.0 slices land cleanly and external `领域协议`s (starting with `editor`) never reach into private internals.

**Blocked by:** #01 (Evict `validate-assets` / `doc-assets/1` and purge legacy history, `heartbeat`, `--ttl`, `cmdk`, and 250 ms polling)

**Status:** done

- [x] Decompose the monolithic sidecar queue module into three cohesive domain modules with clean interfaces and zero circular dependencies:
  1. **Document Sync & Baseline Store**: document snapshot opening, CAS baseline ring, `head.json`, block-level `三路合并` (`baseline_missing`, `compare`, `force`), and `版本历史` restoration.
  2. **Suggestions Store**: `审阅队列` persistence, read-time 3-tier `旁路锚定` re-resolution, push/dismiss, single decision, and accept-all.
  3. **Collaboration Queue**: `批注` and task lifecycle, tiered in-flight note locking, task pickup/claim/completion, and `存疑标记（flag）` dispatch.
- [x] Decompose the monolithic CLI/surface/worker entry into four cohesive modules:
  1. **Surface Builder & Containment Validator**: hash-skipped DSH `index.html` rendering, `binding.json`, `review-surface.json`, and `project_root` containment validation.
  2. **Command & `worker_stdio` Transport Adapter**: `--command-json` and persistent NDJSON `--worker-stdio` loop with external file watch.
  3. **Thin Public Programmatic ESM API Facade**: a single documented top-level ESM entrypoint exporting ONLY high-level domain operations (`parseDocument`, `maskInlineCodeSpans`, `captureAnchor`, `resolveAnchor`, `pushSuggestions`, `listSuggestions`, `dismissFlags`, `listTasks`, `takeNextTask`, `claimTask`, `completeTask`, `resolveAmbientSession`, `buildSurface`, `startServer`, `waitForTask` — extensible cleanly with `releaseTask`/`cancelTask` in #03).
  4. **Lean CLI Dispatcher & Help Formatter**: subcommand parsing and stdout/stderr exit handling delegating cleanly to the modules above.
- [x] Guarantee `pushSuggestions` and `buildSurface` enforce their own post-write artifact integrity and pure disk `.md` invariance internally so programmatic callers do not need to import internal I/O helpers.
- [x] Verify 100% behavioral parity between the thin public ESM API seam and CLI subprocess invocations via dedicated public-seam tests, and verify all existing `Planners-note` unit, router/security, CLI/worker, contract-sync, and property-based suites stay 100% green with zero regression to core persistence or security invariants.
