# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This plugin talks to a host that has no compatibility shims, so the DSH version each release was
built against is recorded alongside it.

## [Unreleased]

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

  ```yaml
  - id: redo
    name: dsh-redo
    config:
      keepTurns: 100        # turns per Session whose snapshot survives (default 100)
      keepDays: 30          # days after a Session's last write (default 30)
      maxFileBytes: 2097152 # byte cap on one stored copy (default 2 MiB)
  ```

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

[Unreleased]: https://github.com/Imzl-zl/dsh-redo/compare/v0.6.2...HEAD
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
