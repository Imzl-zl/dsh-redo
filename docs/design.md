# dsh-redo 设计与实现

面向要改这个插件的人。用户文档见 [README](../README.md)。

## 约束

会话是**只追加**的事件日志：已落盘的消息不能改，只能追加一条 `surfaceOp: { op: 'replace', startSeq, endSeq }`
遮蔽旧区间。替换节点必须是消息事件，而消息事件要么带 `turn`/`step`（`system/message`、`developer/message`、
`assistant/message`、`tool/result`），要么会投影成一条模型消息（`user/message`），所以替换总得住在某一轮里。

**轮（turn）由宿主独占**：loop 的编号来自它自己的计数器（`agent-loop/src/agent.ts` `phase.turn + 1`），
只在创建 agent 时从日志折叠取一次（`agent-loop/src/index.ts`）。插件自己写 `turn/start` 不会推进那个计数器，
loop 的下一次轮次会复用同一个号，冷读直接报 `turn/start does not open the expected turn` —— 2026-10-29
就是这样毁掉一份 3700 事件的会话。**因此插件不开任何 turn。**

## 宿主半（`src/index.ts`）

三条路径，同一个追加。前两条都由**用户自己的下一轮**承载替换，第三条向 loop 借一轮。

### 1. 撤回（即时、永久）

`/redo <seq>` 是客户端在背后调的命令，它自己一个事件都不写，而是：

1. 校验 `agent.status === 'idle'`、`agent.inbox.nextTurn.length === 0`、目标合法；
2. 需要恢复文件时先做**只读预检**（`readSnapshotRange` → `mergeSnapshots` → `planRestore`）：没有快照
   （shell-only 轮次）、超限 / 符号链接 / 副本缺失，都在这一步直接返回 `{ kind: 'error', text }` ——**一个事件都
   不写、不开任何 turn**。旧实现在 `agent/request` 里才发现恢复不了，于是每次被拒绝的点击都白留一个空
   `aborted` turn；
3. `agent.followup(哨兵消息)`（`source.kind === 'redo-retract'`，id 每次现铸）——**唤醒 loop，让 loop 自己开
   `turn/start` + `step/start`**，`phase.lastTurn` 正常递增，绝不撞号。预检得到的 plan 随 `retraction` 一起带过去；
4. `agent/pre-step` 认出哨兵：只让哨兵进入这一步（同批夹带的 injected context 全部丢弃——它们描述的是马上要被
   撤回的那段对话），记下一份 plan；
5. `agent/request` 命中 plan 时（step 已打开、哨兵尚未落盘、`request/header` 尚未写、还没发模型请求）：
   用**同一份已算好的 plan**（`applyRestorePlan`）落盘；落盘阶段仍失败（例如副本在预检之后被删）则拒绝撤回、
   把错误带回命令结果。成功则追加真正的空 `system/message`（`replace target..surface 尾`，`sourceEventSeqs`
   覆盖整段），**随即** `agent.cancel({ kind: 'hook', reason: RETRACT_HOOK }, { keepInbox: true })`；
6. `prepareRequest` 下一行的 `signal.throwIfAborted()` 直接抛：哨兵不落盘、零模型请求、不触发 `agent/error`、
   `turn/end` 收成 `{ kind: 'aborted', reason: { kind: 'hook', reason: 'dsh-redo/retract' } }`；
7. 命令 `await agent.whenIdle()` 后返回 `{ kind: 'success', sourceEventSeq: 替换节点 seq, text }`。

要点：

- **为什么能即时**：以前要等用户"下一次发送"才能拿到一个已打开的 step，所以只能登记（`armed` + 5 分钟 TTL）。
  现在把"下一次发送"换成了一条 loop 自己认领的哨兵消息：它同样换来一个合法的 step，却在落盘前就被取消，
  于是既拿到了写入点，又一个事件都不多留。
- **取消原因必须落在日志里**（`RETRACT_HOOK`）：预检通过后落盘阶段仍失败的撤回不写替换，那一轮只能是
  `aborted`；客户端靠这个原因把它和"用户自己按了停止"区分开，才不会把用户停掉的回答也藏起来。
