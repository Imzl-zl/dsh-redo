# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This plugin talks to a host that has no compatibility shims, so the DSH version each release was
built against is recorded alongside it.

## [Unreleased]

## [0.11.1] - 2026-12-30

Built and verified against DSH `>=0.3.0-rc.5` with verified graphs for `0.3.0-rc.5`, `0.4.0-rc.1`, and `0.4.0-rc.2`.

### Changed

- **Compatibility matrix narrowed without closing future-host admission.** The declared floor moves to `>=0.3.0-rc.5`, the verified target table keeps `0.3.0-rc.5`, `0.4.0-rc.1`, and `0.4.0-rc.2`, and the root development graph moves to `0.4.0-rc.2`. Higher DSH versions still satisfy the open floor and are allowed to try loading, while remaining outside the verified matrix until they are tested.
- **Workspace-file byte transport is normalized at the client boundary.** C2 reads accept the older `Uint8Array` response as well as `ArrayBuffer` and the browser `Blob` response used by newer DSH workspace-files transports, then pass one `Uint8Array` shape to index evidence parsing. No host-version branch was added.

## [0.11.0] - 2026-12-28

Built and verified against DSH `>=0.3.0-rc.3` (verified graphs: `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-alpha.1`, `0.4.0-alpha.2`, `0.4.0-alpha.3`, `0.4.0-rc.1`; one plugin version, one tarball).

### Added

- **DSH `0.4.0-alpha.2`, `alpha.3`, and `rc.1` targets.** The root development graph moves to `0.4.0-rc.1` (Cordis `4.3.0`, companion Cordis plugins `1.3.0`, React / React DOM `19.3.1`). The target table also pins `alpha.2` and `alpha.3` to Cordis `4.2.2-alpha.4` and companion plugins `1.2.2-alpha.4`.
- **Isolated host-process verification.** Every supported DSH target installed the same tarball in a separate `npx` CLI process and `DSH_HOME`; `verify-tarball` confirmed one SHA and each CLI's composed profile contained the plugin. Exact CLI outcomes are in the verification note; browser coverage is recorded below.
- **Trusted post-Turn file state.** Each snapshot entry records `after` — a content digest read back while the file still carried the version the tool reported through `fs/observed`, a confirmed absence, or an explicit `unknown` with a reason. Restores only put a path back when the current content is that proven post-Turn state.

### Changed

- **Removed a pre-floor `ToolExecution.host` cast.** The field exists in the supported `0.3.0-rc.3` host contract, so execution tracking now reads it directly. The `remote.<namespace>` lookup remains for the supported Cordis `4.2.1` targets.
- **Restores no longer overwrite later manual edits.** The single before / after / current rule replaces the `overwrite` option: current == proven after restores the captured pre-state, current == captured pre-state is reported as already restored (nothing is written), anything else is a conflict, and a path without a proven after is never overwritten. Strict retraction refuses the whole span on any conflict or unproven path; loose restore applies only the safe paths and reports the rest.
- **Multi-Turn merges check chain continuity.** The merged after is the last Turn's proven post-state only while every later Turn's captured pre-state equals the previous Turn's proven post-state; a gap is reported as `chain-broken` instead of being overwritten.
- **Snapshot evidence in the confirmation panel counts only restorable paths.** Paths without a proven post-Turn state (legacy indexes included) are shown as unverifiable and offer no file buttons.
- **The default read-only exemption is now the four built-in tools only.** `read`, `read_image`, `glob`, and `grep` stay exempt; the ToolSearch compatibility names (`tool_search`, `deferred_tool_search`, `mcp_tool_search`) are removed from the default list because those tools do not exist in any supported host version. Other tools stay fail-closed unless the profile lists them in `readOnlyTools`.
- **The proposed tool-declared file-effects contract is closed as not-doing.** Host `ToolDefinition` / `ToolExecution` expose no file-effect field, the MCP bridge drops `annotations` / `readOnlyHint`, `fs` and `sandbox` have no file-change event, and `workspaceChanges` is a display-only turn summary that cannot prove "no change" or restore opaque tools. ADR 0004 is marked closed; explicit `readOnlyTools`, runtime capture, and fail-closed remain the final policy.
- **The confirmation panel previews affected paths.** The client reads the same index files through C2 and groups captured paths as `restore`, `remove`, `unverified`, or `blocked` (masked pre-state or another execution host) behind a native disclosure, with localized copy. Current disk state is still verified by the Host at submit: paths already at the captured pre-state are not rewritten and conflicting paths are skipped (strict retraction refuses the whole action); the browser does not read workspace files or duplicate the Host's identity checks.
- **Seven target graphs and isolated npx hosts re-verified.** Every supported target (`0.3.0-rc.3` through `0.4.0-rc.1`) ran in a fresh isolated dependency graph through typecheck, 395 tests (394 pass, 1 Windows symlink skip), build, and check-build. The same 0.10.0 tarball was installed in each target's own `npx @deepseek-ai/dsh@<version>` process and `DSH_HOME`, checked against the same SHA-256, listed by `--dump-config`, and booted a web server whose page contained `__DSH_REDO_BOOT__` and `dsh-redo`. Those checks cover installation, profile composition, and startup injection only.
- **Real browser GUI flows verified on `0.4.0-rc.1`.** Against an isolated `npx` web process, a temporary workspace, and a local non-official `magpie` gateway (`token-sensenova/deepseek-flash`), Chrome DevTools drove a real send → retract → reload flow, direct regenerate, file creation/edit with the path preview and byte restore, manual-edit conflict refusal with zero writes, shell-only risk warning, read-only turn, and final cold read (135 events, 0 refused). The other six targets remain covered by the isolated graph and web-boot smoke only; mixed file+shell turns, standalone restore-files, retry-files, and older-version GUI flows were not rerun. Reusing a hard-killed isolated `DSH_HOME` first required removing its stale `writer.lock`; without that cleanup the plugin correctly runs as a reader with no snapshot capture or restore entry points.

### Fixed

- **A file edited by the user after an AI turn could be overwritten by the original content on retract.** The restore now treats a current file that is neither the captured pre-state nor the proven post-Turn state as a conflict and leaves it untouched.
- **Retraction Turns are mergeable and pre-apply changes refuse with zero writes.** A strict restore's own writes in the retracting Turn are captured per path (pre-write side, post-write after), so a later retraction of an earlier message can merge through that Turn; legacy indexes with `selfRestored: true` are still refused. The Host now re-runs `planRestore` immediately before writing in `agent/request`, so files changed between confirmation and apply refuse the whole retraction without any file write or replacement.
- **Reasons for an unmergeable path are explicit.** `chain-broken` and `conflict` now say the path was changed outside the captured turns (by the user, another session, or another tool) rather than presenting it as an unverified state.
## [0.10.0] - 2026-12-24

Built and verified against DSH `>=0.3.0-rc.3` (verified graphs: `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-alpha.1`; one plugin version, one tarball).

### Added

- **DSH `0.4.0-alpha.1` and `0.3.0-rc.5` targets.** Root development graph moves to `0.4.0-alpha.1` (cordis `4.2.2-alpha.3`, companion `cordis-plugin-*` `1.2.2-alpha.3`, React / React DOM `19.3.1`). `TARGETS` now holds the `0.3.0-rc.3` .. `0.4.0-alpha.1` release graphs, each pinned to its exact cordis and React pair.
- **Verified with the real DSH CLI.** The same `dsh-redo` tarball was installed into an isolated `DSH_HOME` with `@deepseek-ai/dsh@0.4.0-alpha.1`'s `dsh plugin add`, then loaded by `dsh web`: the plugin served its client bundle and `__DSH_REDO_BOOT__`, and a live text round completed send → retract (hidden turn + composer prefill, surviving refresh) → resend → regenerate through the host `remote:commands` namespace. Session logs checked clean (`0 refused`). File-snapshot restore is covered by the automated C2/index/restore tests, not by this text-only GUI run.

### Changed

- **Compatibility contract is now the floor range `engines.dsh: ">=0.3.0-rc.3"`.** DSH evaluates it with `includePrerelease: true`, so later alphas and releases are admitted without a manifest edit; a new host update no longer fails with the incompatibility refusal just because the exact union did not name it. `scripts/dsh-targets.mjs` still pins every verified release's dependency graph for CI, requires the floor and newest rows to be `verified`, and rejects any manifest that widens or narrows the declared floor.
- **Client Remote namespaces no longer rely on dotted associated `inject` keys.** `src/client/remote-namespace.ts` resolves `remote:commands` / `remote:workspaceFiles` (cordis `4.2.2+`) first and falls back to `remote.commands` / `remote.workspaceFiles` (cordis `4.2.1`) through `ctx.get()`. The top-level client `inject` no longer declares `remote.commands`, and the optional `remote.workspaceFiles` fiber is gone: a cordis that drops the temporary dot-to-colon normalizer can no longer keep the plugin fiber pending or unresolved.

### Fixed

- **DSH `0.4.0-alpha.1` refused to load the plugin with `engines.dsh` mismatch.** The manifest's exact union ended at `0.3.0-rc.4`; the floor range admits `0.4.0-alpha.1` and future alphas.

## [0.9.0] - 2026-12-21

Built and verified against DSH `0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4` (one plugin version, one tarball).

