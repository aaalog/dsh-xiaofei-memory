# Changelog

All notable changes to `dsh-xiaofei-memory` are recorded here.
Versioning follows semantic versioning; the plugin targets DSH `0.2.2-rc.3`.

## 0.4.1 — 2026-12-31

### Changed

- **The Web console is one overview page.** The four tabs (roles & routing,
  memory graph with its canvas memory sea, nightly sleep, system) are gone. The
  Settings section and the Conversation View now show only the always-on block
  preview, the memory counts and a read-only retrieval preview. Every mutation
  lives in the conversation tools (`memory_core_add_fact`, `forget`,
  `update`, `read`, `restore`). Client source: 1110 → 503 lines.
- **Filler entities dropped from the graph.** 96 words measured on the live store
  (`你要`, `自己`, `不能`, `你看`, `在我`, `为什么`, `不是`, `我把` …) joined
  `NOISE_ENTITIES`; they were produced by the 2–4 character CJK window and
  dominated the graph. Existing rows cleaned with a backup: 387 rows rewritten,
  673 filler occurrences removed from `memories.entities`, 664 filler rows
  removed from `entity_index`.

## 0.4.0 — 2026-11-30

Twelve commits since 0.3.0, and the theme is the opposite of the last release:
instead of adding surface, this one makes the existing machinery actually run —
and deletes the part that never did.

### Breaking changes

- **The self-tuning loop is gone.** `evolution.js` never executed: `correctionTools`
  defaults to empty, so `recallStats.corrections` was always zero. The module, its
  call sites and its console display are deleted. `dampFactor` and `timeDecayFactor`
  are plain configuration now, and `stats()` no longer returns an `evolution` field.
- **Volatile settings are unwrapped generically.** The hand-written key list let
  `extractionProvider` reach the model adapter as `"[object Object]"`, made
  `enableSleepSummarizer` truthy whether it was set to true or false, and turned
  `archiveRetentionDays` into `NaN`. All three are honoured now — check your config
  if you had `enableSleepSummarizer: false` and it seemed to run anyway.