- **预检在开 turn 之前**：这是"被拒绝的点击不留痕"的唯一办法。`planRestore` 只读盘分类，`applyRestorePlan`
  只落盘应用，分类逻辑只有一处；撤回把预检结果带进 `retraction`，`agent/request` 直接应用它，所以同一批
  副本不会被两轮 `planRestore` 读两遍（`restoreSnapshot` 只是"分类 + 应用"的便捷串联入口）。
- **同批竞争**：claim 一次只取一条 `next-turn` 消息，所以哨兵不会和别人的提示抢同一轮；万一 `next-step`
  里有用户消息（同一个 batch），`pre-step` 认输——把哨兵丢掉、settle 一条错误、让用户的消息照常进入这一步，
  绝不吞用户刚发的内容。
- **失败不卡死**：`model.current()` 为空、prompt 装配抛错、agent 被 dispose 时，hook 根本不会跑；
  命令用 `Promise.race([retraction.settled, agent.whenIdle()])` 收口，拿不到结果就报错而不是挂住。
- 成功路径返回前会再 `whenIdle()` 一次：命中替换的时刻轮次还没关闭，命令不该在日志里留一个开着口的 turn。
- `/redo off`、`ARM_TTL_MS`、`armed` 全部删除——它们是登记模型的产物，现在没有"待生效"的状态了。

### 2. 重新生成

客户端把目标写进 prompt 的 `requestId`：`redo:<targetSeq>:<uuid>`（每次必须换 uuid，Host 按 rpcId 去重）。
`agent/pre-step` 从认领到的消息上读回来，`agent/request` 在 loop 已打开的 step 里写同样的替换；新的用户消息
在这之后落盘，所以不会被遮蔽。

这条路径**只管对话**：request id 里没有 `files:` 段（`REDO_REQUEST_ID` 是 `/^(\d+):/`），宿主的 retry 路径
不会去动文件。要连文件一起恢复时，客户端先调 `/redo <seq> files`（预检 + 严格恢复 + 永久撤回），成功后再用
**普通 prompt** 发原内容（不带 `redo:`，因为对话已经撤回）。这样"严格文件恢复"只有一处实现。

旧实现把 `files:` 塞进 request id，恢复失败时只 `logger.warn` 一句就照常把消息发给模型——用户看到"重新生成
并恢复文件"成功了，文件其实没回去。现在恢复失败会在行内报错、不撤对话、不发新请求。

这条路径的另一个次序要求：图片字节在调命令**之前**读完，撤回之后才发新 prompt。撤回是永久的，字节读不出来
必须在那之前停下；而 `prompt` 在撤回之后失败时，已读到的字节会被重新挂成草稿返回给行，由行回填原文——
否则这条消息已经从日志里消失，文字就真的丢了。

### 3. 仅恢复文件

`/redo <seq> restore` 立刻还原文件、一个事件都不写（Cline 的 "Restore Files"、Claude Code 的 "Restore code"）。

### 文件恢复＝快照 + 多轮合并

`fs/write-intent` / `edit-intent` / `delete-intent` 在**真正改盘前**按 Turn 捕获整文件
（`src/snapshot.ts` 内容寻址存到 `$DSH_HOME/redo/snapshots`，`src/record.ts` 每轮落一份索引）。

- **撤回到 targetTurn 时还原 targetTurn 及之后所有轮的快照**：按轮次升序合并每个路径的**最早前态**
  （早轮已有前态就保留早轮的；后轮新出现的路径取它首次捕获的前态，后轮新建的文件前态是 `absent`，还原即删除），
  一次性应用并汇总成一份 `RestoreReport`。只还原目标那一轮会让工作区留着模型已经不记得的后续改动。
- **两档严格度**由调用方选：撤回（`files`）是严格档——`planRestore` 先做**不写盘**的分类，任何路径注定
  恢复不了（超限 / 符号链接 / 副本缺失）就在**命令里、开 turn 之前**拒绝（零事件），预检通过后写盘阶段的失败
  也照样拒绝撤回并回传计数；仅恢复文件是宽松档——用户只要文件，部分成功加报告好过什么都不做。