### Added

- **Confirmation panel names tools whose file changes were not captured.**
  `TurnCoverage.opaqueTools` now flows through `combineRange` → `queryIndexEvidence` → `resolveConfirmPolicy` into the confirmation panel, deduplicated in Turn and first-seen order. Real tool names (`pwsh`, any `mcp__<server>__<tool>`) render as compact single-line monospace chips; more than three tools or an identifier longer than 32 characters gets a keyboard-operable disclosure with the complete list. Copy only states that these tools may have changed files and that no snapshot exists; it never claims files were restored. Partial spans keep only `Restore captured files only` + conversation-only, and zero-candidate `no-snapshot`/`swept`/`corrupt` spans hide guaranteed-to-fail file buttons while still naming the readable unobserved tools.
- **Temporary ToolSearch compatibility in `config.readOnlyTools`.**
  `tool_search`, `deferred_tool_search`, and `mcp_tool_search` join the default read-only names so the search call itself is not reported as opaque; a deferred `mcp__…` tool that actually runs is still recorded. Set `readOnlyTools: []` to disable name-based exemptions completely. Runtime `fs/*-intent` / `fs/observed` capture and fail-closed handling for every other tool are unchanged.

### Changed

- **Explicit read-only names remain the current policy.**
  ADR 0004 (tool-declared workspace file effects) is recorded as pending the DSH host exposing a native `ToolDefinition` contract; the plugin does not ship a plugin-owned `dsh-redo/tool-effects` symbol contract. Collaboration docs moved to `docs/adr/` and `docs/agents/`.
- **Tighter confirmation copy** (`zh`/`en`): `以下工具可能改动了文件，但没有快照，无法自动还原` and `仅捕获 {count} 个文件；以下工具可能改动了文件但没有快照，无法联动撤回`.

### Fixed

- **Readable zero-candidate corrupt indexes keep their integrity.** `queryIndexEvidence` preserves `integrity.kind === 'corrupt'` even when no snapshot entries were found, and `swept`/`corrupt` states carry readable `opaqueTools` through to the panel instead of falling back to a generic note.

Verified: full `typecheck`, `test` (358 cases, 357 pass, 1 Windows symlink skip), `build`, `check-build`, `check-contract`, and `git diff --check` pass on the final tree. Isolated `0.3.0-rc.4` Web GUI (`npx`, separate `DSH_HOME`, tarball install) end-to-end: a `pwsh` turn produced `opaqueTools: ["pwsh"]` and the confirmation panel named `pwsh` with only `Cancel` / `Retract`; a `write` + `pwsh` turn produced one captured file plus `opaqueTools: ["pwsh"]` and partial mode (`Restore captured files only` / `Cancel` / `Conversation only`, strict restore hidden).

## [0.8.3] - 2026-12-18

Built and verified against DSH `0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4` (one plugin version, one tarball).

### Added

- **DSH `0.3.0-rc.4` support.**
  Added `0.3.0-rc.4` (Cordis `4.2.1` + companion `cordis-plugin-*` `1.2.1` + React `19.3.1`) to the verified target table and root dev graph (`engines.dsh = "0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4"`). The release delta from rc.3 is only the `tool-bash` optional runtime-description backport and terminal card rendering; no plugin-facing surface changed. Verified full `typecheck` / `test` (353 cases, 352 pass, 1 Windows symlink skip) / `build` / `check-build` / `check-contract`, plus isolated `0.3.0-rc.4` Web GUI end-to-end with one tarball installed directly (zero `allow-version` exemption): `conversation.chat.user-actions` rendered native `重新生成` / `撤回` buttons, anchored confirmation showed `可还原 1 个文件`, strict retract-and-restore deleted the newly created test file, original text refilled with focus in composer, turn hidden after refresh, regenerate wrote one replacement + one `request/header` and completed, 0 console errors/warnings, and `check-sessions` 80 events / 0 refused.

## [0.8.2] - 2026-12-17

Built and verified against DSH `0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3` (one plugin version, one tarball).

### Added

- **DSH `0.3.0-rc.3` support.**
  Added `0.3.0-rc.3` (Cordis `4.2.1` + companion `cordis-plugin-*` `1.2.1` + React `19.3.1`) to the verified target table and root dev graph (`engines.dsh = "0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3"`). Verified full `typecheck` / `test` (353 cases, 352 pass, 1 Windows symlink skip) / `build` / `check-build` / `check-contract`, plus isolated `0.3.0-rc.3` Web GUI end-to-end: direct tarball install with zero `allow-version` exemption, anchored confirmation popover (right-aligned 6 px below the clicked button, `data-side="bottom" data-align="end"`, C2 evidence "可还原 1 个文件", empty input dock), strict retract-and-restore deleting the newly created test file, original text refilled with focus in composer, turn hidden and still hidden after refresh, regenerate popover with file-restore options, `Escape` closing and returning focus to the trigger button, 0 console errors/warnings, and `check-sessions` 53 events / 0 refused.

### Fixed

- **Companion `@deepseek-ai/cordis-plugin-{group,include,loader}` versions pinned in the target table.**
  Fresh `npm install` in the compatibility matrix previously resolved newer companion patches (`1.2.1`) whose peer range (`cordis@~4.2.1`) conflicted with the pinned `cordis@4.2.0`, failing `dsh 0.3.0-rc.1` / `0.3.0-rc.2` CI jobs with `ERESOLVE`. Each target row now pins its matching companion plugin version (`1.2.0` for rc.1/rc.2, `1.1.0` for rc.5, `1.2.1` for rc.3) and the contract gate checks it.

## [0.8.1] - 2026-12-16

Built and verified against DSH `0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2` (one plugin version, one tarball).

### Changed

- **Anchored confirmation popover right beside the clicked trigger button (`src/client/popover-position.ts`, `src/client/components.tsx`, `src/client/styles.ts`).**
  Clicking `↶ Retract` or `↻ Regenerate` now portals a compact confirmation popover directly beneath the clicked button instead of forcing diagonal pointer travel from the top-right user bubble down to the bottom-left input dock:
  - Triggers on the right half of the viewport (`conversation.chat.user-actions`) right-align to the button; left-side `conversation.chat.turnTail` triggers left-align. Automatically flips upward near the bottom edge, clamps inside viewport margins on narrow screens, and repositions via `ResizeObserver` when asynchronous C2 snapshot evidence expands the card.
  - Supports outside-click dismissal, re-clicking the active trigger button to toggle closed, and `Escape` dismissal returning focus to the trigger button without scrolling.
  - Falls back smoothly to `conversation.input.dock` (with a one-line target quote) if no trigger anchor is connected or the anchor detaches while open.
- **Right-aligned confirmation button order & clean surface split.**
  Action buttons are now ordered `[Cancel] [Confirm]` right-aligned directly under the pointer (with loose `Restore files only` separated to the left when available). `conversation.input.dock` now stays clean during confirmation and focuses solely on running status, post-retraction composer recovery, and dismissible result/error feedback.

## [0.8.0] - 2026-12-15

Built and verified against DSH `0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2` (one plugin version, one tarball, capability-driven slot selection with zero host-version checks).

### Added

- **DSH `0.3.0-rc.2` support.**
  Added `0.3.0-rc.2` (Cordis `4.2.0` + React `19.3.1`) as the root verified target alongside `0.3.0-rc.1` and `0.2.2-rc.5` (`engines.dsh = "0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2"`). Verified full `typecheck` / `test` (345 cases) / `build` on both `0.3.0-rc.2` and isolated `0.2.2-rc.5` dependency graphs, plus isolated `0.3.0-rc.2` Web GUI end-to-end testing (including `check-sessions` 0 refused).

- **Capability-driven `conversation.chat.user-actions` entry with automatic `turnTail` fallback (`seat-arbitration.ts`, `components.tsx`).**
  Subscribes to `conversation.chat.user-actions` through the host's official `slots.inject` declaration lifecycle (identical on both `0.3.0-rc.1` and `0.2.2-rc.5`):
  - On `0.3.0-rc.1` (slot declared), `RedoUserActions` renders native 28×28 icon buttons (`↻ Regenerate`, `↶ Retract`) directly beside the user bubble's clock and copy icon (including failed/unanswered turns), keeps hover-hidden rows visible via `data-action-ongoing`, and uses a per-`ChatSnapshot` `WeakMap` index for O(1) lookup with 0 rerenders during assistant streaming; `RedoTurnTail` subscribes to `SeatPresence` and returns `null` so zero duplicate buttons appear.
  - On `0.2.2-rc.5` (slot absent) or custom `user` renderers without that slot, `RedoTurnTail` renders the fallback action rows automatically with zero semver checks or `try/catch` probes.
- **Single 7-mode confirmation decision table (`src/client/confirm-policy.ts`).**
  `resolveConfirmPolicy(pending, evidence)` drives all confirmation buttons and notes (`none` / `checking` / `available` / `clean` / `partial` / `unrestorable` / `unknown`): `fileChanges === 'none'` skips C2 `readBytes` entirely; `checking` avoids flashing red file-restore buttons before C2 responds; `no-snapshot` (`plain` or `tools-without-capture`) and zero-candidate `swept`/`corrupt` spans hide guaranteed-to-fail file buttons; `partial` hides the strict combined button and keeps conversation-only + loose `Restore captured files only`.
