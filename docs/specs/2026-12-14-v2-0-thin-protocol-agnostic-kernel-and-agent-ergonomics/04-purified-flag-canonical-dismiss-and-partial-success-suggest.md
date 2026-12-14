# 04: Purify `flag` primitive, single canonical `--dismiss`, minimal `suggest` with fail-fast reject `stale`, partial-success batching & compact receipts

**What to build:** Make `suggest` and `存疑标记（flag）` protocol-agnostic and Agent-ergonomic end-to-end: concise canonical input with auto-captured sidecar anchors, fail-fast CLI validation without silent stdin hangs, strict write-time resolution that never writes `stale` to disk, partial-success batching with actionable per-item candidate diagnostics, compact receipts with inline `resolved`, open `source` tags, neutral `detail` metadata, and ONE canonical model-side dismissal path.

**Blocked by:** #03 (Unify sidecar collaboration queue (`queue.json`), atomic wake-and-claim (`wait`), active-only `tasks`, and crash-recovery safety valve)

**Status:** done

- [x] Replace closed `VALID_SOURCES` with open non-empty trimmed string tags (1–64 printable chars, defaulting to `"agent"`), reserving only `'external'` as the kernel's `三路合并` / 2-way comparison conflict marker.
- [x] Replace consumer-specific `verifyHint` with neutral optional string metadata `detail` across suggestion records, `flag_verify` task items, router, and public ESM API; strip hardcoded Chinese `"核查方向："` prefixes from backend task summaries so `领域协议`s format their own labels before pushing.
- [x] Consolidate model-side `存疑标记（flag）` dismissal to ONE canonical path (`suggest <doc.md> --dismiss <flag-id>...` and `{ dismiss: [...] }` in canonical `suggest` JSON / public ESM `dismissFlags` / `pushSuggestions`), retiring inline `{ id, status: "dismissed" }` / `{ id, dismiss: true }` directives and retiring `--dismiss-flags` / `--dismiss` on `tasks --complete` (preserving browser-side interactive `suggest_decide` with `decision: "dismiss"` and `sync` `suggestion_ops`).
- [x] Narrow `suggest` CLI and API input to the single canonical shape:
  - CLI requires at least one of `--file <json>`, `--json-stdin`, or `--dismiss <flag-id>`; when none is provided, fail immediately with `cli_args` (exit code `2`) instead of hanging silently on stdin.
  - Accept `{ suggestions?: [...], dismiss?: [...] }` or a top-level array `[ ... ]` (retiring bare single-object, `{ suggestion: ... }`, and per-item `{ suggestion: ... }` wrappers).
  - Canonical item fields: `{ exact, replacement?, kind?, reason?, detail?, source?, severity?, nth?, prefix?, suffix?, headingPath?, id?, task_id? }` (inferring `kind: "replace"` when `kind` is omitted and `replacement` is a string; rejecting non-null `replacement` on `flag`; rejecting items missing both `kind` and `replacement`; additionally permitting validated `{ from, to }` offsets on programmatic ESM calls for pre-masked positioning).
- [x] Enforce strict deterministic write-time anchor resolution (NO Tier-3 fuzzy guessing and ZERO `stale` written on push):
  - Reject 0-match anchors with `anchor_not_found`, out-of-range `nth` with `anchor_nth_out_of_range`, and multi-match anchors not uniquely disambiguated by `nth` / `prefix` / `suffix` / `headingPath` with `anchor_ambiguous` (returning `match_count` and up to 10 bounded `candidates: [{ nth, line, context }]` with 1-based line numbers).
  - On unique resolution, auto-capture the full `旁路锚定` (`headingPath`, `exact`, `prefix`, `suffix`, `blockHash`, neighbor hashes) so every committed suggestion begins at Tier 1 (`confidence: 1`).
  - Keep 3-tier fuzzy `旁路锚定` and `stale` status strictly intact for **later read-time re-resolution** after subsequent human edits.
- [x] Implement partial-success batching and compact receipts:
  - Inside one document write lock, atomically commit all valid unambiguous suggestions (with idempotent explicit-`id` upsert) and valid `dismiss` IDs without persisting rejected items.
  - Embed inline `resolved: { status: "resolved", from, to, tier: 1, confidence: 1 }` directly inside every item of `added[]` and omit historical `suggestions[]` from the receipt by default.
  - Return `{ ok: true, status: "ok", partial: false, added, dismissed, rejected: [] }` with exit code `0` on full success; `{ ok: false, status: "partial", partial: true, added, dismissed, rejected }` with exit code `3` when at least one item succeeded and at least one failed; and `{ ok: false, status: "rejected", partial: false, added: [], dismissed: [], rejected }` with exit code `1` (zero disk write) when all items failed.
- [x] Verify all canonical inputs, fail-fast missing flags, partial-success diagnostics, exit codes (`0`/`1`/`2`/`3`), inline `resolved`, omitted history, open `source`, neutral `detail`, single `--dismiss` (and rejection of retired dismissal dialects), and post-edit Tier-3/`stale` preservation through CLI, public ESM API, queue, and contract-sync tests.