- **顺序不能反**：先还原、再写替换。反过来的话，还原一失败就留下「对话已撤、文件还留着这一轮的工作」两个事实。
- 覆盖范围与 Claude Code 的 `/rewind` 一致：`write`/`edit`/`apply_patch`/`str_replace_editor`；
  **shell 改的文件撤不回来**，所以这种轮次根本没有索引，命令会明说"没有快照，终端命令的改动无法恢复"，
  而不是假装恢复成功。
- 快照必须持久：官方 `workspace-changes` 把捕获放在 `tmpdir()` 并随 Session 释放丢弃，展示够用，
  还原则重启即失效，所以这里自己存 `$DSH_HOME`。

### 保留策略

- 加载时扫一次 + 每轮结束扫一次（**只在 turn 关闭后**，绝不在写路径上）：先删索引，再按幸存索引引用的 digest
  删副本——共享 digest 只要还有索引引用就不删。
- **跨会话并发**：清理按"盘上的索引"决定去留，而正在进行中的 Turn 还没有索引。所以扫的时候要把所有活跃
  `TurnCapture` 已经写出的 digest（`capturedDigests()`，先 `settled()` 等读取完成）一起当作保护集传进
  `sweepRetention` 的第 4 个参数，否则会话 A 结束时的清理会把会话 B 正在写的副本删掉，B 的撤回按钮就坏在
  `missing-copy` 上。
- 会话目录按**该会话自己的幸存数**判断是否删除（旧实现看全局，会把刚清空的会话目录留着）。
- `stat` 失败按「刚写过」处理，宁可下次再收也不误删。

### 配置

`Config` 用**手写 standard-schema**（`{'~standard': {validate}}`），不引 schemastery：cordis 的 `resolveConfig`
只读 `Config['~standard'].validate`，手写就能维持零运行时依赖。越界、非整数、非数字一律**抛错**而不是静默取默认值
（`keepTurns` 1..10000、`keepDays` 1..3650、`maxFileBytes` 1..64MiB）。

`fs` 是**必需** inject（`['agents', 'commands', 'fs']`）：cordis 的 inject 只接受服务名，没有可选依赖语法。
写成 `['fs', { required: false }]` 会被当成两个依赖，fiber 永远停在 `pending`——所有单测绿、宿主里插件没加载。

## 浏览器半（`src/client/index.tsx`）

- 接管 keyed `conversation.chat.node` 的 `user` 单元；气泡本体仍用官方 `conversation.chat.user.content` 工厂。
- 气泡下**三个动作**：`复制`、`重新生成`、`撤回`。
- **撤回**永远先确认（不可逆）：无文件改动给 `取消 / 仅撤回对话`；有文件改动给
  `取消 / 仅撤回对话 / 仅恢复文件 / 撤回并恢复文件`，并注明「仅还原文件工具改动，终端命令改动无法自动还原」。
  成功后**先**把焦点交回 composer，再经 `inputActions.setDraft` 放回原文、图片经 `readAttachment` → `File` →
  `createDrafts` → `addAttachments` 挂成草稿。**图片字节在调命令之前读**（读不出来就什么都不做），
  `createDrafts` 在命令成功**之后**才建——否则撤回被拒时会在草稿区留下一张没有主人的图。
- **回填后自动聚焦**：`InputActions` 上没有 `focus()`，它只在 `SessionInput` 上。插件用
  `ctx.sessions.scope(sessionId)` 借到该 Session 的 scoped context，再
  `actx.get('conversation').input.for(actx).focus()` —— 和上游 `QueueDock.tsx` 拿同一个 facade 的路子一致。
  `scope` / `input` 不可用时静默跳过（行可能在 Session 被 retain 之前就渲染），撤回已经成功时不能因为
  composer 找不到而报失败。**focus 必须排在 `setDraft` 之前**：它是 Lexical 的 focus，恢复的是 composer
  上一次的光标（刚提交完是 0），放在回填之后会把光标拽回开头；放在前面，`setDraft` 内部的
  `root.selectEnd()` 才把光标落到末尾——真机里验证过（不点输入框直接键入，字符追加在末尾）。