- **Structured Host refusal parsing and bilingual localization (`parseHostRefusal` in `src/protocol.ts`, `localizeFailure` in `src/client/confirm-policy.ts`).**
  Host keeps readable English logs/CLI text while the browser renders concise `zh`/`en` messages for recognized refusals and passes unknown text through verbatim.
- **Explicit configurable `config.readOnlyTools` (`src/config.ts`).**
  Defaults to the four source-verified read-only file/search tools `['read', 'read_image', 'glob', 'grep']` so read/search Turns and mixed `grep`+`edit` Turns stay provably complete; set `readOnlyTools: []` in the profile config to disable name-based exemption completely. `bash`, `pwsh`, `run_code`, `str_replace_editor`, MCP, and unknown tools remain fail-closed.

### Changed

- **Unified sticky confirmation surface in `conversation.input.dock`.**
  Removed the duplicate `RedoInlinePanel` inside `turnTail`; confirmations (with one-line target quote and `preventScroll` focus / `Escape` cancel), running placeholder, post-retraction recovery, and all pre-/post-commit feedback now live in `RedoOperationPanel` above the composer card.
- **Tool execution tracking moved from `tools/pre-execute` to `tools/execute` (`{ prepend: true }`, `src/tool-tracker.ts`).**
  Calls denied by approval/guards or cancelled before dispatch no longer pollute `coverage.opaqueTools`, and earlier `tools/pre-execute` listeners that short-circuit to `{ kind: 'allow' }` no longer bypass execution binding or miss file-write captures.
- **Modular decomposition of Host and Client entrypoints (S15).**
  Split `src/index.ts` (1836 → 612 lines) into `src/config.ts`, `src/tool-tracker.ts`, `src/rewind.ts`, and a thin root; split `src/client/index.tsx` (2494 → 528 lines) into `confirm-policy.ts`, `chat-targets.ts`, `seat-arbitration.ts`, `visibility.ts`, `feeds.ts`, `components.tsx`, `styles.ts`, and a thin root.

### Fixed

- **Zero-candidate corrupt indexes preserve `integrity.kind === 'corrupt'` in `queryIndexEvidence`.**
  Previously flattened into `{ kind: 'unknown' }`, which prevented the confirmation policy from hiding dead-end restore buttons on unreadable spans.

## [0.7.1] - 2026-12-14

Built and verified against DSH `0.2.2-rc.5 || 0.3.0-rc.1`.

### Changed

- **Confirmations now open in place right below the clicked Turn.** Clicking `撤回` or `重新生成` expands the
  compact confirmation card directly inside that Turn's `conversation.chat.turnTail` (6px below the buttons,
  aligned to the transcript column) instead of jumping down to the bottom composer dock, eliminating long
  pointer travel on multi-turn chats. Cancelling also keeps scroll position instead of pulling focus to the
  bottom composer.
- **Anchored vs. post-commit outcomes stay separated cleanly.** Restore-only results and pre-commit failures
  stay in place beneath the clicked Turn; recovered text/images (`recovery`) and post-commit failures whose
  Turn already left the timeline continue to render in `conversation.input.dock` above the composer.

## [0.7.0] - 2026-12-14

Built and verified against DSH `0.2.2-rc.5 || 0.3.0-rc.1` (one plugin version, one tarball, no host-version branches).

### Compact, native-aligned UI & clean console

- **Minimal confirmation bar aligned to the composer card.** `RedoOperationPanel` in `conversation.input.dock`
  now matches the host composer width (`--dsh-composer-card-max-width` / `--dsh-composer-side-clearance`),
  replaces the 3-bullet disclaimer list and secondary link row with a single plain-language file-status
  clause, puts all choices on one action row (`Retract & restore files` / `Conversation only` /
  `Restore files only` / right-aligned `Cancel`), and shows a single-line message quote only when retracting
  an earlier turn. Plain-text retractions collapse to one compact inline row.
- **No repeated prompt on single-message Turn tails.** `conversation.chat.turnTail` renders only two compact
  icon+label buttons (`Regenerate`, `Retract`) when a Turn has one direct human message, reserving numbered
  summaries for multi-message Turns.
- **No false `Conversation is not assembled` warning on brand-new sessions.** `warnUnassembled` now ignores
  sessions whose event window only holds startup metadata (`permission/preset`, `sandbox/mode`,
  `approval/policy`, `session/end-seed`) and no conversation events yet; verified at 0 console errors and 0
  warnings on both `0.3.0-rc.1` and `0.2.2-rc.5`.

### One artifact, two hosts (2026-12-14)

- **The common seats replace the version-specific UI.** The browser half now appends its actions through
  `conversation.chat.turnTail` and renders the confirmation/recovery panel plus the hidden visibility
  coordinator in `conversation.input.dock`. Both seats exist in `0.2.2-rc.5` and `0.3.0-rc.1`; the old
  `conversation.chat.user-actions` / `conversation.composer.dock` registrations are gone, so the same
  artifact no longer depends on a seat one supported host lacks. The official user bubble, clock, copy,
  `user.before` chain and third-party user actions are untouched.
- **A Turn tail names messages, never the tail-closing seq.** The seat reads the Turn's direct human messages
  from the host Chat location index (`kind: 'user'`, durable id and seq), so a goal round renders nothing,
  a failed/unanswered Turn still exposes its message's actions (the host renders a turn-tail on
  `turn/end`), and a Turn with several human messages lists each with its own action row. `owner.seq`
  (the tail-closing seq: a settled assistant message's seq when one exists, otherwise the tail node's) is
  never the user message's seq and is never used as a retraction target. Regression tests cover
  0/1/many messages, the owner Turn selection, steering/context/hidden/synthetic nodes, the closing seq,
  and the one-operation-at-a-time rule.
- **The same tarball runs on both hosts.** The Step-2 build of `dsh-redo-0.6.2.tgz` was installed in
  isolated `0.2.2-rc.5` and `0.3.0-rc.1` profiles. Both rendered the Turn-tail actions, opened the
  `input.dock` confirmation with C2 evidence, retracted and restored a file (text back in the composer,
  caret at the end), kept the Turn hidden across reloads, and regenerated through one Host command with
  one model request in the completed new Turn. rc.5 needed the official `allow-version` exemption because
  the manifest had not been widened yet. After the explicit `readAttachment` byte copy and the contract
  change, the final tarball was installed in **fresh** profiles on both hosts; rc.5 needed **no**
  exemption, both profiles recorded the same digest, both pages loaded the client bundle and the C2 boot
  row, and the installed `lib/client.js` matches the repository bundle byte-for-byte. The final artifact
  differs from the Step-2 build only in that byte copy, so the full interaction loop was not repeated on
  it; the isolated load checks were.
- **The contract is now the verified exact union.** `0.2.2-rc.5` is `verified` in the target table, and
  `engines.dsh` is `0.2.2-rc.5 || 0.3.0-rc.1`. The manifest test now refuses an undeclared exact version
  and a range, and accepts only the verified union.

### Host activation and build gates (working tree, S14 preparation)

- **Real Cordis activation, not a hand-written context.** `test/activation.test.ts` loads the plugin into the
  vendored `@deepseek-ai/cordis`: services are registered with `ctx.reflect.provide`, the plugin is loaded
  with `ctx.plugin({ name, apply, inject })`, and the assertions are about what the process did — the fiber
  reaches ACTIVE, the startup row arrives through a real `ctx.emit('webserver/index-inject', …)` (owner gets
  the store root, a non-owner gets `null`), the writer lock names this pid, and disposal releases it and
  leaves the fiber DISPOSED. A second activation on the same home activates as a **reader** and cannot remove
  the first instance's lock. Two failure classes were re-injected to prove the test can see them: adding an
  `inject` name nobody provides leaves the fiber pending (both tests red), and skipping the lock release makes
  disposal leak it (red). The activation test also captures the command definition the plugin registers and
  types it as the host's own `CommandDefinition`: exactly one registration, the discovery text and input hint
  it ships, and a malformed invocation answered with a `{kind:'error'}` result instead of a throw. Renaming
  the command and turning that refusal into a throw each turned the test red.

- **The shipped bundles are checked for the C2 contract, not just for imports.** `scripts/check-build.mjs`
  now also asserts that `lib/index.js` still registers `webserver/index-inject` and mentions
  `__DSH_REDO_BOOT__`, that `lib/client.js` reads that global, and that the browser half imports no `node:`
  builtin. Each of the three was verified by breaking the built file on purpose: dropping the event name,
  renaming the global, and appending `import('node:path')` each made the gate exit 1 with its own message.
  This matters because a tree-shaken or mis-routed bundle would otherwise look healthy — the row simply
  would never be published, or the page's evidence would always be `unknown`.

### Compatibility contract (working tree, S01)