- **A summariser reply is no longer automatically a memory.** Refusals ("无法准确
  压缩…"), meta-commentary, questions, over-long replies and text sharing nothing
  with its source are rejected; the group is left untouched and retried next pass.
  The 0.3.x behaviour stored the refusal as a `core` memory.
- **A qualifying group is distilled in batches.** The threshold is absolute while a
  summary covers at most eight rows, so a group of ten to seventeen used to be
  distilled once and leave two to nine rows stranded below the threshold for ever.
- **Filler entities are no longer stored.** `现在`, `什么`, `已经`, `Elapsed` and
  similar were written into the entities column and into the index on almost every
  write. Existing rows were rewritten: 259 filler entities removed from 163 rows,
  and 75 filler index rows dropped.
- **Metabolism is watermark-driven.** `sleepWatermark` (default 50 new recent rows)
  queues a pass after a capture, debounced by `sleepMinIntervalMs` (6 h). The clock
  pass remains as a fallback for vacuum and archive cleanup.

### Added

- **Working LLM calls.** The host `llm` service exposes `stream()`, not
  `complete()`; the caller looked only for `complete` and returned null when it was
  absent, so capture extraction and the nightly summariser had never run. The
  provider is now resolved from the configured model id (`provider` field, not
  `id`), with `extractionProvider` to pin it explicitly.
- **Diagnostics for the LLM path.** Every early return reports a reason —
  `no-llm-service`, `no-route(model=…)`, `error-finish(provider/model)`,
  `call-threw: …` — and the last few land in `meta.lastLlmError`. A feature that
  failed silently had been indistinguishable from one that was never built.
- **`memory_core_forget`**, two calls by design: preview the rows a query would
  retire, then archive the same ids with `confirm: true`. Seeds and the identity
  digest are refused; archiving keeps the seven-day window.
- **`memory_core_update`**: rewrite the text in place, keeping id, `created_at` and
  `origin_ids`, with the same scrubbing and length cap as a fresh write.
- **Correction damping from the owner's words**: `记错了`, `不是这个`, `我说的是`,
  `纠正一下` damp the memories injected on the previous turn (×0.85, restored after
  fifteen minutes) and finally move `recallStats.corrections`.
- **`sleepWatermark` / `sleepMinIntervalMs` / `extractionProvider`.**

### Fixed

- **`memory_core_forget` could not search** — a missing import made the first real
  call answer `searchMemories is not defined`.
- **A summary cut mid-sentence is stored without the cut** — trailing clause
  separators are stripped, and a fragment too short to be a sentence is rejected.
- **A merged row of equal length kept the OLD text**, so an update that only changed
  a value silently kept the previous one.
- **The entity index kept filler entities**, which inflated every group scan.

### Notes

- 432 assertions over 11 suites.
- The console still has four tabs; collapsing it to a single overview is deferred to
  0.4.1 so this release stays a behaviour release.

## 0.3.0 — 2026-11-25

Twenty-five commits and roughly 9,900 added lines since 0.2.0. The theme is
trust: the memory that survives a restart unchanged, cannot be lost to a wrong
similarity score, and can be read back when it is retired.

### Breaking changes

Read these before upgrading; the first is the one that changes what the model
sees on every turn.

- **The always-on block is identity only.** Selection is `pinned = 1` rather
  than "strongest core rows". Capture can no longer produce `core` at all (a
  `记住/必须` hint reaches `weekly`), and captured facts are written at strength
  0.8 instead of the 1.0 that made them instantly eligible. `coreMemoryPinnedOnly:
  false` restores the old selection.
- **The ten seed memories are unpinned.** They remain active, unchanged and
  retrievable; one derived row, `mem_soul_digest`, represents them in the block.
  The unpinning runs once behind `meta.seedPinnedMigrated`.
- **Distillation archives only what it summarised**, and a qualifying group is
  now processed in batches of eight rather than one slice: the threshold is
  absolute, so a group of ten to seventeen used to be distilled once and leave
  two to nine rows stranded below the threshold for ever. At most four batches
  per night; a trailing batch under five rows waits for more instead of becoming
  a permanent fragment.
- **A differing key token no longer retires a row.** Filenames, URLs and numbers
  are compared: a difference means a *different fact*, so the rows coexist. The
  previous release retired the older row, which ate parallel facts and numbered
  series.
- **Retired memories are kept for seven days** (`archiveRetentionDays`) before
  the nightly pass deletes them. Rows archived by an earlier build are stamped
  during migration, so they get the same window.
- **The self-tuning loop is gone.** `evolution.js` is deleted: `correctionTools`
  defaulted to empty, so `recallStats.corrections` was always zero and the loop
  never executed once. `dampFactor` and `timeDecayFactor` are plain configuration
  now. `stats()` no longer returns an `evolution` field.
- **Existing rows longer than 400 characters are not rewritten.** The cap applies
  to new writes only; trimming historical rows is a deliberate manual step.

### Added

- **Correction damping driven by the owner's words.** "记错了", "不是这个",
  "我说的是", "纠正一下" damp the memories injected on the previous turn
  (`strength × dampFactor`, restored after fifteen minutes) and increment
  `recallStats.corrections`. The damping machinery existed but had no signal
  source; false positives cost one memory a short, self-healing dip, while a
  false negative leaves the loop dead.
- **Always-on core memory** as a `systemPrompt` section (`memory:core`, order
  10150, `interpolate: false`), with a selection order that is total so identical
  store state renders identical text and the prompt prefix stays cacheable.
- **Derived soul digest**: one row distilled from the ten seeds, refreshed only
  when missing, so owner edits are never reverted.
- **Progressive disclosure**: a catalogue section listing memories that did not
  fit, plus `memory_core_read` to pull one back on demand.
- **`memory_core_forget` and `memory_core_update`**: manage memory from the
  conversation instead of a panel. Forgetting is two calls — a preview of the
  rows it would retire, then the same ids with `confirm: true` — because "forget
  the thing about Zhang San" may match three rows or five, and only the list says
  which. Seeds and the identity digest are refused; everything is archived, so the
  retention window still applies. Updating rewrites the text in place, keeping the
  id, `created_at` and `origin_ids`, with the same scrubbing and length cap as a
  fresh write.
- **`memory_core_restore`**, so retiring a memory is reversible from the tools
  rather than only from a SQL prompt; `memory_core_read` now says "archived,
  replaced by X" instead of "not found".
- **Nightly-sleep history** in `meta.sleepLog` (last 30 runs) with the scan size,
  threshold, distilled groups and their sizes, and whether a summariser existed.
  Rendered in the console with the same pager as every other list.
- **Memory-sea View**: a dependency-free canvas starfield on a first-class
  Conversation View tab, positioned by the same entity links retrieval uses.
- **Console rework**: lists are rows rather than cards, capped at 12 per page and
  sized to the window, with numbered pages; one spacing and type scale; the View
  takes the whole column instead of leaving the composer docked underneath.
- **`archiveRetentionDays`** (default 7) and the `superseded_by` / `archived_at`
  columns that make a retirement auditable.
- **`enableSleepSummarizer`**: the nightly summariser no longer requires
  `useLlmExtraction`, which also sends every captured turn through the model.
  Distillation needs one call per group at 03:00, not a per-turn cost.
- **`extractionProvider`**: pin the provider route instead of discovering it.
- **Volatile settings are unwrapped generically.** A hand-written key list let
  `extractionProvider` reach the model adapter as `"[object Object]"` and made
  `enableSleepSummarizer` truthy whether it was true or false.
- **Watermark-triggered metabolism.** The pass no longer waits for its one
  scheduled hour: when the recent layer reaches `sleepWatermark` (default 50) a
  distillation is queued right after the capture that filled it, debounced by
  `sleepMinIntervalMs`. The clock pass remains as a fallback for vacuum and
  expired-archive cleanup.
- **The LLM caller speaks the service's actual API.** The host `llm` service
  exposes `stream()`, not `complete()`; the caller looked only for `complete` and
  returned null when it was missing, so capture extraction and the nightly
  summariser both fell back to the heuristic without a word. A streaming
  assembly replaces it, resolving the provider from the configured model id.
- **Cross-process lease** so the nightly pass runs once even when two windows are
  open; taken by both the scheduled and the manual path, released in `finally`.
- **Credential redaction** on write: assigned passwords, one-time verification
  codes and `Authorization: Bearer …` values become `***`, in the body and in the
  entity column.
- **Role policy** (`src/roles.js`): `roles[].enabled` is enforced for capture,
  retrieval, the always-on block and both tools; an agent reads its own namespace
  plus `global`, and `memory_core_read` refuses a cross-role id.
- **Entity confidence** now means something: 1.0 when the entity appears in the
  text, 0.6 when it was inferred, so `graphExpand`'s 0.8 threshold finally filters.

### Changed

- **Retrieval scores the question, not the paste.** Coverage is measured against
  the intent — the last line, or the window ending at the last question mark —
  so a log pasted above the question no longer dilutes it. Politeness prefixes
  are stripped; spaces are deliberately not clause boundaries.
- **Candidate selection** is neutral (by id) with a cap of 4000 and damped
  strength (`strength^0.5`), replacing orderings by strength and by length that
  each dropped the answer once enough rows shared the query's words.
- **FTS trigger** is scoped `OF content, role_id, layer`; a read no longer rewrites
  the index (measured 4.03× → 1.00×).
- **Merges** keep the new text when lengths are equal, raise `pinned` with
  `MAX(pinned, ?)`, and never absorb a value that only differs in a key token.
- **Catalogue ordering** is `pinned, layer, recency, id`, and shapes that name no
  topic (chat openers, bare paths, very short rows) are kept out of it while
  staying readable on demand.
- **`busy_timeout = 5000`** and `withTransaction` around every compound write,
  joining a caller's transaction with a savepoint instead of a nested `BEGIN`.

### Fixed

- **Bridge authentication prefers the injected token.** The cookie gate was
  consulted first and rejected a request before its token was read, so any
  client holding the panel's token but no browser session — a script, a future
  CLI — was locked out. The token is checked first now; the session cookie
  remains the browser's path.
- **Cross-role distillation**: a group mixed two roles' memories, wrote the
  summary into one and purged the other's originals. Groups are keyed by
  `(role_id, entity)`.
- **Capture leaks**: schedule reminders, the elapsed-time trailer, runtime
  snapshots, our own `<memory-recall>` wrapper, and background-job completion
  notices were all stored as memories.
- **The digest could be deleted**: it matched neither the seed pattern nor the
  purge exclusion, so archiving it emptied the always-on block until a restart.
- **Duplicate rows** outside the recent-20 window: an exact-content lookup now
  runs before the similarity scan.
- **Silent truncation** of over-long writes, and silent reverts of the soul
  digest, are both gone.
- Console: `injectCss` never applied a new stylesheet when one already existed;
  the sleep tab read a field the host never sends; `window.__ctx__` published the
  whole host context to the page.
- Tool contracts: every output field is declared, and `memory_core_add_fact` goes
  through the service method so a `core` fact is actually pinned.

### Notes

- Verified across four external review rounds; the review reports live in
  `reports/`.
- 364 assertions over 11 suites.

## 0.2.0 — 2026-11-04

### Added

- **Web management console** (`settings.section` page + session-header button):
  roles & routing, memory graph search, nightly-sleep controls, and system
  introspection, all rendered from the client bundle.
- **Console data bridge** at `POST /dshxf/bridge`: owner-only loopback route
  authenticated through `connection.admit()` (the same session-cookie gate as
  `/api`), with a token fallback for compositions without a connection
  service. Powers stats, search, sleep, souls, and role updates.
- Volatile, console-editable `Config` fields (`roles`, `sleepTimeHour`,
  `extractionModel`) so DSH discovers the plugin's settings namespace; values
  are unwrapped in `apply()`.

### Fixed

- **Client bundle must not export `default`**: the Loader's `unwrapExports()`
  prefers `module.exports.default`, which turned the plugin into a bare
  function and silently dropped `inject: ["slots"]` — the entry activated while
  registering nothing. `apply` + `inject` now stay on the CJS object.
- **Tool output schema mismatch**: `memory_core_retrieve` returned
  `recalled`/`text` and `memory_core_add_fact` returned `merged` without
  declaring them, so the Host's strict `additionalProperties: false` check
  reported failure after the work had already been done. Fields are declared,
  and `memory_core_retrieve` now renders the recalled `<memory-recall>` text
  instead of pointing at the auto-injected block.
- Stable `getSnapshot` fallback and numeric guards in the console, so a missing
  settings scope or number cannot crash the render and get the slot entry
  abdicated.

### Changed

- Tests: 90 checks across engine, load, console, bridge, client-bundle, and
  dist suites; `test-load` now validates every tool result against its schema.

## 0.1.0 — 2026-11-04

### Added

- Dual-track engine: `agent/pre-step` retrieval injection and `session/event`
  turn-end async capture.
- SQLite FTS5 (trigram) storage with bigram similarity scoring and entity
  graph recall.
- Nightly metabolism (entity clustering, distillation, archival) and an
  adaptive evolution loop that tunes retrieval weight and time decay.
- `memory-core` service and the `memory_core_retrieve` / `memory_core_add_fact`
  tools.
