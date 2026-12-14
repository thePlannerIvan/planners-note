# 05: Eliminate 4-layer DSH Mermaid leakage via lazy read-only command-channel loading and real DSH WebView E2E

**What to build:** Remove all four layers of DSH Mermaid special-casing from `Planners-note` (block-scanner detection, binding state, `suggest`-triggered HTML rebuilds/`mermaid_upgraded`, and `--mermaid` / Agent reload rituals) and replace them with a read-only command-channel lazy loader that fetches and executes `mermaid.bundle.js` on demand via `blob:` URL—working identically whether the human types `/mermaid` or an Agent suggests a Mermaid diagram—verified in a real DSH sidebar WebView E2E check with an explicit always-inlined fallback contingency if host CSP blocks `blob:` scripts.

**Blocked by:** #02 (Decompose oversized backend queue & CLI/worker modules and expose the thin public ESM API seam)

**Status:** done

- [x] Delete all four layers of Mermaid leakage across backend and CLI:
  1. Remove `hasMermaidFence` from the shared pure Markdown block scanner and CLI re-exports.
  2. Remove `mermaid_inlined` from `binding.json` (`planners-note-surface/1` holds only `{ contract, doc }`) and remove `<meta name="planners-note-mermaid" ...>` from rendered DSH `index.html`.
  3. Remove surface HTML rebuilding inside `suggest` / command dispatch (`maybeUpgradeSurfaceForMermaid`, `existingSurfaceHasMermaid`, `hasPendingMermaidSuggestion`) and remove `mermaid_upgraded: true` from receipts.
  4. Remove `--mermaid` from `surface` CLI parsing and `--help` usage.
- [x] Keep DSH `index.html` lightweight by default (never inlining the ~3.5 MiB Mermaid bundle during `surface` generation) while keeping local HTTP mode lazy-loading `/mermaid.bundle.js` on demand.
- [x] Add a read-only, lease-free, browser-allowed `mermaid_bundle` route to the unified router and register `"mermaid_bundle"` in `review-backend.json` `read_only_commands.values` (so diagrams still load in DSH stale-host read-only mode):
  - Serve the in-memory cached bundle pre-compressed as gzip + base64 (~1.31 MiB, comfortably below `planners-review-core`'s 4 MiB `worker_stdio` `OUTPUT_LIMIT`, avoiding the ~4.67 MiB raw-base64 `command_output_limit` crash): `{ ok: true, encoding: "gzip-base64", sha256, data }`.
  - Support a deterministic bounded UTF-8 chunked fallback (`encoding: "utf8-chunk"`, `{ chunk_index, chunk_size }`, capped safely below 2 MiB per response) for environments without `DecompressionStream('gzip')` or future bundle growth.
- [x] Update the frontend transport and Mermaid editor extension so the first Mermaid block from ANY source (existing document fence, human typing `/mermaid`, or Agent pushing a Mermaid `replace` suggestion) lazily fetches via `mermaid_bundle`, inflates via `DecompressionStream('gzip')` (or reassembles UTF-8 chunks), executes via a `<script src="blob:...">` singleton promise, and calls `URL.revokeObjectURL` immediately on load/error; remove `isOfflineMermaidOmitted` and the obsolete "reload page" fallback button, rebuilding bundled frontend assets cleanly.
- [x] Verify via `worker_stdio` command tests, frontend/Mermaid tests, and Playwright E2E that BOTH human `/mermaid` input AND Agent-pushed Mermaid `replace` suggestions render SVGs lazily in DSH sidebar mode without rebuilding HTML or reloading the pane, and confirm the response stays comfortably within `planners-review-core`'s 4 MiB output limit.
- [x] **Real DSH WebView E2E Gate & CSP Contingency**: Verify `blob:` script execution end-to-end inside a real DSH sidebar WebView. If host Electron/WebView CSP explicitly blocks `blob:` script execution, switch cleanly to always-inlined Mermaid in DSH `index.html` (one deterministic build shape) WITHOUT reintroducing `hasMermaidFence`, `mermaid_inlined`, `suggest`-triggered HTML rebuilds, `--mermaid`, or `mermaid_upgraded`.