- **The dual-target table is the single source for the manifest, the pins and CI (S01, table half).**
  `scripts/dsh-targets.mjs` lists each host target with the cordis/React graph that release fixes, and marks it
  `verified` only when the same tarball has been loaded in that graph. `engines.dsh` must name exactly the
  verified set — one exact version or an exact union — and every `@deepseek-ai/*` dev dependency is pinned to the
  root target. A candidate can never be declared by editing the manifest alone, and a range is refused (DSH
  evaluates ranges with `includePrerelease`, so a range would admit releases nobody ran). The rule now runs both
  as the CI gate and inside `npm test`, from one function. `scripts/pin-dsh-deps.mjs --target <dsh>` reads the same
  table, so a pin cannot invent a cordis/React combination the table does not name, and it no longer rewrites
  `engines.dsh` — a local experiment must not edit the claim the package ships. The CI compatibility matrix is
  generated from the table too, and a `candidate` row runs with `continue-on-error` so a failure there is
  evidence, not a release blocker.
- **The candidate graph is missing a package, and the table says so.** Registry metadata (no install) shows
  `@deepseek-ai/dsh-session-store` has no `0.2.2-rc.*` release at all — its published versions jump from
  `0.0.0-stage` to `0.2.3-alpha.4` — so a 0.2.2-rc.5 dev-dependency graph that included it could not install.
  The row now lists it in `omit` with the reason, and `pinManifest` removes it (one named package, not a
  quietly thinner graph: the other 20 `@deepseek-ai/dsh*` pins move to the target). This plugin imports
  nothing from that package, so nothing is being hidden — and pinning another version would have been a mixed
  graph pretending to be one release.

> These entries describe the working tree, not a published release. The first hardening implementation
> has historical green tests, but remaining recovery, index coverage and real activation gaps are tracked
> in the [single-plugin / dual-host plan](<docs/plans/2026-12-13-single-plugin-dual-host.md>).
> **One plugin version and the same tarball support both host targets**, with common public UI seats and a
> plugin-owned C2 bootstrap/read path. The manifest now names the verified exact union, and the same tarball
> was loaded and exercised in both hosts on 2026-12-14. Pixel/Lexical, Node 24 and POSIX remain unverified.

### Snapshot index integrity and recovery hand-off (working tree, 2026-12-13)

- **An index is now parsed by one shared, strict decoder (S08).** `src/index-format.ts` is pure (no Node
  builtin, no host import) so the host and the browser half read the same files with the same rules: a
  copy digest must be 64 lowercase hex characters, a `size` must be a bounded integer, an entry path must
  be absolute, duplicate paths are rejected, and a half-written `coverage` record is not adopted. A
  malformed index is `corrupt` — never "this Turn changed nothing".
- **Reading a copy verifies that it is what its index says (S08).** `readCopy` opens the object, requires a
  regular file, requires the announced size, reads at most it, and recomputes SHA-256. A mismatch is
  reported as `bad-copy` in the restore report and the file is left alone, instead of writing bytes that
  never belonged there. A digest that is not an address is refused before any path is built.
- **A sweep no longer deletes copies an unreadable index might reference (S08).** If a surviving index
  cannot be read, the copy phase is skipped for that store and reported as `unreadableIndexes`; the next
  healthy sweep collects them. A failed index write also removes its own temporary file.
- **Every Turn's index states what its tools could change (S09).** The record carries `coverage`
  (`observedFromStart`, `opaqueTools`, `selfRestored`, `lateWrites`), and completeness is decided from
  that fact for records with or without entries. A Turn that edited files through a file tool **and**
  ran a tool that showed no `fs` activity (a shell command, a spawn-backed search) is now honestly
  `unknown` and names the tool, instead of passing as a complete restore. An execution is bound to the
  Turn that started it, so a tool that finishes late is not credited to the next Turn.
- **Closing a Turn and downgrading it share one write chain (S10).** The close is queued synchronously
  when the Turn ends — before it waits for its captures — so a range read either waits for the index or
  sees it. The late-write downgrade re-reads the record **inside** that chain, so a queued publish can no
  longer overwrite it, and a capture that arrives after sealing is counted and makes the record
  `lateWrites` instead of being silently dropped.
- **A recovery payload is tied to a stated phase, not to "did the message carry images" (S03).** A
  failure says whether the message had already left the log; a pure-text retraction whose re-send failed
  keeps its text, an unreadable image before the permanent step hands nothing back, and a throw from the
  prompt is treated like a rejection.
- **Adoption is guarded by a composer CAS (S04).** Automatic adoption requires the same Session
  generation, a plain composer phase, the same `draftRev` and the same attachment set as the
  confirmation; an edit that was later cleared does not re-earn the right to overwrite. Drafts are
  created once per payload and reused on a retry, and a composer that did not take the text keeps the
  payload with an explicit reason instead of reporting success.
- **The Session operation state machine no longer lets a new action drop unhandled content (S05).** A
  pending recovery blocks a new confirmation; the panel renders a block-level busy placeholder while an
  action runs and gives every feedback line an explicit close, with no timer.
- **Restores are bound to the file they planned (S07).** A plan records the last component's `dev` + `ino`,
  so a same-named file that appeared after the pre-flight is reported as a conflict instead of being
  overwritten — even when its bytes happen to match. Existing files are opened **without** truncation,
  the identity is re-read through that same handle, the conflict decision reads the current bytes through
  it, and the write truncates and writes through it; a path the plan recorded as absent is created
  exclusively, so a file somebody re-created is never replaced. Deletion still re-verifies the parent
  chain and the target identity.
- **A command settles on its own turn, and a cancelled pass keeps its report (S11).** The command races
  its outcome against **this** turn's `turn/end` (or disposal) instead of waiting for global idleness,
  with only a bounded one-macrotask drain so a fresh click does not read "still answering". A restored
  turn that a user message or goal round runs next can no longer hold the command. Cancellation during
  the apply stops the pass and returns the counts it reached (`stopped: 'cancelled'`) instead of throwing
  them away, and the retraction hook refuses to write a replacement over a partial or cancelled restore.
- **Regeneration is the Host's own mode, not a client prompt (S06).** `/redo <seq> retry` and
  `/redo <seq> retry-files` retract and then send the target's own durable content: the Host reads the
  message back from the log, mints a new message id, writes the replacement from the loop's request hook
  and lets the turn finish, so the regeneration is exactly **one** model request. The client no longer
  calls `prompt(..., 'queue')`, no longer base64-encodes images over the wire, no longer mints a
  `redo:`-prefixed request id, and no longer needs a local `running` check to decide queue semantics.
  The command distinguishes "refused before anything changed" from "rewound but the new message was not
  admitted": in the second case it returns a fixed marker line and the panel hands the original text back
  (the bytes were never read here, so the payload is text-only and says so).
- **One store, one writer process (S12).** Acquisition is an exclusive create of `writer.lock` inside the
  store root, so the filesystem decides the winner; a process that finds it held — or that cannot create
  it for any other reason (permissions, an unsupported filesystem) — is a **reader**: it captures
  nothing, publishes no index, sweeps nothing, and refuses every file restore with a message naming the
  owner, instead of racing another Host's sweep. Release compares its own token and never removes
  somebody else's lock, and it waits for queued index writes first. A lock left by a crashed Host is
  reclaimed only by `scripts/store-writer.mjs` (`status` / `unlock --token`), which refuses a live pid, a
  different host, or an unreadable record. No TTL, no heartbeat, no second writer.
- **Claims, readers and discovery are paired (S13).** Each coordinator now registers its own reader pair
  on each flow it marks, so a second mount (or a re-render with new reader identities) is actually
  observed instead of only refreshing the first mount's readers — and a release removes exactly what that
  claim installed, which is what stops one coordinator unpicking another's marks. Flow discovery is **one
  observer per conversation wrapper**, retained independently of the table revision (it used to be one
  per coordinator, recreated on every revision), and the flow search starts at that wrapper instead of
  `document`. A coordinator outside a conversation wrapper no longer marks anything, because a dock that
  is not inside a Session's conversation cannot own its flows.
