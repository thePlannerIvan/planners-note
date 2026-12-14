# Planners-note v2.0 Spec: Thin Protocol-Agnostic Kernel, Lazy Command-Channel Mermaid, Agent Ergonomics, and Unified Queue Store

- **Status**: ready-for-agent
- **Related Glossary**: [GLOSSARY.md](../../GLOSSARY.md)
- **Related ADRs**: [ADR-0001](../adr/0001-pure-markdown-sidecar-anchoring-and-dirty-block-codec.md), [ADR-0002](../adr/0002-protocol-agnostic-kernel-dual-host-and-lease-presence-split.md), [ADR-0003](../adr/0003-wysiwyg-click-to-pick-revisions-and-note-lifecycle.md), [ADR-0004](../adr/0004-thin-protocol-agnostic-kernel-and-agent-ergonomics.md)

---

## Problem Statement

1. **Downstream handoff manifest validation (`validate-assets` / `doc-assets/1`) bloats the general-purpose Markdown editor**: `Planners-note` carries a dedicated `validate-assets` CLI subcommand and `doc-assets/1` manifest validator—including obsolete `anchors: []` and `replaced_from_sha256` lineage checks—even though `doc-assets/1` is an upstream/downstream deck-handoff contract already independently validated by `planners-bypage` and `planners-board`.
2. **Consumer-specific `editor` semantics leak into the protocol-agnostic kernel while `editor` reaches into five private modules**: The `flag` primitive hardcodes Chinese `"核查方向："` prompt/UI strings, an `editor`-specific `verifyHint` field, a closed `VALID_SOURCES` enum (`agent | cmdk | editor | protocol | external`), four overlapping flag-dismissal dialects across `suggest` and `tasks`, and web/primary-source fact-verification instructions inside `Planners-note`'s own playbook. Simultaneously, because `Planners-note` exposes no stable public programmatic API seam, `editor` (and proposal integration evals) directly import internal library modules across repository boundaries.
3. **DSH Mermaid rendering leaks across four architectural layers**: To avoid unconditionally inlining a ~3.5 MiB Mermaid engine into plain-text DSH surfaces, `Planners-note` added Mermaid fence scanning to the pure block scanner, `mermaid_inlined` state to surface bindings, HTML-rebuilding side effects and `mermaid_upgraded: true` receipts to `suggest`, a `--mermaid` CLI flag, and manual `review_open` reload rituals to agent instructions—yet a human typing `/mermaid` in a plain DSH document still hits a dead "reload page" fallback.
4. **Agent collaboration primitives (`wait`, `tasks`, `suggest`) create avoidable round-trips, silent hangs, races, and noisy receipts**:
   - Local `wait` only acknowledges (`acked_by_waiter`) without claiming, forcing a redundant `tasks --take` round-trip and leaving a window where user edits can race against the waking agent.
   - `suggest` accepts five overlapping input wrappers, silently hangs reading stdin when neither a file nor an explicit stdin flag is supplied, writes unresolvable or ambiguous anchors to disk as `stale` instead of failing fast, omits inline `resolved` status from `added[]` items, and dumps the entire historical `suggestions[]` array on every push.
   - `tasks` returns full completed/cancelled history by default, wasting context tokens on long collaborative documents.
5. **Legacy sidecar compatibility shims, contradictory retired routes, split queue files, and oversized God modules weigh down maintenance**: Nearly 240 lines of three-generation legacy history migrations, retired `heartbeat` routing (`mutating: true` in the router while listed in `read_only_commands` in the backend manifest), `lease_expires_at: null`, `--ttl`, `cmdk` remnants, dead `block.type === 'image'` checks, glossary-violating `#reviewDock` / `.review-dock` selectors, and a 250 ms `setInterval` presence poller remain active. Meanwhile, splitting `notes` and `tasks` across two sidecar files requires ~180 lines of cross-file foreign-key locking and cancellation choreography inside a ~1,400-line queue module alongside an ~890-line CLI/worker entry and a ~2,270-line frontend controller.

---

## Solution

Deliver a coordinated v2.0 architecture cleanup grounded in **Thin Core, Rich Data** and **Agent-First Ergonomics** (per `ADR-0004`) while preserving 100% of `Planners-note`'s pure-Markdown, dirty-block lossless writeback, CAS/3-way-merge, and dual-host security invariants:

1. **Evict `validate-assets` & `doc-assets/1` Handoff Protocol**: Remove `validate-assets` and all `doc-assets/1` manifest checks from `Planners-note` while preserving its own safe image upload, magic-byte validation, document-directory path/symlink containment `Guard`, and SVG-sandboxed serving; coordinate removing the opportunistic `validate-assets` probe in `planners-board` and `planners-bypage` eval assertions.
2. **Purify `flag` & Expose a Thin Public Programmatic ESM Seam**: Keep `flag` as a protocol-agnostic non-replacement inline highlight + checkbox dispatch primitive with ONE canonical dismissal path (`suggest --dismiss` / `{ dismiss }` on the model side; `suggest_decide` on interactive browser actions), generalize `verifyHint` into neutral optional `detail` metadata with zero hardcoded `"核查方向："` copy, replace closed `VALID_SOURCES` with open non-empty string tags (reserving only `'external'` for 3-way merge conflicts), strip fact-verification policy from `Planners-note`'s playbook, and expose a thin, stable public ESM entrypoint so `editor` and cross-skill evals never import private internals.
3. **Replace 4-Layer DSH Mermaid Leakage with Lazy Command-Channel Loading**: Delete Mermaid detection from the pure block scanner, delete `mermaid_inlined` binding state, delete `suggest` surface-rebuild side effects and `mermaid_upgraded: true`, delete `--mermaid`, and delete Agent reload rituals. Keep DSH `index.html` lightweight by default and lazily fetch the Mermaid bundle on demand via a read-only command route (encoded cleanly under the host command runner's 4 MiB output cap) executed through a `blob:` URL—working identically whether the human types `/mermaid` or an Agent pushes a Mermaid suggestion—verified in real DSH sidebar E2E, with a clean always-inlined DSH fallback if host CSP blocks `blob:` script execution.
4. **Upgrade Agent Ergonomics on `wait`, `tasks`, and `suggest`**:
   - **Atomic Wake-and-Claim (`wait`) + Crash Recovery**: Local `wait` atomically transitions the waking task `pending → claimed`, eliminating `tasks --take` and the pending-to-claimed edit race; same-session resumption immediately surfaces an unfinished `claimed` task owned by that session, and both CLI (`--release` / `--cancel`) and the UI expose an explicit safety valve if an Agent session dies mid-flight.
   - **Canonical Minimal `suggest`, Fail-Fast Reject `stale` & Partial-Success Batching**: Require explicit input (`--file`, `--json-stdin`, or `--dismiss`), accept concise `{ exact, replacement?, reason?, detail?, kind?, nth?, prefix?, suffix?, headingPath? }` with automatic full sidecar anchor capture, never write unresolvable or ambiguous anchors to disk as `stale`, and commit all valid unambiguous items atomically while rejecting only failed items with line numbers, match counts, candidate context, and a distinct partial-success status/exit code.
   - **Compact Receipts & Active-Only `tasks`**: Embed inline `resolved` inside every item of `suggest`'s `added[]` receipt, omit historical `suggestions[]` by default, and return only active (`pending` / `claimed`) items from `tasks` unless `--all` or `--status` is specified.
5. **Purge Legacy Sidecar Baggage, Unify the Collaboration Queue Store & Decompose God Modules**: Delete 3-generation legacy history migrations, retired `heartbeat` / `renewLease`, `lease_expires_at`, `--ttl`, `cmdk` remnants, dead `block.type === 'image'` checks, `#reviewDock` / `.review-dock` selectors, and the 250 ms presence polling interval; merge `notes` and `tasks` into one atomic sidecar collaboration queue store; and decompose the monolithic queue, CLI/worker, and frontend controller modules along clean domain seams without changing any core persistence or security invariant.

---

## User Stories

### A. Evicting `validate-assets` / `doc-assets/1` & Preserving Image Upload Guard

1. As a maintainer of `Planners-note`, I want `validate-assets` and all `doc-assets/1` manifest validation logic (including obsolete `anchors: []` and `replaced_from_sha256` checks) completely removed from `Planners-note`, so that the editor stays strictly scoped to pure Markdown human-agent collaboration.
2. As an author pasting or dragging PNG, JPEG, GIF, WebP, AVIF, or SVG images into a document, I want magic-byte verification, zero-prompt relative saving into the document's `assets/` folder, existing-file reuse inside the document directory, path/symlink escape rejection (`403` / `asset_forbidden`), and SVG sandboxed serving (`sandbox; script-src 'none'`) preserved intact, so that local editing safety never regresses.
3. As a user importing a `by-page.md` bundle into `planners-board`, I want `planners-board` intake to run its own standalone `doc-assets/1` validator directly without opportunistically probing `planners-note validate-assets`, so that removing `validate-assets` breaks zero downstream workflows.
4. As a maintainer running `planners-bypage` documentation evals, I want `doc-assets/1` verification asserted solely through `planners-bypage`'s own checker rather than invoking `planners-note validate-assets`, so that each skill owns its own gate cleanly.

### B. Purifying `flag` Primitive, Canonical Dismissal & Thin Programmatic ESM Seam

5. As an author using `Planners-note` with any `Domain Protocol` (proposal, copy editing, legal review, or general writing), I want `存疑标记（flag）` to work as a neutral inline non-replacement highlight that I can check and dispatch back to the conversation for follow-up—without hardcoded `editor`-specific `"核查方向："` prefixes or fact-checking wording baked into the editor kernel or UI.
6. As a `Domain Protocol` author pushing suggestions or flags from my own workflow (such as `editor`, `legal-review`, or `fact-check`), I want `source` to accept any non-empty trimmed string tag (with only `'external'` reserved by the kernel for 3-way merge conflicts) and optional secondary text to live in a neutral `detail` field, so that I can attach my own provenance labels and domain-formatted hints without editing `Planners-note`.
7. As an agent dismissing resolved `flag` items, I want one single unambiguous dismissal path (`suggest <doc.md> --dismiss <id>...` or `{ dismiss: [...] }` in canonical `suggest` payloads) with inline `{ status: "dismissed" }` / `{ dismiss: true }` directives and `tasks --complete --dismiss-flags` / `--dismiss` retired, so that I never have to guess between four overlapping dismissal dialects.
8. As an author clicking dismiss on a `flag` directly in the editor UI, I want interactive browser dismissal to continue working seamlessly through the single browser suggestion-decision route (`suggest_decide`), so that manual review remains effortless.
9. As a maintainer of `editor` (or another sibling Node skill integrating with `Planners-note`), I want a single thin, documented public ESM API entrypoint exposing pure Markdown parsing/masking, suggestion pushing/listing/dismissal, queue/task operations, surface building, session resolution, and local server/waiter lifecycle, so that `editor` stops importing five private internal modules and never breaks when `Planners-note` refactors its internals.
10. As a user reading `Planners-note`'s skill instructions, I want web-search and primary-source fact-verification policy completely absent from `Planners-note`'s playbook and owned exclusively by external `Domain Protocol`s (`editor`, `planners-fact-check`), so that the editor kernel remains 100% protocol-agnostic.

### C. Eliminating 4-Layer DSH Mermaid Leakage via Lazy Command-Channel Loading

11. As a user opening a plain-text Markdown document in the DSH sidebar, I want the generated surface `index.html` to remain lightweight (without inlining the ~3.5 MiB Mermaid engine) and open instantly, while typing `/mermaid` or pasting a Mermaid fence renders the diagram automatically on the first occurrence without ever showing a "reload page" error or requiring a `--mermaid` flag.
12. As an agent pushing a `replace` suggestion containing a Mermaid diagram to a document already open in the DSH sidebar, I want the Mermaid diagram preview inside the inline suggestion to load and render automatically via the read-only command channel—without `suggest` rebuilding `index.html`, emitting `mermaid_upgraded: true`, or forcing me to invoke a manual `review_open` reload ritual.
13. As a maintainer of `Planners-note` and the shared pure block scanner, I want Mermaid fence detection removed from the block scanner, `mermaid_inlined` removed from surface bindings, and `<meta name="planners-note-mermaid">` removed from HTML generation, so that diagram rendering is purely a frontend lazy-loading concern rather than a four-layer backend protocol.
14. As a host integrator running `Planners-note` inside DSH's `worker_stdio` runner (which enforces a 4 MiB stdout line limit) and Electron/WebView sandbox, I want the read-only Mermaid bundle command response to stay comfortably under the output limit (via compression or safe chunking), work even in read-only host states without a write lease, and be verified in a real DSH sidebar E2E check—falling back cleanly to always-inlined DSH HTML if host CSP blocks `blob:` script execution without ever reintroducing the four-layer protocol.

### D. Agent Ergonomics: Atomic `wait`, Minimal Partial-Success `suggest`, Compact Receipts & Active `tasks`

15. As an agent collaborating in local browser mode, I want `wait <doc.md> --session <id>` to atomically claim the waking task (`pending → claimed`) inside the document write lock and return the claimed task directly in its wakeup receipt, so that I skip the redundant `tasks --take` round-trip and linked user notes lock instantaneously with zero edit race.
16. As an agent whose local session crashed or restarted while a task was already `claimed`, I want same-session resumption (`wait --session <same-id>` and default `tasks`) to surface my unfinished `claimed` task immediately instead of hanging forever waiting for a second wakeup, so that recovery after crashes is seamless.
17. As a human author whose collaborating Agent session died permanently mid-flight leaving my notes locked as "处理中" (`claimed`), I want an explicit safety-valve control in the UI (and matching `tasks --release <id>` / `tasks --cancel <id>` commands in the CLI) to unlock the task back to `pending` or cancel it back to `draft` notes without losing my text, so that a dead Agent can never permanently lock me out of my own document.
18. As an agent collaborating in DSH sidebar mode (where the host wakes the conversation directly), I want `tasks <doc|surface> --take` and `--claim <id>` to remain available for claiming pending tasks cleanly, while `tasks <doc|surface>` lists only active (`pending` / `claimed`) tasks by default (requiring `--all` or `--status` for completed/cancelled history), so that my context window stays focused on live work.
19. As an agent pushing inline revisions or flags via `suggest`, I want to supply a concise canonical payload (`{ exact, replacement?, reason?, detail?, kind?, nth?, prefix?, suffix?, headingPath? }`) and have `Planners-note` auto-capture the full sidecar anchor (`headingPath`, `prefix`, `suffix`, `blockHash`, neighbor hashes) on write, so that I do not have to hand-assemble fragile multi-field anchor envelopes or navigate five overlapping input shapes.
20. As an agent accidentally invoking `suggest <doc.md>` without `--file`, `--json-stdin`, or `--dismiss`, I want the CLI to fail immediately with a clear usage error (`cli_args`, exit code 2) rather than hanging indefinitely waiting on stdin.
21. As an agent submitting a batch of 15 suggestions where 14 match uniquely and 1 either cannot be found or matches multiple places ambiguously, I want `suggest` to atomically commit the 14 valid suggestions, reject ONLY the 1 failed item without writing any `stale` entry to disk, return per-item structured diagnostics (error code, line numbers, match count, and candidate context snippets) alongside a distinct partial-success status (`partial: true`, non-zero exit code), so that I retry only the single failed item with `nth` or `prefix`/`suffix`.
22. As an agent reading a `suggest` receipt, I want every entry in `added[]` to include its inline `resolved` status and character range directly and historical `suggestions[]` to be omitted by default, so that receipts stay compact and immediately verifiable without a second read.
23. As a human author who later edits a paragraph after an Agent already placed a valid suggestion there, I want the 3-tier fuzzy `旁路锚定` engine and right-drawer "原文已变动" (`stale`) fallback to remain fully intact for genuine post-placement drift, so that legitimate later edits still degrade gracefully.

### E. Legacy Purge, Unified Queue Store & God-Module Decomposition

24. As a maintainer of `Planners-note`, I want all three generations of legacy history format migrations (`record.raw` inline JSON, `history/index.json`, standalone `history/<id>.md`) and legacy inline baseline migrations completely deleted so that `history/` and `baseline.json` operate strictly on the single canonical CAS-backed format (while pure disk `.md` files remain 100% untouched).
25. As a maintainer of the dual-host router and `review-backend.json`, I want the retired `heartbeat` route (`/api/lease/heartbeat`) and `renewLease` removed cleanly—eliminating the `read_only_commands` vs `mutating: true` contradiction—alongside `lease_expires_at: null`, `--ttl`, `cmdk` remnants, and dead `block.type === 'image'` checks.
26. As a user leaving `Planners-note` open in a local browser tab while idle, I want the 250 ms `setInterval` presence poller removed in favor of event-driven `fs.watch` transitions plus lightweight PID-liveness checks on existing SSE keepalive ticks and lease reads, so that an idle server performs zero 4 Hz disk stat polling while still detecting crashed waiters.
27. As a contributor maintaining the editor frontend and glossary alignment, I want `#reviewDock` and `.review-dock*` selectors renamed cleanly to `#reviewMicroBar` / `.review-micro-bar*` matching `GLOSSARY.md`'s `审阅微条（Review Micro-bar）` (eliminating collision with the host `Review Dock`).
28. As a maintainer of the sidecar collaboration layer, I want `notes` and `tasks` merged into a single atomic sidecar collaboration queue store (`queue.json`, `planners-note-queue/2`) so that submitting, editing, reopening, deleting, releasing, cancelling, and completing linked notes/tasks all happen in one atomic write without ~180 lines of cross-file foreign-key choreography, and DSH `watch` lists simplify accordingly.
29. As a maintainer extending or debugging `Planners-note`, I want the oversized queue, CLI/worker, and frontend controller modules decomposed along cohesive domain seams—keeping every deterministic invariant (pure disk `.md`, dirty-block lossless writeback, atomic dir-lock + CAS pool, block-level 3-way merge, 3-tier fuzzy anchoring, symmetric click-to-pick undoable revisions, dual-host router & security fences) intact and independently verifiable.
30. As a user whose local or external tools concurrently modify a Markdown file on disk, I want `baseline_missing` (HTTP 409 with `editor_summary` / `disk_summary`), `compare: true` 2-way conflict comparison, `force: true` explicit overwrite, and 3-way block merge with `source: "external"` conflicts preserved without regression.

### F. Cross-Skill Coordination, Documentation Sync & Library Hygiene

31. As a user running `editor` three-layer Chinese proofreading, I want `editor` migrated cleanly onto `Planners-note`'s thin public ESM API seam, mapping its `direction` field into `detail` with `editor`-owned labels (e.g., `"核查方向：..."`) and handling partial-success receipts cleanly, with zero direct imports of internal `Planners-note` files.
32. As a user running `planners-proposal` and `planners-bypage`, I want their collaboration instructions and evals updated to reflect atomic local `wait`, concise `suggest`, active-only `tasks`, public ESM API imports, and standalone `doc-assets/1` validation.
33. As a maintainer running `Planners-note`'s contract-sync gate and the library-wide validation gate, I want `SKILL.md` (concise `writing-for-agents` positive discipline), the runtime contract doc, `review-backend.json`, `README.md`, `GLOSSARY.md`, `GLOSSARY-MAP.md`, `ADR-0001..0004`, `evals`, and library hygiene checks to pass with zero hard errors and zero leaked local paths or retired terms, with the library test-count baseline explicitly refreshed after retiring obsolete legacy tests.

---

## Implementation Decisions

### A. Evict `validate-assets` & `doc-assets/1` Handoff Protocol
- Remove the `validate-assets` CLI subcommand, its usage text, its handler registration, and the entire `doc-assets/1` manifest validator (`validateAssetManifest`, `manifestPathFor`, `ASSET_CONTRACT`, `anchors: []`, `replaced_from_sha256`, and `extractImageRefs` if no remaining internal caller needs it).
- Retain `Planners-note`'s own safe image upload & serving subsystem intact:
  - Magic-byte verification (`PNG`, `JPEG`, `GIF`, `WebP`, `AVIF`, `SVG`).
  - Zero-prompt upload to `<doc-dir>/assets/<YYYYMMDD-HHmmss>-<4hex>.<ext>` with strict realpath/symlink containment (`asset_forbidden` / HTTP 403 on any escape or symlinked `assets/` directory).
  - Existing-file relative path reuse when dropping an image already contained inside `<doc-dir>`.
  - Cached `/asset` serving with `x-content-type-options: nosniff` and SVG `content-security-policy: sandbox; script-src 'none'`.

### B. Protocol-Agnostic `flag` Primitive, Single Dismissal Path & Thin Public ESM Seam
- **Open `source` Tags & Neutral `detail` Metadata**:
  - Replace closed `VALID_SOURCES` (`agent`, `cmdk`, `editor`, `protocol`, `external`) with open tag validation: any non-empty trimmed string (bounded to 1–64 printable characters, defaulting to `"agent"`). Preserve `'external'` as the sole kernel-reserved tag emitted by 3-way merge and 2-way comparison conflicts.
  - Replace `verifyHint` with optional neutral string metadata `detail` (default `""` / omitted when empty) across storage, task items, router, and frontend rendering.
  - Strip hardcoded Chinese `"核查方向："` prefixes and fact-verification copy from backend task summaries, frontend hover popovers, drawer checklists, and `SKILL.md`. Render `flag` tooltips and drawer subtitles neutrally (e.g., joining `reason` and non-empty `detail` without injecting domain labels, using neutral fallback copy such as `"已标记，点击勾选回流跟进"` / `"待跟进"`).
  - Keep task kind `'flag_verify'` (or neutral `'flags'`? Keep `'flag_verify'` for minimal churn across host wake payloads and existing event shapes—or document cleanly—while stripping domain-specific prose from its generated summary text so `"1. 「<exact>」：<reason>（<detail>）"` carries zero hardcoded `"核查方向："`).
- **Single Canonical `flag` Dismissal Path**:
  - **Model / CLI / API side**: ONLY `suggest <doc.md> --dismiss <flag-id>...` (and `{ dismiss: ["id1", ...] }` in canonical `suggest` JSON / programmatic `dismissFlags` / `pushSuggestions` payload).
  - **Retire the 3 overlapping model-side dialects**:
    1. Inline array dismissal directives (`{ id, status: "dismissed" }` and `{ id, dismiss: true }` without `anchor`).
    2. `tasks --complete <id> --dismiss-flags`.
    3. `tasks --complete <id> --dismiss <flag-id>`.
  - **Browser / human side**: Retain `suggest_decide` with `decision: "dismiss"` (and `sync` `suggestion_ops`) strictly for interactive browser UI decisions.
- **Thin Public Programmatic ESM Seam**:
  - Expose one documented, stable ESM entrypoint module at the top of the scripts layer (alongside the CLI entry) exporting only high-level domain operations:
    - Markdown & anchoring: `parseDocument`, `maskInlineCodeSpans`, `captureAnchor`, `resolveAnchor`
    - Suggestions: `pushSuggestions`, `listSuggestions`, `dismissFlags`
    - Queue & tasks: `listTasks`, `takeNextTask`, `claimTask`, `releaseTask`, `cancelTask`, `completeTask`
    - Surface, session & local runtime: `resolveAmbientSession`, `buildSurface`, `startServer`, `waitForTask`
  - Ensure `pushSuggestions` and `buildSurface` enforce their own atomic write validation internally so external callers (like `editor`) do not need to import internal I/O helpers.

### C. Lazy Command-Channel Mermaid Loading (Eliminating 4-Layer Leakage)
- **Remove All 4 Layers of Leakage**:
  1. Delete `hasMermaidFence` from the shared pure Markdown block scanner and CLI re-exports.
  2. Remove `mermaid_inlined` from surface `binding.json` (`planners-note-surface/1` holds only `{ contract, doc }`) and remove `<meta name="planners-note-mermaid" ...>` from rendered DSH HTML.
  3. Remove `maybeUpgradeSurfaceForMermaid`, `existingSurfaceHasMermaid`, `hasPendingMermaidSuggestion`, surface HTML rebuilding inside `suggest` / command dispatch, and `mermaid_upgraded: true` from receipts.
  4. Remove `--mermaid` from `surface` CLI usage/parsing and remove all Mermaid reload rituals (`review_open` on `mermaid_upgraded`) from `SKILL.md` and the runtime contract doc.
- **Read-Only Command-Channel Lazy Delivery**:
  - Keep DSH `index.html` lightweight by default (never inlining `mermaid.bundle.js` at surface generation time).
  - Local HTTP mode continues lazy-loading `/mermaid.bundle.js` on demand via `<script src="/mermaid.bundle.js">`.
  - Add a read-only, lease-free, browser-allowed command route `mermaid_bundle` in the unified router and register `"mermaid_bundle"` in `review-backend.json`'s `read_only_commands.values`:
    - **Respecting the 4 MiB `worker_stdio` Output Limit**: Raw `mermaid.bundle.js` is ~3.50 MiB, and raw base64 (~4.67 MiB) exceeds `review-command`'s 4 MiB stdout line cap (which kills the worker with `command_output_limit`). Cache the bundle in-process in the worker and serve it pre-compressed as gzip + base64 (~1.31 MiB — under 35% of the limit) in a single round-trip:
      ```json
      { "ok": true, "encoding": "gzip-base64", "sha256": "<64-hex>", "data": "<base64-gzip>" }
      ```
    - Provide deterministic bounded-chunk UTF-8 fallback (`{ chunk_index, chunk_size }`, capped safely around ~1.5 MiB per chunk) when the client requests `encoding: "utf8-chunk"` (e.g., if `DecompressionStream('gzip')` is absent or if a future Mermaid upgrade ever pushes compressed output above 2.5 MiB).
  - **Frontend Singleton Loader (`loadMermaidEngine`)**:
    - When ANY Mermaid block appears (existing doc block, human typing `/mermaid`, or Agent pushing a Mermaid `replace` suggestion), resolve `globalThis.PlannersMermaid` through a shared singleton promise:
      - In local mode: attach `<script src="/mermaid.bundle.js">`.
      - In DSH sidebar mode: call `transport.mermaidBundle()`, inflate gzip bytes via `DecompressionStream('gzip')` (or reassemble UTF-8 chunks), create a `Blob([bytes], { type: 'text/javascript' })`, load via `<script src="blob:...">`, and immediately call `URL.revokeObjectURL(url)` on both `load` and `error`.
    - Remove `isOfflineMermaidOmitted` and the obsolete "reload page to load Mermaid" button; show a brief loading indicator while fetching and a clean transient error/retry state only on actual load failure.
  - **Real DSH Sidebar E2E Verification & CSP Contingency**:
    - Validate `blob:` script execution in a real DSH sidebar WebView E2E test.
    - If the real host Electron/WebView CSP explicitly blocks `blob:` script execution, fall back cleanly to always-inlining `mermaid.bundle.js` into DSH `index.html` (one deterministic build shape)—NEVER reintroducing `hasMermaidFence`, `mermaid_inlined`, `suggest`-triggered HTML rebuilds, or `mermaid_upgraded`.

### D. Agent Ergonomics: Atomic `wait`, Minimal Partial-Success `suggest`, Compact Receipts & Active `tasks`
- **Atomic Wake-and-Claim (`wait`) & Crash/Abort Recovery**:
  - Replace `consumePendingWaiterTask` (which only set `acked_by_waiter = true`) with atomic `claimNextWaiterTask` inside the document write lock:
    1. First check whether the unified queue already holds an unfinished `claimed` task owned by the caller's own `session_id` (when a bound `session_id` is present). If found, return immediately with `{ ok: true, event: "task", resumed: true, session_id, task }` so a restarted same-session Agent immediately resumes in-flight work rather than deadlocking.
    2. Otherwise select the highest-priority oldest eligible `pending` task (unconditionally adopting offline unbound `session_id: null` tasks while isolating tasks bound to other sessions), atomically transition `status: "pending" → "claimed"`, set `claimed_at`, bind `session_id`, persist once, and return `{ ok: true, event: "task", resumed: false, session_id, task }`.
  - Delete the `acked_by_waiter` field completely from task records.
  - Keep `tasks <doc|surface> --take [--session <id>]` and `--claim <id>` for DSH wakeups and explicit manual pickup.
  - **Explicit Release / Cancel Safety Valve (CLI + UI)**:
    - CLI: `tasks <doc|surface> --release <id>` (atomically transitions `claimed → pending`, clears `claimed_at`, unlocks linked `submitted` notes so the user can edit/reopen/delete them or another waiter can claim the task) and `tasks <doc|surface> --cancel <id>` (transitions `pending` or `claimed` → `cancelled`, sets `cancelled_at`, and reverts any linked `submitted` notes back to `draft` with `task_id: null` so no drafted user feedback is ever lost).
    - Browser & Router: Add browser-permitted, lease-verified routes `task_release` (`/api/task/release`) and `task_cancel` (`/api/task/cancel`) — NOT in `model_only_routes` — exposed via a quiet recovery action on locked/processing notes in the right drawer so the human can immediately unlock or revert notes if an Agent session dies mid-flight.
- **Minimal Canonical `suggest` Input, Strict Write-Time Resolution & Partial-Success Batching**:
  - **Fail-Fast CLI Input**: Require at least one of `--file <json>`, `--json-stdin`, or `--dismiss <flag-id>`. If none is passed, exit immediately with `cli_args` (exit code `2`) instead of blocking on stdin.
  - **Canonical JSON Input Shape** (retiring bare single object, `{ suggestion: ... }`, and per-item `{ suggestion: ... }` wrappers):
    ```json
    {
      "suggestions": [
        {
          "exact": "target literal text",
          "replacement": "new text (string; \"\" for deletion; omit for flag)",
          "kind": "replace | flag",
          "reason": "optional rationale",
          "detail": "optional neutral secondary note",
          "source": "optional open non-empty tag (default: agent)",
          "severity": "high | medium | low | null",
          "nth": 0,
          "prefix": "optional preceding context",
          "suffix": "optional following context",
          "headingPath": ["Optional", "Heading"],
          "id": "optional-explicit-id",
          "task_id": "optional-task-id"
        }
      ],
      "dismiss": ["flag-id"]
    }
    ```
    Also accept a top-level JSON array `[ ... ]` as shorthand for `{ "suggestions": [ ... ] }`. When `kind` is omitted and `typeof replacement === "string"`, infer `kind: "replace"`; when `kind === "flag"`, reject any non-null `replacement`; when both `kind` and `replacement` are missing, reject the item. Programmatic ESM callers may additionally supply exact document offsets `{ from, to }` (validated within `[0, raw.length]`, and verified against `exact` if also provided) for pre-masked positioning.
  - **Strict Write-Time Resolution (Zero `stale` on Push)**:
    - Never use Tier-3 fuzzy guessing when writing brand-new suggestions, and never persist an unresolvable or ambiguous item as `stale`.
    - For each item:
      1. Find all literal occurrences of `exact` in the current disk `.md` (or, for pure insertion `exact === ""`, require non-empty `prefix` or `suffix` and locate occurrences of `prefix + suffix`).
      2. `0` matches → reject item with `code: "anchor_not_found"`.
      3. `> 1` matches:
         - If `nth` is specified: validate non-negative integer `< match_count`; select that occurrence, or reject with `code: "anchor_nth_out_of_range"`.
         - Else if `prefix`, `suffix`, or `headingPath` narrows candidates to a single exact unique match → select it.
         - Else → reject item with `code: "anchor_ambiguous"`, returning `match_count` and bounded `candidates[]` (`{ nth, line, context }`, up to 10 entries with 1-based line numbers and compact surrounding snippets).
      4. On unique match `[from, to]`, auto-capture the full sidecar anchor (`headingPath`, `exact`, `prefix`, `suffix`, `blockHash`, `prevBlockHash`, `nextBlockHash`) so every committed suggestion starts at Tier 1 (`confidence: 1`).
    - Structural per-item errors (invalid `kind`, missing `replacement` on `replace`, non-null `replacement` on `flag`, empty `source`, invalid `severity`, empty `exact` without `prefix`/`suffix`) also reject cleanly with structured per-item diagnostics rather than crashing after partial mutations.
  - **Partial-Success Commit & Compact Receipt**:
    - Inside one atomic document write lock, commit ALL valid unambiguous suggestions (supporting idempotent upsert by explicit `id`) and all valid `dismiss` IDs; leave rejected items unwritten.
    - Every item in `added[]` embeds its inline `resolved: { status: "resolved", from, to, tier: 1, confidence: 1 }` directly. Omit historical `suggestions[]` from the receipt by default.
    - Compact receipt contract:
      ```json
      {
        "ok": true,
        "status": "ok | partial | rejected",
        "partial": false,
        "added": [
          {
            "id": "s_...",
            "kind": "replace",
            "source": "agent",
            "status": "pending",
            "resolved": { "status": "resolved", "from": 42, "to": 50, "tier": 1, "confidence": 1 },
            "anchor": { "headingPath": [], "exact": "...", "prefix": "...", "suffix": "...", "blockHash": "..." },
            "replacement": "...",
            "reason": "...",
            "detail": ""
          }
        ],
        "dismissed": [],
        "rejected": [
          {
            "index": 1,
            "id": null,
            "code": "anchor_ambiguous",
            "exact": "重复片段",
            "match_count": 2,
            "candidates": [
              { "nth": 0, "line": 8, "context": "...重复片段..." },
              { "nth": 1, "line": 21, "context": "...重复片段..." }
            ],
            "message": "..."
          }
        ]
      }
      ```
    - Exit codes:
      - `0`: full success (`rejected.length === 0`, `ok: true`, `status: "ok"`, `partial: false`).
      - `3`: partial commit (`added.length + dismissed.length > 0 && rejected.length > 0`, `ok: false`, `status: "partial"`, `partial: true`).
      - `1`: total rejection (`added.length + dismissed.length === 0 && rejected.length > 0`, `ok: false`, `status: "rejected"`, `partial: false`, zero disk write) or fatal I/O / malformed JSON / invalid top-level payload.
      - `2`: CLI argument error (`cli_args`).
    - Preserve 3-tier fuzzy anchoring and right-drawer `"原文已变动"` (`stale`) fallback strictly for **later read-time re-resolution** after a human subsequently edits the document.
- **Active-Only `tasks` Default View**:
  - `tasks <doc|surface>` (and `listTasks` default) returns ONLY active (`pending` and `claimed`) tasks by default (`{ ok: true, tasks: [...] }`).
  - Support `--all` (`includeAll: true`) to include `completed` and `cancelled` history, and `--status <pending|claimed|completed|cancelled>` to filter to a single status explicitly.

### E. Legacy Purge, Unified Sidecar Queue Store & Module Decomposition
- **Zero Historical Sidecar Cache Baggage** (pure disk `.md` files remain 100% compatible and untouched):
  - **History & Baseline Store Cleanup**: Delete all 3 generations of legacy history migration/read fallbacks (`migrateLegacyHistoryToCas`, inline `record.raw`, `history/index.json`, standalone `history/<id>.md`, `SAFE_LEGACY_ID_RE`, `allowLegacyId`, `migratedHistoryDirSig`) and legacy inline `baseline.json` `raw` migration code. Read and write strictly canonical CAS-backed slim `<id>.json` metadata referencing `blobs/<sha256>.md`.
  - **Route, Flag, Dead-Branch & Selector Cleanup**:
    - Delete `heartbeat` from the unified router, HTTP server (`/api/lease/heartbeat`), `AppTransport`, and `review-backend.json` `read_only_commands.values`, and delete `renewLease` from the lease module.
    - Delete `lease_expires_at: null` from lease snapshots, `--ttl` / `ttlMs` from `wait`, `cmdk` remnants across code/comments/docs, and dead `block.type === 'image'` checks in frontend dirty-markdown/anchor logic (`block.isImage` is the single canonical predicate).
    - Rename `#reviewDock` and `.review-dock*` selectors across HTML, CSS, JS, and browser tests to `#reviewMicroBar` and `.review-micro-bar*` to align with `GLOSSARY.md` (`审阅微条（Review Micro-bar）`).
    - Remove the 250 ms `setInterval` `syncPresenceMonitor` poller in the local HTTP server; detect `lease.json` / `presence.json` / `lease-history.json` updates via `fs.watch`, and run lightweight PID-liveness checks on existing SSE keepalive ticks (`25 s`) plus on-demand during `/api/lease` and `/api/doc` reads so an idle server executes zero 4 Hz stat polling.
- **Unified Sidecar Collaboration Queue Store (`queue.json`)**:
  - Merge `notes.json` (`planners-note-notes/1`) and `tasks.json` (`planners-note-tasks/1`) into ONE atomic sidecar file `queue.json` (`contract: "planners-note-queue/2"`):
    ```json
    {
      "contract": "planners-note-queue/2",
      "doc": "example.md",
      "notes": [],
      "tasks": [],
      "updated_at": "<iso>"
    }
    ```
  - All note-and-task state transitions (`addNote`, `updateNote`, `deleteNote`, `reopenNote`, `submitNotes`, `dispatchFlags`, `claimNextWaiterTask`, `takeNextTask`, `claimTask`, `releaseTask`, `cancelTask`, `completeTask`) read and atomically write `queue.json` once under the document write lock—eliminating ~180 lines of two-file coordination and partial-failure windows.
  - Update DSH `review-surface.json` `watch` list to `["suggestions.json", "queue.json", "lease.json", "head.json"]` and update local SSE sidecar watching accordingly while continuing to emit clean semantic SSE events (`notes_updated`, `tasks_updated`, `suggestions_updated`, `lease_updated`, `file_changed`).
- **Focused Module Decomposition (Preserving All Invariants)**:
  - Split the oversized sidecar queue module (~1,400 lines) into three cohesive domain modules:
    1. **Document Sync & Baseline Store**: document snapshot opening, CAS baseline ring, `head.json`, 3-way merge & `baseline_missing` / `compare` / `force` sync, and history version restoration.
    2. **Suggestions Store & Write-Time Resolver**: strict write-time anchor resolution with partial-success batching, canonical `dismissFlags`, read-time 3-tier re-resolution, `decideSuggestion`, and `acceptAllSuggestions`.
    3. **Unified Collaboration Queue**: single-file `queue.json` persistence for `notes` + `tasks`, tiered in-flight note locking, atomic wake-and-claim (`claimNextWaiterTask`), `takeNextTask`, `claimTask`, `releaseTask`, `cancelTask`, `completeTask`, and `dispatchFlags`.
  - Split the oversized CLI/surface/worker entry (~890 lines) into four cohesive modules:
    1. **Surface Builder & Containment Validator**: hash-skipped DSH `index.html` rendering, `binding.json`, `review-surface.json`, and `project_root` containment validation.
    2. **Command & `worker_stdio` Transport Adapter**: `--command-json` and persistent NDJSON `--worker-stdio` loop with external file watch.
    3. **Thin Public Programmatic ESM API Facade**: narrow stable exports for sibling skills and integration harnesses.
    4. **Lean CLI Dispatcher & Help Formatter**: subcommand parsing (`open`, `surface`, `wait`, `suggest`, `tasks`, `command`) and structured stdout/stderr handling.
  - Split the oversized frontend controller (~2,270 lines) into four cohesive browser modules bundled/loaded cleanly in both local HTTP and DSH inline HTML:
    1. **Review Micro-Bar & Suggestions Drawer Controller** (`#reviewMicroBar`, unmapped fallback, flags checklist, stale drawer).
    2. **Notes Drawer & Task Recovery Controller** (draft/submitted/handled lifecycle, inline edit, undo-delete, locked-task release/cancel safety valve).
    3. **Sync, Conflict Banner & Version History Controller** (dirty-block sync, `baseline_missing` 3-choice banner, history restore).
    4. **Shell Bootstrap, Lease Status & Event Wiring** (transport connection, session badge/popover, SSE/bridge subscription).
  - Keep every core invariant untouched: pure disk `.md`, dirty-block lossless writeback, atomic directory write lock (`owner.json` + atomic rename + nonce verification), CAS `blobs/` pool, block-level 3-way merge, 3-tier fuzzy read-time anchoring, symmetric click-to-pick undoable WYSIWYG revisions, dual-host unified router, and all security fences.

### F. Cross-Skill Coordination Boundaries
- **`editor`**:
  - Migrate `proofread` bridge off its 5 direct internal `Planners-note` imports onto `Planners-note`'s thin public ESM API seam.
  - Format `editor`-specific `l3[].direction` copy (e.g., `"核查方向：..."`) inside `editor` and pass it in `Planners-note`'s generic `detail` field (reading `detail` back in `summary` / `verify-list`).
  - Handle `pushSuggestions`'s v2.0 compact receipt cleanly.
- **`planners-board`**:
  - Remove the opportunistic `planners-note validate-assets` subprocess probe from `by-page.md` intake so intake runs `planners-board`'s already-standalone `doc-assets/1` validator directly; update the corresponding intake test.
- **`planners-bypage`**:
  - Remove the `planners-note validate-assets` subprocess assertion from `bypage-doc` evals and update docs (`contracts/by-page.md`, `references/`) to point exclusively to `planners-bypage`'s own checker for `doc-assets/1`; sync `SKILL.md` collaboration workflow for atomic `wait` and canonical `suggest`.
- **`planners-proposal`**:
  - Migrate `storyline-doc` co-creation eval off direct internal `Planners-note` module imports onto the thin public ESM API seam; sync `SKILL.md` collaboration steps for atomic `wait` and canonical `suggest`.

### G. Docs, Playbook & Contract Sync (`writing-for-agents` Discipline)
- Rewrite `Planners-note`'s `SKILL.md` cleanly: remove `validate-assets`, remove `--mermaid` and `mermaid_upgraded` / `review_open` reload rituals, remove `editor`-specific web fact-checking instructions, update local `wait` atomic wake-and-claim (removing the redundant `tasks --take` step in local mode) plus `--release` / `--cancel` crash recovery, update minimal canonical `suggest` + partial-success retry workflow + canonical `--dismiss`, and update active-only `tasks` (`--all` for history).
- Update `contracts/planners-note.md`, `review-backend.json`, `README.md`, and `evals/evals.json` as the single synchronized v2.0 truth.

---

## Testing Decisions

We test **observable external behavior at high-level public seams**—never private helper internals. No ad-hoc test backdoors are needed; all v2.0 behaviors are verified through five existing high-level seams:

1. **Unified CLI, Thin Public ESM API & Contract-Sync Gate Seam** (prior art: existing CLI/worker suite, router/security suite, and bidirectional contract-sync gate):
   - Verify `validate-assets` is completely removed (unknown subcommand exit code `2`) while image upload magic-byte checks, document-directory/symlink containment (`403` / `asset_forbidden`), and SVG sandbox CSP headers remain airtight.
   - Verify the thin public ESM API seam covers every documented export and matches CLI subprocess behavior identically.
   - Verify `review-backend.json`, the unified router, HTTP server, frontend transport, `contracts/planners-note.md`, `SKILL.md`, and CLI `--help` are bidirectionally synchronized with zero `heartbeat`, `--ttl`, `--mermaid`, `mermaid_upgraded`, `mermaid_inlined`, `validate-assets`, `doc-assets/1`, `cmdk`, or `#reviewDock` remnants—and that `mermaid_bundle` is declared in `read_only_commands.values`, `task_release`/`task_cancel` are browser-allowed lease-verified routes, and `claim`/`complete`/`suggest` remain strictly `model_only_routes`.
2. **Unified Sidecar Queue, Atomic Wake-and-Claim, Partial-Success `suggest` & Clean CAS History Seam** (prior art: existing anchor/queue, atomic-sync/notes, IO/history, lease, and kernel-invariant suites):
   - *Unified `queue.json` & Atomic `wait`*: Verify all note/task mutations persist atomically to `queue.json` (`planners-note-queue/2`) with zero `notes.json`/`tasks.json` writes; verify local `wait` atomically claims `pending → claimed` on wake (immediately triggering `note_locked` / HTTP 409 on linked notes with zero race); verify same-session restart immediately resumes an unfinished `claimed` task (`resumed: true`); verify CLI `--release`/`--cancel` and browser `task_release`/`task_cancel` safely unlock or revert stuck `claimed` tasks back to `pending`/`draft` without losing note text; verify `tasks` returns active (`pending`/`claimed`) items by default and `--all` / `--status` returns history.
   - *Minimal `suggest`, Fail-Fast Reject `stale` & Partial-Success Batching*: Verify missing input flags fail immediately (`cli_args`, exit `2`) without hanging stdin; verify concise `{ exact, replacement?, reason?, detail?, kind?, nth?, prefix?, suffix?, headingPath? }` auto-captures full sidecar anchors; verify open `source` tags pass while empty/oversized tags fail; verify single canonical `--dismiss` works while retired inline `{ status: "dismissed" }`/`{ dismiss: true }` and `tasks --complete --dismiss-flags`/`--dismiss` fail cleanly; verify mixed batches commit valid items atomically with inline `resolved` in `added[]` (omitting historical `suggestions[]`) while rejecting missing/ambiguous items without writing `stale`, returning line numbers, match counts, candidate snippets, and exit code `3` (partial) or `1` (total reject); verify genuine later human edits still resolve via Tier-3 fuzzy anchoring or degrade honestly to `stale`.
   - *Clean CAS History & Lease*: Verify canonical CAS-backed `history/` and `baseline.json` work cleanly with legacy inline/index/`.md` migration shims removed; verify `lease_expires_at` and `renewLease`/`heartbeat` are gone and local idle servers perform zero 250 ms polling while still detecting `SIGKILL`-crashed waiters on keepalive/read checks.
3. **Dual-Host HTTP/SSE, `worker_stdio` & Lazy Mermaid Browser E2E Seam (Including Real DSH Sidebar Check)** (prior art: existing server/assets, frontend surface, Mermaid/slimming, and Playwright browser E2E suites):
   - Verify DSH `surface` builds a lightweight `index.html` without inlining Mermaid; verify `mermaid_bundle` serves gzip-base64 cleanly well under `review-command`'s 4 MiB stdout line limit (and test chunked fallback); verify BOTH human `/mermaid` input AND Agent-pushed Mermaid `replace` suggestions lazily fetch and render diagrams via `blob:` URL in sidebar mode without rebuilding HTML or reloading the pane; run real DSH sidebar WebView E2E to confirm `blob:` script execution under host CSP (triggering the clean always-inlined DSH fallback only if host CSP blocks `blob:`).
   - Verify `#reviewMicroBar` / `.review-micro-bar*` selectors, neutral `flag` hover/drawer rendering without `"核查方向："`, and the UI locked-task release/cancel safety valve in browser E2E.
4. **Seeded Property-Based Invariant Seam** (prior art: existing `PROP_SEED` anchor/editor, baseline, and storage/merge property suites):
   - Keep all existing randomized invariants green across pure disk `.md` fidelity, dirty-block lossless writeback, 3-way merge & `baseline_missing`, concurrent lock linearizability, and read-time 3-tier fuzzy anchoring.
5. **Cross-Skill Integration & Library Gate Seam** (prior art: `editor` proofread suite, `planners-board` intake tests, `planners-bypage` & `planners-proposal` evals, and `validate_library`):
   - Verify `editor` passes end-to-end strictly via `Planners-note`'s thin public ESM seam with `editor`-formatted `detail`; verify `planners-board` intake passes standalone `doc-assets/1` validation without `planners-note`; verify `planners-bypage` and `planners-proposal` evals pass cleanly; verify library-wide hygiene/validation passes with zero hard errors and refresh the library test-count baseline explicitly after retiring obsolete legacy tests.

---

## Out of Scope

- Modifying `planners-review-core`'s `review-backend/1` manifest contract or raising `review-command`'s 4 MiB stdout line limit (gzip-base64 and bounded chunking fit cleanly inside existing limits).
- Adding domain-specific authoring modes, web fact-verification logic, or `doc-assets/1` manifest ownership back into `Planners-note`.
- Automatic runtime migration of historical `.planners-note/<bucket>/` sidecar cache files (`notes.json`, `tasks.json`, legacy inline `history/`, or legacy inline `baseline.json`); pure disk `.md` files remain 100% untouched and directly usable with zero migration.
- Rewriting the ProseMirror document core, changing pure-disk Markdown / dirty-block lossless writeback semantics, or redesigning the `Whisper-Tinted Rails` visual system.
- Running local runtime skill sync or pushing to public GitHub repositories (deferred until full cross-skill verification passes and the user explicitly approves publishing).

---

## Further Notes

- **Coordinated Rollout Order**: Implement cleanly in stages:
  1. Decompose sidecar backend into focused modules + unify `queue.json` + purge legacy history/baseline/`heartbeat`/`--ttl`/`cmdk`/`validate-assets` + implement atomic `wait`, release/cancel safety valve, minimal partial-success `suggest`, compact receipts, active-only `tasks`, open `source`, neutral `detail`, and single `--dismiss`.
  2. Expose the thin public programmatic ESM API seam + split CLI/surface/worker modules + implement read-only `mermaid_bundle` route (removing all 4 Mermaid leakage layers).
  3. Decompose frontend controller + rename `#reviewDock` → `#reviewMicroBar` + implement lazy `blob:` Mermaid loader + neutral `flag` copy + locked-task recovery UI; verify real DSH sidebar E2E (applying the clean always-inline fallback only if host CSP blocks `blob:` scripts).
  4. Coordinate sibling updates: `editor` (ESM API seam + `detail`), `planners-board` (remove `validate-assets` probe), `planners-bypage` (remove `validate-assets` eval & sync docs), `planners-proposal` (ESM API seam & sync docs).
  5. Sync `Planners-note` `SKILL.md`, `contracts/planners-note.md`, `review-backend.json`, `README.md`, and `evals`, run full cross-skill tests + `validate_library`, and explicitly refresh the library test-count baseline.
- **Key Edge Cases Captured During Specifying**:
  - **4 MiB `worker_stdio` stdout cap vs ~3.50 MiB Mermaid bundle**: Uncompressed base64 (~4.67 MiB) exceeds `review-command`'s 4 MiB `OUTPUT_LIMIT` and would kill the worker with `command_output_limit`; gzip + base64 (~1.31 MiB) fits in one round-trip well below the cap, backed by bounded UTF-8 chunking fallback if `DecompressionStream('gzip')` is absent or bundle size grows.
  - **Read-only host compatibility for Mermaid**: Declaring `mermaid_bundle` in `review-backend.json`'s `read_only_commands.values` ensures diagrams still load cleanly even when DSH enters stale-host read-only mode.
  - **Human deadlock prevention under atomic `wait` claiming**: Because atomic wake-and-claim locks linked `submitted` notes immediately on wake, a mid-flight Agent crash would otherwise lock notes indefinitely; same-session `claimed` resumption in `wait` plus explicit CLI (`--release`/`--cancel`) and UI (`task_release`/`task_cancel`) safety valves close that failure mode completely.
  - **Secondary internal-import consumer**: Beyond `editor` (5 internal imports), `planners-proposal`'s legacy co-creation eval previously imported internal server and queue modules.
- **Cross-Skill v2.0 Wave Reconciliation**: Because `planners-proposal` v2.0 retires its legacy co-creation eval completely and `planners-bypage` v2.0 retires `doc-assets/1` (including removing `doc-assets/1` and the `planners-note validate-assets` probe from `planners-board` intake), `planners-note` v2.0 tickets scope cross-skill code migration solely to `editor` (thin public ESM seam + `detail`) and evict `validate-assets` / `doc-assets/1` cleanly inside `planners-note` without conflicting edits to `planners-proposal`, `planners-bypage`, or `planners-board`.
