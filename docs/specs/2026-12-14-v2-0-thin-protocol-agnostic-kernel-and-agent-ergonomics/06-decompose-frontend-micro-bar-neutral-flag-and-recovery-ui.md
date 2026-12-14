# 06: Decompose frontend controller, rename `#reviewMicroBar`, purify `flag` UI copy & add locked-task recovery UI

**What to build:** Break the oversized frontend controller into four cohesive browser modules, align DOM/CSS selectors with `GLOSSARY.md` (`审阅微条（Review Micro-bar）`), remove dead `block.type === 'image'` checks, purify `存疑标记（flag）` hover/drawer copy to render neutral `detail` metadata without hardcoded `"核查方向："`, and expose a quiet UI safety valve so authors can unlock or revert stuck `claimed` notes if an Agent session dies mid-flight.

**Blocked by:** #03 (Unify sidecar collaboration queue (`queue.json`), atomic wake-and-claim (`wait`), active-only `tasks`, and crash-recovery safety valve), #04 (Purify `flag` primitive, single canonical `--dismiss`, minimal `suggest` with fail-fast reject `stale`, partial-success batching & compact receipts)

**Status:** done

- [x] Decompose the monolithic frontend controller (`app.js`) into four cohesive browser modules loaded cleanly in both local HTTP and DSH inline `index.html` (maintaining strict zero-runtime-`node_modules` self-contained packaging):
  1. **Review Micro-Bar & Suggestions Drawer Controller**: `#reviewMicroBar`, unmapped replace fallback, `存疑标记（flag）` checklist, and post-edit `stale` ("原文已变动") drawer.
  2. **Notes Drawer & Task Recovery Controller**: `draft → submitted → handled` `批注` lifecycle, inline editing, 5-second undo-delete, and locked-task safety-valve recovery.
  3. **Sync, Conflict Banner & Version History Controller**: `块级无损回写` sync, `baseline_missing` 3-choice banner (`compare` / `force` / reload), and `版本历史` restore.
  4. **Shell Bootstrap, Lease Status & Event Wiring**: dual-host transport connection, `会话租约（Session Lease）` / `监听在线态（Waiter Presence）` popover, and SSE/bridge event wiring.
- [x] Rename `#reviewDock` and `.review-dock*` selectors across HTML, CSS, JS, and tests to `#reviewMicroBar` and `.review-micro-bar*` (eliminating collision with the host `Review Dock` glossary term and preserving `Whisper-Tinted Rails` / `Dot Scarcity` styling).
- [x] Remove dead `block.type === 'image'` checks from frontend dirty-markdown and anchor-mapping code (relying solely on the canonical `block.isImage` predicate).
- [x] Update frontend `存疑标记（flag）` hover popovers and right-drawer checklist rows to read neutral `detail` (removing `verifyHint` and all hardcoded Chinese `"核查方向："` prefixes) and use protocol-agnostic copy (e.g., `"待跟进"` / `"已标记，点击勾选回流跟进"`), rebuilding bundled editor assets cleanly.
- [x] Add a quiet, accessible recovery control on locked/in-flight (`claimed`) `批注` rows in the right drawer wired to `task_release` / `task_cancel` (guarded by active `会话租约（Session Lease）`), allowing the human to unlock a dead Agent's stuck task back to `pending` or revert linked notes back to `draft` without losing any note text.
- [x] Verify end-to-end via frontend surface tests, editor logic tests, and Playwright browser E2E that `#reviewMicroBar`, neutral `flag` rendering, locked-task recovery UI, symmetric undoable click-to-pick revisions, and dirty-block lossless writeback all pass cleanly.