- **The page learns the store root from the Host, and the index evidence engine reads it (S02, first half).**
  The Host pushes one `global` row into the official `webserver/index-inject` table: `__DSH_REDO_BOOT__`
  carries `{schema: 1, snapshotRoot, pathSeparator}` for the **owner** page only, and `null` for any other
  peer or a Host without a home — no credentials, no profile configuration, no index content, and no
  authorization implied (every read still goes through the Session's own ACL). `parseBootInfo` refuses
  anything off-format or non-absolute rather than trusting a partially right value.
  `src/client/index-evidence.ts` turns one Session file-read channel into index evidence with the Host's own
  decoder and completeness rule: at most 128 indexes, 1 MiB each, 8 MiB total, 4 concurrent reads, 8 s, one
  `AbortController` per confirmation, page-offset continuity checked, and four answers (`available`,
  `partial`, `no-snapshot` with a plain/tools reason, `unknown`). A refused read, a moved file, a budget or
  a deadline answers `unknown` — never "there are no snapshots".
- **The page's read path is wired to those two pieces (S02, still not displayed).** `src/client/index-source.ts`
  reads `__DSH_REDO_BOOT__` through `parseBootInfo`, joins a store-relative address with the separator the
  Host reported, and turns the client's Session-scoped `workspaceFiles` service into the page reader: one
  `scopeOf` per query, byte windows through `readBytes`, `workspace-file/not-found` as `missing`, every
  other refusal as `denied` with its reason. The service is looked up defensively instead of injected —
  a required `inject` entry would keep the whole client plugin pending in a composition without it — so a
  page that has no root or no service gets a reader that refuses every file, which the engine reports as
  `unknown`. The confirmation panel does not show this evidence yet.
- **The two halves of C2 are now tested where they meet.** `test/index-c2.test.ts` has the Host's own
  `TurnCapture` write a real index under a real store root, then has `queryIndexEvidence` read it back
  through `makeReadPage`: the page addresses the file the Host wrote, pages it a byte at a time, and answers
  `available` with one candidate. A store root the page was not given answers `unknown` (never "no
  snapshots"), a valid retention boundary answers `swept` with the retention reason, the Session scope is
  authorized once per query, and two Sessions in one store never see each other. The fake file service now
  enforces the Session scope the way the Remote does, so forcing one Session's scope onto another's path
  turns that test red instead of passing silently. Two behaviours were pinned while writing it: a swept span
  with nothing left to restore answers `unknown` rather than "nothing changed", and the read path's
  missing-file contract is the Remote's coded error (`workspace-file/not-found`), not a bare `ENOENT`.
- **One index can be larger than one page, and the page loop is what reads it.** A 1500-entry index reads
  identically through a 256 KiB page and through 4 KiB pages (paging spends the budget, it never decides
  correctness), while a total-bytes budget below the file's size answers `unknown` instead of decoding a
  truncated record. Two queries over one Session run side by side: the overlapping span reports distinct
  paths, not entries. Stopping the page loop after its first page turns the first case red.
- **Cancelling a confirmation also clears its evidence.** `SessionOperations.cancel()` cleared `pending` but
  left the published `evidence` in the snapshot, so a closed confirmation's span could still be read by
  anything that renders without a pending action. The rule "evidence describes the span it was asked for"
  now lives at the mouth of the store (`open`/`cancel`/`attachEvidence`), and four direct tests pin it: the
  open confirmation receives it, a replaced one does not, a late answer after cancel cannot resurrect it, and
  a new confirmation starts empty. Restoring the old `cancel()` turns one of them red.
- **A transport that serves empty pages cannot hang the query.** The page loop already stopped on a page that
  returns no bytes without reaching EOF; that guard was only in the implementation, so a test now pins it:
  a reader that answers one real page and then empty non-EOF pages must end the query as `unknown`
  ("served an empty page before EOF") instead of requesting the same offset forever. The assertion is a race
  against a 2 s timer, so a regression shows up as a failing test rather than a hung suite. Its wording was
  mutated to prove the assertion is live; the guard itself is not mutated on purpose — removing it spins the
  loop, which is the failure the test exists to catch.
- **A cancelled query says it was cancelled.** The first abort test found a real wart: aborting while the
  retention boundary was being read reported "the retention boundary could not be read (This operation was
  aborted)" — blaming a file the read never finished. The engine now answers `unknown` with "the query was
  cancelled" whenever the signal is aborted, whether the cancel lands on the boundary or on an index page.
  Both paths are pinned, together with "no page is requested after the abort" and "a fresh query on the same
  store still answers `available`". Removing that check turns the test red.
- **The confirmation panel shows what the page read (S02 complete).** Opening a confirmation starts **one**
  evidence query with its own `AbortController`; a second confirmation, a cancel, or running the action
  aborts it, and a late answer for a replaced confirmation is dropped. The panel adds one line: how many
  paths have a captured pre-state (`available`), that the evidence covers only part of the span
  (`partial`), or that the page cannot confirm it (`unknown`) — each phrased as evidence, not as a restore
  promise, and a `no-snapshot` span adds nothing because the file-evidence line already says it. A span the
  window cannot name answers `unknown` instead of borrowing the message seq as a Turn.

### First hardening implementation (2026-12-13; remaining acceptance tracked separately)

- **One destructive operation per agent, claimed before the first `await` (R1).** Retract,
  retract-with-restore and restore-only now share one agent-level operation token; a second click is
  refused explicitly instead of queuing behind a registration the first click is about to overwrite.
  The token is released by compare-and-delete, so a late cleanup cannot drop a newer operation, and
  queue cleanup removes only this run's own message id — a user's queued prompt or steering is never
  cleared. Every fact the synchronous prologue granted is re-read after the read-only pass and before
  the wake is queued. Restore-only runs on the public `Agent.runMaintenance` boundary, so it cannot
  interleave with a Turn and still opens no turn.
- **A legal request listener that returns without `next()` no longer bypasses the retraction (R2).**
  `agent/request` is registered with `{ prepend: true }` and continues the chain itself; whether the
  downstream returns a config, skips the chain, or throws, the replacement is written, the turn is
  cancelled, and the command is settled. Real-loop evidence counts adapter calls directly: the
  sentinel never lands, no request header is written, and no `agent/error` appears.
- **A retraction can no longer write through a parent junction or symlink (R3).** Pre-flight checks
  the whole directory chain, the plan carries each directory's `dev`+`ino` identity, and the apply
  step re-verifies immediately before each write or delete — including `absent` removals. Node has no
  `openat`, so the residual verification-to-write window is documented rather than claimed away.
- **A recycled or unprovable snapshot range can no longer pass as a complete strict restore (R4).**
  Every closed Turn now writes an index (an empty record still records whether the Turn ran a tool),
  and retention persists a session boundary atomically **before** deleting any index. A ranged read
  reports `complete` / `swept` / `unknown` / `corrupt`; strict restore refuses with zero file writes,
  zero replacement and zero new turns when completeness cannot be proved, and loose restore reports
  `range incomplete: …` instead of a clean count line. Older indexes stay readable, and their missing
  fields read as unknown — never as "unchanged".
- **A batch that carries a user message is never authored by this plugin.** When a retraction's
  wake shares a batch with what the user sent, the internal sentinel is removed from the batch **in
  place** and the pre-step chain continues, so the loop's default decision (runtime-context assembly)
  and every later `agent/pre-step` listener still run. Returning an `enter` decision there would
  have made this plugin the author of a user's turn and silently disabled context/policy/gate
  listeners registered after it.
- **"No tool ran, so nothing changed" is only claimed for a Turn the plugin actually watched.** Tool
  activity is now recorded from `tools/pre-execute` against the Session's own `turn/start`/`turn/end`
  boundaries instead of this plugin's pre-step, an unobserved Turn is recorded as `unknown` rather
  than `false`, and a write that arrives after its Turn closed downgrades that record to `unknown`
  instead of vanishing into a capture that would never be published. A Turn whose own retraction wrote
  files through its restore is recorded as `unknown` too: those writes never pass the capture hooks, so
  a wider later retraction must not certify them as absent.
- **A closing capture is protected until its index is published (R5).** Captures move from `open` to
  `closing` synchronously and leave `closing` only when the index write settles, so no sweep can see a
  copy that is neither open nor closing nor named on disk. Object writes, index publication and sweeps
  share an in-process store lock, a failed close releases protection and reports, and cross-process
  sharing of one `$DSH_HOME` remains unimplemented and documented.
- **A composer recovery panel now survives the message row (R6); the remaining draft-CAS and text-only/error recovery gaps are tracked in S03–S05.**
  Confirmation, file choices, errors and the recovery payload moved to a block-level panel on
  `conversation.composer.dock`; the message row only opens it. Recovered text and images are adopted
  only when the composer was empty at confirmation time and still is — a draft typed meanwhile gets an
  explicit "adopt recovered content" choice. Adoption is one path (focus → draft → attachments), the
  attachment admission result is checked, and a refusal keeps the payload.
- **Retain/release are paired and a rebuilt flow is discovered (R7, R8).** Table revisions refresh
  marks without adding claims, so the last unmount really removes every mark; a conversation-root
  observer claims flows that a view switch rebuilds even when the log does not change.
- **Destructive commits re-verify after every await (R10).** Target, Session binding generation,
  running flag and the confirmed span are re-read after image reads and before the send; a moved span
  refreshes the confirmation instead of retracting a different one, and a Turn that started meanwhile
  is never silently queued behind.

### Changed

- **The confirmation is a block-level panel, not part of the 28px icon row (R9).** The official
  action row is a fixed-height icon strip whose reveal is hover-gated, so multi-line copy and three
  file choices now render in the composer dock: primary group (cancel / retract or regenerate /
  retract-and-restore) plus one secondary "restore files only" entry, with the terminal/exec-host
  limitation stated once.
- **The seats use the locale function the slot provides (C1).** The hand-written `zh`/`en` formatter
  and its stale comment are gone; dictionaries are still registered under the `redo` namespace and
  seats declare `locale: 'redo'`, so fallback and locale switching belong to the host.
- **The compatibility contract is one exact release: `engines.dsh: "0.3.0-rc.1"`.** It was
  `>=0.2.2-rc.1 <0.3.0`, which — under DSH's prerelease-aware evaluation — also admitted
  `0.3.0-rc.1` while CI only ever installed the old lower bound. `0.3.0-rc.1` is now the only accepted
  host, no later rc is auto-admitted, and adding a release means adding a row to
  `scripts/check-contract.mjs` and moving the pins together.
- Type-check target moved to DSH `0.3.0-rc.1`, cordis `4.2.0`, React/React DOM `19.3.1` and
  `@types/react` 19. `scripts/pin-dsh-deps.mjs` pins the browser runtime too, because the client half
  renders into DSH's own React.
- CI: the `compatibility` matrix is replaced by a `contract` job that fails on drift between
  `engines.dsh` and the pins, plus a post-build `scripts/check-build.mjs` gate for the out-of-tree rule.

### Added

- **Writes on a non-local execution host are refused and reported instead of silently ignored.** A
  file tool bound to an exec host writes *that* host's files, so the plugin never asks the local `fs`
  to name the target. The refusal is stored with the Turn: strict retraction refuses the span up
  front, loose `restore` reports it as skipped, and a mixed local/non-local span cannot pass as a
  complete restore.
- `scripts/check-contract.mjs` and `scripts/check-build.mjs`.
- `test/real-loop.test.ts`: production agent loop, real Session/Inbox/commands, offline adapter.

### Removed

- The `conversation.chat.node` `user` cell override, its bubble/clock/copy layout, its
  `copyText`/`clockLabel`/`CopyIcon`/`CheckIcon` helpers, the row-level CSS and the row-anchored
  hiding effects. Copy and the clock are the host's again.
- The hand-written locale formatter, the row-local confirmation/error markup and the `draftIds`
  return path that staged drafts before the user adopted them.

### Unimplemented / downgraded (explicit)

- **C2 is not wired yet, but its plugin-only design is now established.** Both targets support the official peer-scoped index-injection/global row and session-authorized workspaceFiles reads. The plugin can publish only its actual store root to an owner page and read the same index/boundary without a workspace manifest, custom RPC, guessed home, or session projection. The Client reports index evidence, not the Host restore plan. Unknown remains the explicit permission/connection/read-budget downgrade; see the single-plugin plan.
- **Cross-process consistency** for one `$DSH_HOME` shared by two Host processes is not implemented;
  the store lock is in-process only.
- **No fsync/durability guarantee**: `whenIdle()` proves the loop is at rest, not that bytes reached
  the disk.


## [0.6.2] - 2026-12-10

Built against DSH `0.2.2-rc.2` (cordis `4.1.0`); `engines.dsh` unchanged.

### Changed

- Reuse each immutable event-window unwrap and skip full-history derivation for consecutive transient or unrelated log deltas; window replacements, paging and Session re-materialization still replay durable events.
- Share one DOM observer and candidate index per chat flow instead of two observers per message; retain late command/usage hiding and release marks with the last reader.
- Index derived rewind ranges for binary coverage queries while preserving the original marker order; reuse the already derived table when computing hidden Turns.
- Cache command-card keys by chat snapshot plus rewind revision, and notify message rows only when the running flag changes.
- Allocate file-capture buffers from the handle's size hint and grow as needed, still reading through EOF or the real cap-plus-one byte.
- Stop redundant index timestamp probes once a Session is proven fresh, without skipping Turn retention or surviving-copy reference reads.

### Added

- Offline baseline comparison in `scripts/bench-performance.mjs` and performance/regression evidence in `docs/performance-2026-12-10.md`.

## [0.6.1] - 2026-12-09

Built against DSH `0.2.2-rc.2` (cordis `4.1.0`).

### Fixed

- **A retraction went on screen only after the Session was reopened.** Closing a
  view releases the Session, and the controller then destroys its `eventSource`
  and running-state store; reopening mints a **new** Session with a new pair. The
  plugin cached one feed per Session id and subscribed only "until it had a
  subscription", so after a reopen it kept listening to the destroyed window:
  the Host wrote the replacement, the new window published it, and nothing
  republished the hidden-Turn table — the message, its error row and the `redo`
  card stayed on screen until some unrelated remount happened to re-read the
  window (which is why switching away and back "fixed" it). One watch per
  Session now compares the binding's identity and re-takes both the event-window
  and the running-state subscription whenever the Host replaces the generation,
  so the row reacts to the retraction that just landed.

## [0.6.0] - 2026-12-09

Built against DSH `0.2.2-rc.2` (cordis `4.1.0`); verified on the packaged `0.2.2-rc.5`, and both ends of
`engines.dsh` were checked for this release (`0.2.2-rc.1` through `scripts/pin-dsh-deps.mjs`, `typecheck` +
the full suite green).

### Changed

- **Retracting is now immediate and permanent.** `编辑重发` was a two-step dance: clicking it only *armed*
  the host for five minutes, hid the row locally, and put the text back in the composer — the conversation
  was actually rewritten by whatever the user sent next. If they changed their mind, the message came back
  five minutes later, and the model still had it. `撤回` now rewrites the conversation *when you click it*:
  the row, its answer, its tool cards and every later Turn leave the transcript and cannot come back, with
  or without a reload.

  Under the hood the command asks the loop for one turn instead of opening one itself: it queues a private
  sentinel message through `agent.followup`, `agent/pre-step` enters that turn with the sentinel alone,
  `agent/request` writes the surface replacement while the step is open and then cancels the turn with
  `dsh-redo/retract`. The sentinel never lands, no model request is made, no error card appears, and the
  turn closes `aborted`. The command waits for that turn before reporting success, so the click's outcome
  is already durable when the UI hears about it.

- **The action row is `复制 / 重新生成 / 撤回`.** 撤回 always asks first, because it is irreversible; when
  the target Turn (or any Turn after it) changed files the confirmation offers `取消 / 仅撤回对话 /
  仅恢复文件 / 撤回并恢复文件` and states that terminal-command edits cannot be restored. A successful
  retraction puts the original text and images straight back into the composer — and **moves the keyboard
  there with it**, so the next keystroke lands at the end of what was restored instead of needing a click.
  The retract action's icon is a **rewind arrow** rather than a bin: the click returns the conversation to
  before that message, and a bin read as "delete this one message".

- **A refused file restore no longer leaves an empty `aborted` turn behind.** The strict restore is now
  pre-checked *before* the loop is asked for a turn: a Turn with no snapshots (files changed by a terminal
  command), an oversized file, a symlink or a missing copy returns an error without writing a single event.
  The plan decided by that pre-check is the one the retraction applies, so each snapshot copy is classified
  once instead of twice.

- **`重新生成并恢复文件` runs the real restore first.** The click now calls `/redo <seq> files` — the one
  place a strict restore exists — and sends the regenerated message only after it succeeded, as an ordinary
  prompt. A restore that cannot happen reports inline, leaves the conversation and the files untouched, and
  sends nothing, instead of logging a warning and handing the message to the model anyway. If the send
  itself then fails, the content the retraction already removed is handed back to the composer as drafts.
  Regenerating *without* the file restore keeps its one-turn fast path (`redo:<seq>:<uuid>`).

### Fixed

- **Restoring files covers every Turn the retraction removes, not just the target's.** Retracting from an
  early message used to leave the later Turns' edits in the workspace. The snapshots of the target Turn and
  every later Turn are now merged (earliest pre-state per path) and applied in one pass, so files a later
  Turn created are deleted and files it edited get their old bytes back.
- **A file restore that cannot fully succeed refuses the retraction instead of half-doing it.**
  `planRestore` classifies every path without writing, so an oversized file, a symlink or a missing copy is
  detected *before* the workspace is touched — and, since this release, before a turn is opened at all. A
  write-time failure also refuses. The conversation keeps its messages and the reason comes back to the row.
  Restore-only stays best-effort, because it changes nothing else and its report is visible.
- **Silent partial rewinds are gone from the retry path.** The prompt request id no longer carries a
  `files:` word, so the Host has no second, laxer restore to fall back on; the only way to regenerate with
  a file restore is the pre-checked command above.
- **Turns changed by terminal commands are reported, not faked.** A Turn whose files were changed by a shell
  command has no snapshot at all; the command now says exactly that instead of "restored 0 files" or a
  misleading "the retract command is not registered".
- **`仅恢复文件` shows what it did.** The handler's counts (`restored / removed / skipped`) are parsed off the
  command result and shown inline for a few seconds; failures pass the host's own reason through instead of
  being flattened into "command not mounted".
- **`之后还有 N 轮` counts Turns, not bubbles.** A goal round or a notice-woken Turn renders no user bubble,
  so a session that continued with nine goal rounds reported `0` and retracted without asking. The count is
  now read off the event window and includes every Turn that is still visible.
- **A retraction hiding pass that duplicated work was removed.** There were two `useLayoutEffect`s hiding
  Turns with the same reference counting; the `hidden`-gated one also depended on `retractionTurns`. There is
  now one effect keyed on the derived hidden-Turn table plus the feed revision, and the command-card effect
  re-runs when the log changes.
- **Image drafts no longer leak when a retraction is refused.** The bytes are still read (and validated)
  before the command, but `createDrafts` now runs only after the host accepted the retraction.
- **A concurrent retention sweep can no longer delete another Session's in-flight snapshot copies.** The
  sweep decides what to keep from the indexes on disk, and a Turn still running has none, so every live
  `TurnCapture`'s already-written digests are passed in as a protection set. A Session whose indexes were all
  swept also loses its own directory now — the check was global instead of per Session.
- **Dead code removed:** the host-side `armed` latch, `ARM_TTL_MS`, `/redo off`, and the client's `PENDING` /
  `PENDING_TTL_MS` / `isPendingSeq` / `markPending`, all of which existed only to hold a retraction open until
  the next send.

## [0.5.0] - 2026-12-03

Built against DSH `0.2.2-rc.2` (cordis `4.1.0`); audited against `0.2.2-rc.5` and the unreleased
`master` commits, see below.

### Added

- **Configurable snapshot retention.** Snapshots used to accumulate forever. They are now bounded by two
  independent settings, both overridable from the profile's `redo` entry — the same way every DSH plugin
  takes configuration:

  `yaml
  - id: redo
    name: dsh-redo
    config:
      keepTurns: 100        # turns per Session whose snapshot survives (default 100)
      keepDays: 30          # days after a Session's last write (default 30)
      maxFileBytes: 2097152 # byte cap on one stored copy (default 2 MiB)
  `

  The defaults match Claude Code's `/rewind`, which keeps the 100 most recent checkpoints and cleans up
  after about 30 days. A sweep runs once at load and once per closed Turn, off the write path — deleting an
  index a rewind is about to read would break the button during the Turn a user is most likely to retract.
  Indexes go first; copies are then collected from what the surviving indexes actually reference, so a
  digest shared by an expired Turn and a live one is never deleted. A `stat` failure counts as "just
  written", because a wrong guess there loses a snapshot while a stale one only costs one more sweep.
  Every bound is validated: a value outside its range throws instead of falling back to the default.
- **A rewind can take the Turn's file changes with it.** Retracting a message used to leave the
  workspace describing work the model no longer remembers. File tools now have their targets
  captured before the write commits, and the rewind confirmation offers the **three choices the
  rest of the field offers** — retract the conversation and keep the files (Cline's "Restore Task
  Only", Claude Code's "Restore conversation"), **restore the files and keep the conversation**
  (Cline's "Restore Files", Claude Code's "Restore code"), or do both. The restore-only choice is
  the one that matters when the code broke but the discussion was worth keeping: it writes no log
  event at all, so the transcript is untouched.
  Storage is content-addressed by SHA-256 under `$DSH_HOME/redo/snapshots`, so identical content is
  stored once and a snapshot survives a Host restart, which the official `workspace-changes`
  recorder deliberately does not (`tmpdir()`, dropped with the Session).
  It covers the same tools Claude Code's `/rewind` covers — `write`, `edit`, `apply_patch`,
  `str_replace_editor` — and, like it, cannot undo what a shell command did to a file.
  The restore reports what it left alone rather than guessing: a file past the copy cap, an
  irregular path, a symlink (writing through one would hit another file), or a copy a retention
  sweep removed all appear in the report. A bug found while building this is why the capture is
  awaited inside the intent waterfall: `next()` only returns the *decision*, so a capture that
  merely started raced the write and stored the new bytes, silently turning every restore into a
  no-op.
- **A chat Conversation that comes back empty is reported instead of silently skipped.**
  Upstream is gating Conversation assembly on a retained facet: from the release that ships
  `retainedFacets`, `ctx.uiConversation.binding(id).target('chat')` publishes the empty result
  whenever no view retains `conversation`, instead of erroring. The command-card reader used that
  snapshot to decide what to hide, so a lost facet would leave a `/redo` card on screen with no
  symptom. It now warns once per Session when the window holds events but the snapshot holds no
  nodes, and stays quiet otherwise.

### Investigated

- **`0.2.2-rc.3` .. `0.2.2-rc.5` require no change.** From `0.2.2-rc.2` to `0.2.2-rc.5` every
  package this plugin depends on differs only in its version field; the installed desktop
  (`0.2.2-rc.3`) runs these seams unchanged.
- **Unreleased `master` keeps every seam this plugin writes through**, but changes two assumptions
  behind the client half's read side: Conversation assembly is facet-gated (above), and the
  Session event window can now be *trimmed* (`bufferOlder`) or *emptied* (`disconnect`) while the
  Session object survives. Interval derivation re-derives from the whole window on every change, so
  a shrink drops intervals for the trimmed pages. Today the shrink only follows the release of the
  last facet-holding view, which is also when the rows unmount, so nothing is visible yet; the
  "window is the session's loaded history" assumption is now a window that may move backwards.
- **Delegated subagent tasks are no longer redo-able.** Upstream records a continuable child's
  initial task as `agent-message` instead of `user`, and `rewind` only accepts `source.kind === 'user'`.
  That is the intended outcome (the task was not written by a human), it just removes editing it.

## [0.4.4] - 2026-11-12

Built against DSH `0.2.2-rc.2` (cordis `4.1.0`).

### Changed

- **Dev dependencies moved to DSH `0.2.2-rc.2` (cordis `4.1.0`); no behavior change.**
  `0.2.2-rc.2` keeps the vendored cordis, so only the type-check target moved. Re-verified against it:
  `npm run typecheck`, the 42 host/interval/attachment tests, and the release validator that reads
  back the log this plugin writes. Every seam held unchanged — `agent/pre-step`, `agent/request`,
  the keyed `conversation.chat.node` cell, `data-chat-turn` / `data-chat-flow-kind` / `data-chat-node-key`,
  the shipped user row (`MessageItem.tsx` is untouched), `conversation.createDrafts`,
  `Session.readAttachment(ImageAttachmentRef)`, and the `surface replace` rules including
  `assertSystemHeadRewrite`. `engines.dsh` stays `>=0.2.2-rc.1 <0.3.0`: the CI matrix still verifies
  the lower bound, and the build job now verifies this one.

### Investigated

- **`0.2.2-rc.2` still has no native edit-sent-message interface**, so the plugin keeps its own write
  path (arm + `agent/request`). Two new host features were checked and do not replace it:
  `Session.appendBatch` (atomic multi-event append with surface intents — this plugin writes a single
  event), and empty-content prompts as generation continuation after a failure (`retry-rpc`,
  `InputActions` `allowEmpty`) — a different operation from rewinding and resending.
- Prompt de-duplication by request id is now recovered from the log (`user/message` and
  `agent/inbox/spliced`), not just from the live Agent, so the retry path's rule to mint a fresh uuid
  per click now also holds across a Host restart. No code change: the id was already fresh per click.

## [0.4.3] - 2026-11-07

Built against DSH `0.2.2-rc.1` (cordis `4.1.0`).

### Fixed

- **Harness surface replacements no longer blank the transcript.** The rewind intervals were derived from every `surfaceOp: replace` in the log, but compaction (`user/message` + `compact-checkpoint`), system-prompt refreshes, result pruning, and context injection all write one too — and their ranges contain real user prompts. Each affected Turn was then hidden, so a long session that compacted rendered zero rows and the chat frame collapsed to the paging button. A replacement now counts only when it is the one this plugin writes: an empty `system/message`. Reported in [#1](https://github.com/Imzl-zl/dsh-redo/issues/1).

## [0.4.2] - 2026-11-07

Built against DSH `0.2.2-rc.1` (cordis `4.1.0`).

### Changed

- **Raised the minimum DSH version to `0.2.2-rc.1`.** This is the first verified release used here with the complete `ImageAttachmentRef` attachment-read API; earlier `0.2.1` releases accept only an attachment ID.

### Fixed

- **Stored images failed to edit or retry after upgrading DSH.** Both browser actions passed only `attachmentId` to `Session.readAttachment`, but the current Host verifies the complete image reference. They now pass the original `ImageAttachmentRef`; edit stages the recovered bytes as a draft, and retry sends those bytes with the original text and name.

## [0.4.1] - 2026-11-05

Built against DSH `0.2.2-rc.1` (cordis `4.1.0`).

### Changed

- **`engines.dsh` 下界从 `>=0.2.0-rc.1` 收到 `>=0.2.1-rc.2`。** `0.2.0-rc.1` 上 `renderFactorySlot` 和
  `UserContentData` 还不存在，类型检查直接失败——那一行也渲染不出来。原来那个范围是虚标的，而 DSH 会按它放行
  实际跑不起来的组合。
- **Dev dependencies moved to DSH `0.2.2-rc.1` and cordis `4.1.0`.** `0.2.2` ships vendored cordis `4.1.0` and
  `@deepseek-ai/dsh-agent@0.2.2-rc.1` peers `~4.1.0`, so the old `4.0.5` pin no longer installs at all. Every seam
  the plugin uses still exists: `typecheck` and all 34 tests pass unchanged against the new packages.

### Added

- **Compatibility matrix** (`compatibility` job in `.github/workflows/ci.yml`, driven by
  `scripts/pin-dsh-deps.mjs`): one row per end of `engines.dsh`, each installed at the exact DSH release and
  vendored cordis a user on that version resolves (`0.2.1-rc.2` + cordis `4.0.5`, `0.2.2-rc.1` + cordis `4.1.0`),
  then `typecheck` + `test`. The dev dependencies are only the type-check target; these two rows are what makes the
  declared range mean something.

### Fixed

- **`scripts/check-sessions.mjs` refused healthy sessions.** Since DSH `0.2.1-rc.5` a stored `sourceEventSeqs` is
  range-encoded — `[[8,12],17]` means the run 8..12 plus 17 — and the format codec expands it on every real read
  (`session-format-v0-to-v1/src/codec.ts`). The reader parsed the JSONL directly, so a complete citation list looked
  truncated and every session this plugin had rewritten was refused with `replacement sourceEventSeqs omit a shadowed
  surface node`. `readSession` now decodes ranges the way the codec does, `dump-session.mjs` prints logical seqs
  instead of the stored form, and its duplicate zstd frame walk is gone.

### Verified

- **Both ends of the range were driven, not just type-checked.** The same `lib/` build ran in an isolated
  `DSH_HOME` against the packaged `0.2.1-rc.5` and against `@deepseek-ai/dsh@0.2.2-rc.1` (vendored cordis `4.1.0`)
  installed from npm. In each, edit-and-resend wrote
  `system/message replace <target>..<tail> src=[…] content=0` inside the step the loop had already opened, the
  edited message landed after it, the retry path carried `redo:<seq>:<uuid>` in the request id, turn numbers stayed
  consecutive, and `check-sessions.mjs` cold-read every log with zero refusals.

## [0.4.0] - 2026-10-29

Built against DSH `0.2.1-rc.3`.

### Changed

- **编辑重发不再自己开 Turn。** 点击只登记目标（`/redo <seq>` 一个事件都不写），客户端立刻隐藏该行、把文字和
  图片回填 composer；真正的 `surface replace` 在用户发送时由 `agent/request` 写进 **loop 已经打开的那一步**，
  新的用户消息随后落盘，所以不会被遮蔽。模型请求看到的仍然只有新消息，时间线上也不会多一条。

### Fixed

- **会话被写坏：撤回的 Turn 与 loop 的计数器撞号。** loop 的 turn 号来自它自己的计数器
  （`agent-loop/src/agent.ts:329`），只在创建 agent 时从日志读一次（`agent-loop/src/index.ts:569`）。0.3.x 的
  命令在两步之间写了 `turn/start N+1`，loop 看不见它，下一次发送又写了同一个号，冷读直接以
  `turn/start does not open the expected turn` 拒绝整份会话——2026-10-29 的一份 3700 事件会话就是这样坏的。
  现在插件不再拥有任何 Turn，编号天然一致。
- 登记有过期时间（5 分钟）并且**无论是否过期都消费一次**：点了编辑却一直不发送，那条消息会重新出现，
  而不是在以后某次无关的发送里被悄悄改写。
- 客户端仍然只在宿主**确认登记成功**后才回填 composer（`commands.execute` 的 `result.kind`），拒绝时显示宿主原文。

## [0.3.2] - 2026-10-29

Built against DSH `0.2.1-rc.3`.

### Fixed

- **A refused `/redo` no longer refills the composer.** The client read
  `Session.command()`'s `{ matched }` and treated it as success, but that projection drops the
  handler result: when the Host refuses the click (a Turn still open, a target that already left the
  context, the session head, a non-user node) nothing is written and the composer was still filled
  with the message's text and images — the exact "it did not retract, but went back to the input
  box" report. The click now reads `commands.execute`'s acknowledgment and requires
  `result.kind === 'success'` (`src/client/command-run.ts`); a refusal surfaces the Host's own text
  instead. Locked by `test/command-run.test.ts`, which drives the real `/redo` handler and feeds its
  refusal to the classifier.
- The row's three actions are real `disabled` buttons instead of `aria-disabled` ones that only
  looked unavailable: a click on a greyed 编辑重发 was swallowed by an internal guard, so it read as
  "nothing happened".

## [0.3.1] - 2026-10-26

Built against DSH `0.2.1-rc.3`.

### Fixed

- **A retraction clicked while a Turn was still open no longer writes an unreadable log.** `/redo`
  used to open its Turn with `max(turn) + 1` and never asked whether a Turn was already open, so a
  click that raced generation (a second window on the same Session, a lagging `running` flag in the
  client) appended a second `turn/start` inside the open Turn. The host writes that blindly, and the
  next history load then refused the whole Session with
  `SessionFormatError: turn/start does not open the expected turn` — permanently, because the log is
  append-only. The command now reads the host's own `turnBoundary` projection: no open Turn and the
  number after the last one, or a refusal that writes nothing.
- Turn numbers are no longer derived by scanning the log for the highest one. The `turnBoundary` fold
  is the same source the loop and the log reader use, so the Turn this plugin opens can no longer
  disagree with the one the loop opens next. A host that does not expose that projection is an error,
  not a guess.

### Added

- `scripts/check-sessions.mjs` reads stored sessions with the release V4 validator and names the first
  event a history load would refuse; `scripts/verify-retract-safe.ts` runs one real `/redo` click
  against a real stored log — between Turns it must write a readable log, inside an open Turn it must
  write nothing.

## [0.3.0] - 2026-10-24

Built against DSH `0.2.1-rc.2`.

### Changed

- **编辑重发当场撤回。** Clicking 编辑重发 rewrites the model context right there: `/redo <seq>` opens a Turn,
  writes the replacement inside its only Step, and closes both. The message leaves the context at the click —
  not at the next send — and its text and images land in the composer. There is no latch and no expiry any more,
  so a retracted message cannot come back.
- **A rewound Turn now leaves the transcript instead of dimming.** The message, its answer, the tool cards,
  the process row and the usage tail all go away, and the replacement Turn lands in the same place — a retry
  reads as "this message generated again", which is what kept it distinct from sending the same text by hand.
- The shadowed intervals **and the retraction Turn itself** are derived from the Session's own event window
  (`surfaceOp: replace` plus turn boundaries) by the new `src/client/intervals.ts`, so the hide survives a
  reload and both entry points behave the same. The previous in-memory registry kept only `redo:`-shaped
  rewinds after a refresh.
- The `redo` command card that caused a retraction is hidden once its target is shadowed (a command is a
  log-only event, so its seq sits outside the replaced surface interval).
- The empty Turn that carries a retraction has no message of its own, but the Chat flow still renders its
  process and usage rows; a `MutationObserver` and the retraction-turn derivation keep those off the screen.
- Action hints and the confirmation row now say "withdraw" rather than "leave the context".

### Removed

- The dimmed rendering of replaced messages, the `已被替换` / `已重发` badges, and the in-memory interval
  registry behind them, along with the five locale keys only they used.
- The armed latch in the Host (`ARM_TTL_MS`, `/redo off`) and the client-side retraction record: the replacement
  is written at the click, so neither is needed.

### Added

- `test/intervals.test.ts` (6 cases): which surface markers count, the closed range, malformed markers, that a
  reload rebuilds the same answer from the log alone, and which Turns exist only to carry a retraction.

## [0.2.1] - 2026-10-24

Documentation-only release: the files in this tarball now match the repository.

- Built against DSH `0.2.1-rc.2`.

### Added

- `CHANGELOG.md`, so a release never has to be reconstructed from `git log`.
- A tag-driven release workflow that publishes with npm trusted publishing (OIDC) and
  provenance, replacing the manual token path.

### Changed

- Install instructions lead with the npm package (`dsh plugin --profile <name> add dsh-redo`);
  the source build stays documented for tracking unreleased work.
- `AGENTS.md` records the release checklist instead of the one-off incident notes.

## [0.2.0] - 2026-10-24

- Built against DSH `0.2.1-rc.2`.

### Changed

- **Editing now happens in the composer.** Clicking 编辑重发 arms the host through the
  `/redo <seq>` command and refills the native composer (text plus images) instead of opening a
  plugin-owned dialog. The send that follows is an ordinary composer submission.
- The armed target is bound to one agent, consumed by the next human prompt, and expires after
  five minutes; `/redo off` disarms it, and an explicit `redo:` request id always outranks it.

### Removed

- The portal dialog, its focus trap, its file picker, and the client-side image encoding path —
  about 600 lines, and the `react-dom` runtime dependency.

### Fixed

- A malformed request id such as `redo::uuid` parsed as target `0` (the protected session head)
  and turned a no-op into a host error. Targets are now parsed as digits only.

### Added

- A host test suite (18 cases) covering the rewind invariants and the armed path.
- Continuous integration runs the suite on Node 24, matching the TypeScript-stripping toolchain.

## [0.1.0] - 2026-10-24

Initial release.

- Built against DSH `0.2.1-rc.2`.

### Added

- Retry any already-sent user message in place: the model context is rewound to just before it
  and the prompt is replayed as-is.
- Edit a sent message (text and images) and resend it, dimming the replaced messages and the
  turns after them.
- Append-only rewriting through a single `surface replace` of `target .. surface tail`, with an
  empty `system/message` as the replacement so it never projects to a model message.
- Inline confirmation before a mid-conversation rewrite, with the number of turns it drops.

[Unreleased]: https://github.com/Imzl-zl/dsh-redo/compare/v0.11.0...HEAD
[0.11.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.8.3...v0.9.0
[0.8.3]: https://github.com/Imzl-zl/dsh-redo/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/Imzl-zl/dsh-redo/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/Imzl-zl/dsh-redo/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/Imzl-zl/dsh-redo/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.6.2...v0.7.0
[0.6.2]: https://github.com/Imzl-zl/dsh-redo/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/Imzl-zl/dsh-redo/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.4.4...v0.5.0
[0.4.4]: https://github.com/Imzl-zl/dsh-redo/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/Imzl-zl/dsh-redo/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/Imzl-zl/dsh-redo/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/Imzl-zl/dsh-redo/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/Imzl-zl/dsh-redo/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Imzl-zl/dsh-redo/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/Imzl-zl/dsh-redo/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Imzl-zl/dsh-redo/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Imzl-zl/dsh-redo/releases/tag/v0.1.0