- **重新生成**：无后续轮次且无文件改动时一键直发（`redo:<seq>:<uuid>` 单轮快速通道）；否则同样的确认框，
  主按钮是 `重新生成`。**`重新生成并恢复文件`** 先读图片字节、再调 `/redo <seq> files`，成功后才用普通 prompt
  发原内容；恢复被拒时只显示宿主原文，对话与文件都不动。
- **仅恢复文件**成功后短暂显示 `已恢复 N 个文件，删除 N 个，跳过 N 个`（4 秒后自己消失）。
- 失败一律回显**宿主自己的说法**：`restoreFiles` 透传 `verdict.code` / `verdict.message`，不再把所有失败
  硬编码成"命令没挂载"。
- **隐藏的是整轮**：插件只接管 `user` 单元，回答/工具卡/用量行由官方 cell 渲染，所以被遮蔽的行挂载后
  会把所在 Turn 的容器行（`data-chat-turn`）一并隐藏，`MutationObserver` 补上晚到的行。
- **一个 flow 只有一个 DOM 观察器**：Turn 与命令的两个 effect 只注册稳定 reader；`TURN_MARKS` 按 reader
  引用计数，共享候选节点索引。`hiddenTurns()` 仍由事件窗口推导，含 goal 轮、只装替换的撤回轮及被 hook 中止的
  失败撤回轮。初次查询整个 flow，之后只索引新增子树；最后一个 reader 释放时断开观察器并撤标记。
  命令卡仅追加文本结果、没有新 revision 时也会刷新 reader；移除页面会释放候选节点，跨 flow 移动不会撤掉
  目标 flow 已持有的隐藏标记。
- 区间不靠客户端记账：从会话自己的事件窗口（`binding.eventSource`）读 `surface replace` 反推
  （`src/client/intervals.ts`，纯函数）。
- **只认自己写的替换**：日志里的 `replace` 不都是撤回。压缩写 `user/message` + `compact-checkpoint`、
  系统提示刷新写带正文的 `system/message`、裁剪/上下文注入各替换单个节点——它们的区间里都有真实用户消息。
  判定依据是插件自己的签名：`system/message` 且 `content` 为空。把 harness 的替换当成撤回，会把整段对话
  隐藏成白板（issue #1）。
- 「之后还有几轮」用 `countLaterTurns` 数**轮**（不是数本插件的气泡）：goal 轮、通知唤醒的轮都能渲染，
  只数自己的气泡会在后接 9 轮 goal 时显示成 0，于是不弹确认直接撤回。已存活的判定与隐藏规则共用
  `liveTurns`，已被更早一次撤回抹掉的轮次不算。
- 「这一轮改没改文件」用 `turnChangedFiles` 读官方的 `workspace/changes`（每轮改动后追加一条，没改就不写）：
  判定范围是**目标轮及之后所有存活轮次**，因为文件恢复也覆盖这一段。零往返、零噪音——探针命令会往时间线追加
  一张用户没问过的卡片。
- 事件窗口的 entry 是**传输信封** `{type:'event', event}`，不是事件本身；把信封当事件读会让所有判断恒为 false。

## 不给用户加命令

命令没有隐藏开关，`commands.list()` 会把每个注册项都送进斜杠菜单，也**每次调用都往时间线追加一条可见的
`command/run` 卡片**，所以 `/redo` 只作为客户端背后的传输细节存在；它产生的卡片由 `hideCommandCard`
按"它撤回的目标是否已被遮蔽"隐藏（`/redo <seq> restore` 是例外：它不写日志，直接按参数隐藏）。

## 验证

**自动化**：173 项（172 通过，1 项在 Windows 上因创建符号链接需要提权跳过），直接跑 TS 源码，不需要构建。

- `test/redo.test.ts`（14）：即时撤回只追加一条替换且落在 loop 自己的 turn/step；`sourceEventSeqs` 全覆盖；
  取消原因为 `dsh-redo/retract`、不写 `request/header`、哨兵不落盘；各种拒绝不碰日志；同批竞争不吞用户消息；
  模型路由缺失/装配失败不卡死命令；整条日志交上游 `assertReleasedV4Relationships` 冷读（含连续两次撤回）。
- `test/restore-flow.test.ts`（9）：多轮合并还原（目标轮 + 后轮的编辑/新建）；注定恢复不了时**不写替换、不动盘、
  零事件**（预检在开 turn 之前）；shell-only 轮次明说没有快照且零事件；预检通过但落盘失败时拒绝撤回；
  仅恢复文件写零事件并回传计数；重试路径不再带文件恢复。
- `test/intervals.test.ts`（25）：区间推导、撤回轮识别、文件改动判定、后续轮数；大区间表的查询开销及外部可变数组。
- `test/hidden-turns.test.ts`（16）：goal / 通知 / 只装替换 / 被 hook 中止的轮都要离开屏幕；harness 替换、
  用户自己停止的轮不许被藏；共享已推导的区间表避免重复扫描。
- `test/client-hidden-rows.test.mjs`（21）：真实行组件 + 真实 DOM；共享观察、引用计数、迟到节点/文本结果、
  跨 flow 移动、确认流、先焦点再回填、拒绝时不回填、撤回后发送失败把内容退回 composer。
- `test/client-hidden-turns.test.mjs`（10）：生产浏览器入口、宿主窗口契约 stand-in 和真实会话 fixture；
  窗口复用、流式增量过滤、命令快照缓存、运行态通知及 Session 重建后的订阅。
- `test/client-attachments.test.mjs`（15）：读图 → 命令 → 建草稿的顺序；`重新生成并恢复文件` 先读字节、再跑
  `/redo <seq> files`、最后用不带 `redo:` 的普通 prompt 发送；拒绝则不发；发送失败把字节退回草稿；
  `focusComposer` 的 scope 解析与缺席跳过。
- `test/retention.test.ts`（12）：两条保留边界、活跃捕获保护、会话目录按自身幸存数删除，以及新鲜索引的统计短路。
- `test/snapshot.test.ts`（15）：内容寻址、首写优先、掩码、缺失副本、`planRestore` 不写盘分类、多轮合并、
  `applyRestorePlan` 只应用给定计划（不再重新分类）。
- `test/snapshot-performance.test.ts`（13）：真实文件的分配计数、句柄 stat 后/读取中增长和缩短、cap+1 拒绝、
  二进制、异常传播与句柄关闭。
- `test/wiring.test.ts`（2）：`prepend` 与"捕获必须 await"两条接线不变式。
- `test/command-cards.test.ts`（8）/ `test/command-run.test.ts`（9）：卡片隐藏规则、命令结果 → 是否回填/计数解析。
- `test/read-session.test.mjs`（4）：会话日志解码。

本轮性能指标、复跑命令和测量边界见 [性能验证记录](performance-2026-12-10.md)。

变异检验（每一种都会让测试变红）：把合并改成"最后一轮赢"、把 `agent/request` 的替换挪到 cancel 之后、
`sourceEventSeqs` 少一个节点、把 abort 原因换成 `user`、去掉 `next-turn` 队列校验、`turnChangedFiles` 只看目标轮、
`countLaterTurns` 把撤回轮算进去、把预检挪回 `agent/request` 之后（前两条"零事件"用例变红）、
让 `applyRestorePlan` 自己再调一次 `planRestore`（"副本在预检后消失"用例从 `failed` 变回 `missing-copy`）、
把 `resend` 的 restore 分支改回在 request id 里塞 `files:`（客户端次序用例与宿主"不再恢复文件"用例同时变红）。

**真机**（packaged GUI + `redo-test` profile + 本地 Cherry 网关）：见 `AGENTS.md` 的「已验证」一节。

## 排障

```sh
node scripts/dump-session.mjs <session.v4.jsonl.zstd>   # 解码一份会话
node scripts/check-sessions.mjs <目录或文件>             # 用上游 V4 校验器逐份冷读，报第一处坏事件
node scripts/repair-session.mjs <日志>                   # 修 turn 号撞车（先 --dry-run 验证，写盘前自动备份）
node scripts/hidden-turns.mjs <日志>                     # 用真实日志回放"哪些轮会离开屏幕"
node scripts/trim-fixture.mjs <日志|fixture.json> <fromSeq> <toSeq> <out.json>  # 裁成 fixture（只保留事件结构字段）
```
