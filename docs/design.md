# dsh-redo 设计与实现

面向要改这个插件的人。用户文档见 [README](../README.md)。

> **当前状态（2026-12-27）：** 兼容契约为范围下界 `engines.dsh: ">=0.3.0-rc.3"`，后续 DSH alpha 与正式版由 DSH 的 `includePrerelease` 求值直接准入；根开发图是 `0.4.0-rc.1`（Cordis `4.3.0`、companion `1.3.0`、React `19.3.1`）。`TARGETS` 钉住 `0.3.0-rc.3` / `rc.4` / `rc.5`、`0.4.0-alpha.1` / `alpha.2` / `alpha.3` 与 `rc.1`。客户端 Remote 关联服务键由 `ctx.get()` 先查 `remote:<ns>`，再回退 `remote.<ns>`，后者仍供 Cordis `4.2.1` 的 `0.3` 目标使用。不拆包、不设 legacy 发行线、不做运行时版本探测。Node 24 CI、POSIX 与读屏/输入法细节随 CI 及后续实测补充。

## 模块职责与已实施项（S01–S15 / U1–U4）

| 模块 | 职责（单一事实源） |
| --- | --- |
| `src/config.ts` | `Config` / `ResolvedConfig` / `DEFAULT_READ_ONLY_TOOLS` / `resolveConfig`（手写 standard-schema 严格校验 `keepTurns`、`keepDays`、`maxFileBytes`、`readOnlyTools`） |
| `src/tool-tracker.ts` | `TurnExecutionTracker`：监听两版共有的 `tools/execute`（`{ prepend: true }`）、`fs/*-intent`（`{ prepend: true }`）、`fs/observed`；按 `readOnlyTools` 与观测事实在 `turn/end` 组装 `TurnCoverage` |
| `src/rewind.ts` | `/redo` 命令解析、surface 校验与 replacement 追加、retry 原消息重建、Operation 生命周期与 `settleOnOwnTurn` / `staleReason` / `strictRefusal` |
| `src/index.ts` | Host 薄组合根（写者锁、`webserver/index-inject`、接线 `TurnExecutionTracker`、命令与 loop 钩子、保留策略 sweep） |
| `src/protocol.ts` | 双端共享字面量（`RETRACT_HOOK`、`RETRY_NOT_ADMITTED`）、还原计数摘要与 `parseHostRefusal` 结构化拒绝解析 |
| `src/index-format.ts` / `record.ts` / `restore.ts` / `snapshot.ts` / `writer-lock.ts` / `boot.ts` | 纯格式解码与范围完整性 reducer、串行发布/降级/回收队列、末级 `dev+ino` 句柄还原、单写者锁、owner-only C2 启动注入 |
| `src/client/confirm-policy.ts` | 纯模块：`resolveConfirmPolicy(pending, evidence)` 7 态确认决策真值表 + `localizeFailure(failure, t)` 中英文拒绝本地化 |
| `src/client/chat-targets.ts` | 纯模块：`targetByMessageId`（`WeakMap<ChatSnapshot, ReadonlyMap<string, RedoTarget>>` O(1) 缓存）、`turnTargets`、`redoLayout`、`excerptText`、`draftFile` |
| `src/client/seat-arbitration.ts` | `SeatPresence` 与 `wireUserActionsSeat`（窄本地接口，零 `any`/双重 `unknown`），按 `slots.inject('conversation.chat.user-actions')` 声明生命周期仲裁两槽互斥 |
| `src/client/visibility.ts` | `RedoVisibility`：每 conversation wrapper 单发现 observer + 每 flow 引用计数行级 observer，不扫 `document` |
| `src/client/feeds.ts` | 每会话 `BindingWatch`（按 `retainInfo` 代次重挂）、`runningSource`、`rangeFeed`、`shadowedCommandKeys`、`hiddenTurns`、`windowEvents` |
| `src/client/components.tsx` / `styles.ts` | `RedoUserActions`（28×28 原生图标按钮、`data-action-ongoing` 悬停保持）、`RedoTurnTail`（自动兜底）、锚定确认浮层（无锚点时回退 `input.dock`）、粘底运行/恢复/反馈 `RedoOperationPanel` |
| `src/client/remote-namespace.ts` | Remote namespace lookup：`ctx.get('remote:<ns>')` 优先、`ctx.get('remote.<ns>')` 回退，覆盖 cordis `4.2.1` 与 `4.2.2+` 两种关联服务键拼写 |
| `src/client/index.tsx` | Client 薄组合根（字典、样式、操作状态机与草稿 CAS、三处 `slots.inject` 接线、`remote:commands` / `remote:workspaceFiles` 按需读取） |

完整动作、取舍与失败出口由[主计划](<plans/2026-12-13-single-plugin-dual-host.md>)维护；下面记录当前工作树实现。

## 约束

会话是**只追加**的事件日志：已落盘的消息不能改，只能追加一条 `surfaceOp: { op: 'replace', startSeq, endSeq }`
遮蔽旧区间。替换节点必须是消息事件，而消息事件要么带 `turn`/`step`（`system/message`、`developer/message`、
`assistant/message`、`tool/result`），要么会投影成一条模型消息（`user/message`），所以替换总得住在某一轮里。

**轮（turn）由宿主独占**：loop 的编号来自它自己的计数器（`agent-loop/src/agent.ts` `phase.turn + 1`），
只在创建 agent 时从日志折叠取一次（`agent-loop/src/index.ts`）。插件自己写 `turn/start` 不会推进那个计数器，
loop 的下一次轮次会复用同一个号，冷读直接报 `turn/start does not open the expected turn` —— 2026-10-29
就是这样毁掉一份 3700 事件的会话。**因此插件不开任何 turn。**

## 宿主半（`src/index.ts`）

三条路径，同一个追加。撤回与重新生成都向 loop **借一轮**（各自的哨兵/真实消息由 loop 自己开 turn），
仅恢复文件不开 turn；没有任何一条由插件自己写 `turn/start`。

### 0. 一次只有一个破坏性操作（操作所有权）

`/redo` 的三种模式（`retract`、`retract files`、`restore`）都是破坏性的，所以它们共用一个
**agent 级操作槽**（`WeakMap<Agent, Operation>`）：

- 命令 handler 在**第一个 `await` 之前**同步完成「检查 + 占用」；第二个点击在检查处被明确拒绝
  （`another redo operation is already running`），不会排队，也不会覆盖前一个的登记；
- token 带着哨兵消息 id、target、mode、预检得到的 plan、阶段（`preflight → queued → admitted → done`）和结果；
- 释放是 **compare-and-delete**：只有槽里还是自己这个 token 才删除，晚到的清理不会释放后一个操作的所有权；
- 队列清理只 `inbox.remove(本次 id)`，不 `clear()`——用户的 `nextTurn` / `nextStep` 队列归 loop 所有；
- 预检是唯一横跨的 `await`，所以 followup 之前会重读：token 仍拥有、agent 未 dispose、target 仍在 surface、
  `status === 'idle'`、两种队列仍为空。预检期间用户或 goal 消息进入队列 → 拒绝这次点击（用户消息优先），
  一个哨兵都不排；
- `restore` 模式不开 turn，走公开的 **`Agent.runMaintenance`**：它在 turn 或另一个 maintenance 占用时
  **同步抛错**，天然与 loop 互斥，也不会推进 turn 计数器。maintenance 的 `AbortSignal` 一路传进应用阶段，
  路径之间可取消；
- 并发组合（files/files、files/restore、retract/restore）都有真实命令 + 真实 loop 的回归：冲突方拿到
  `error`，不产生第二个哨兵、不产生额外模型调用。

### 1. 撤回（即时、永久）

`/redo <seq>` 是客户端在背后调的命令，它自己一个事件都不写，而是：

1. 同步占用操作槽，并校验 `agent.status === 'idle'`、`agent.inbox.nextTurn.length === 0`、目标合法；
2. 需要恢复文件时先做**只读预检**（`readSnapshotRange` → `mergeSnapshots` → `planRestore`）：没有快照
   （shell-only 轮次）、范围无法证明完整、超限 / 符号链接或父级 junction / 副本缺失 / exec-host 写入，
   都在这一步直接返回 `{ kind: 'error', text }` ——**一个事件都不写、不开任何 turn**；
3. 复核（见上一节）通过后 `agent.followup(哨兵消息)`（`source.kind === 'redo-retract'`，id 每次现铸）——
   **唤醒 loop，让 loop 自己开 `turn/start` + `step/start`**，`phase.lastTurn` 正常递增，绝不撞号。
   预检得到的 plan 随操作 token 一起带过去；
4. `agent/pre-step` 认出哨兵：只让哨兵进入这一步（同批夹带的 injected context 全部丢弃——它们描述的是马上
   要被撤回的那段对话），记下一份 plan。若同一批里还有用户消息，本插件认输：settle 一条错误、把
   **所有**本插件内部哨兵（不只本次那一条）从这一批里滤掉，用户消息照常进入这一步；
5. `agent/request` 命中 plan 时（step 已打开、哨兵尚未落盘、`request/header` 尚未写、还没发模型请求）：
   用**同一份已算好的 plan**（`applyRestorePlan`）落盘；落盘阶段仍失败（例如副本在预检之后被删）则拒绝撤回、
   把错误带回命令结果。成功则追加真正的空 `system/message`（`replace target..surface 尾`，`sourceEventSeqs`
   覆盖整段），**随即** `agent.cancel({ kind: 'hook', reason: RETRACT_HOOK }, { keepInbox: true })`；
6. `prepareRequest` 下一行的 `signal.throwIfAborted()` 直接抛：哨兵不落盘、零模型请求、不触发 `agent/error`、
   `turn/end` 收成 `{ kind: 'aborted', reason: { kind: 'hook', reason: 'dsh-redo/retract' } }`；
7. 命令按**本次** turn 的 `turn/end`（或 operation 关闭）结算，之后只留一个**有界** macrotask 让驱动退休，
   再返回 `{ kind: 'success', sourceEventSeq: 替换节点 seq, text }`。用户或 goal 的下一轮不再拖住命令。

要点：

- **为什么能即时**：把"下一次发送"换成了一条 loop 自己认领的哨兵消息：它同样换来一个合法的 step，
  却在落盘前就被取消，于是既拿到了写入点，又一个事件都不多留。没有 `armed`、没有 TTL。
- **`agent/request` 必须 `prepend` 且自己调 `next()`**：cordis 的 waterfall 里，一个不调 `next()` 就返回的
  监听器会**否决**它后面所有监听器（官方 `fs-observation-policy` 正是这样占用自己的槽）。注册在别人后面时，
  撤回接管会被这样一个合法监听静默跳过：哨兵落盘、模型多调一次、命令报错。现在本插件排在最前、
  自己继续链，并在链返回**或抛错**之后都完成「写替换 → 取消 → 结算」；下游的错误在取消之后重新抛出。
  支持边界如实记录：比本插件更晚注册的 `prepend` 监听仍可能抢在前面否决链，任意 prepend 组合不作承诺。
- **取消原因必须落在日志里**（`RETRACT_HOOK`）：预检通过后落盘阶段仍失败的撤回不写替换，那一轮只能是
  `aborted`；客户端靠这个原因把它和"用户自己按了停止"区分开，才不会把用户停掉的回答也藏起来。
- **预检在开 turn 之前**：这是"被拒绝的点击不留痕"的唯一办法。`planRestore` 只读盘分类，`applyRestorePlan`
  只落盘应用，分类逻辑只有一处；撤回把预检结果带进 token，`agent/request` 直接应用它，所以同一批
  副本不会被两轮 `planRestore` 读两遍（`restoreSnapshot` 只是"分类 + 应用"的便捷串联入口）。
- **失败不卡死，也不被下一轮拖死**：`model.current()` 为空、prompt 装配抛错、agent 被 dispose 时，hook 根本
  不会跑。所以命令的结算点是**本次 turn 的 `turn/end` 或 dispose**（`settleOnOwnTurn`：settled 与 closed
  赛跑，step 前失败时按“queued 且未绑 turn 的下一个 `turn/end`”兜底），之后只留一个有界 macrotask 等驱动
  退休，再拿结果；拿不到就报错而不是挂住，也不会因为用户接着发下一轮而一直 busy。
- **哨兵不留队**：0.3.0-rc.1 在 `step/start` 结算 claim，但步前失败会把未结算的 claim 还回 `next-turn` 队头。
  命令在 loop 静止后按**本次消息 id** 移除自己的残留项；`agent/pre-step` 也会丢弃没有活操作认领的内部哨兵。
  正常用户队列不受影响。

### 2. 重新生成

**由 Host 的一条命令完成（S06）**：客户端点一下 = `/redo <seq> retry`（有文件改动时 `retry-files`），
Client 不再组织 prompt、不再传 base64、也不再手铸 `requestId`。

Host 侧的顺序是刻意的：

1. 从**持久日志**读回目标消息（`session.eventAt(target)`）——不是从客户端带过来的内容，所以断连、
   重新打开、甚至换一个视图都不影响；
2. `retry-files` 先走严格文件恢复（与撤回同一条 `planRestore`/`applyRestorePlan` 路径，失败则
   对话与文件都不动、不发新请求）；
3. 用真实内容 `followup` 一条**新消息**（新 id），`agent/pre-step` 只登记、`return next()`
   （不覆盖 user 批次的 decision）；
4. `agent/request` 在 loop 已打开的 step 里写替换，**不 cancel**——loop 正常接纳这条消息并发出
   **恰好一次**模型请求。

所以重生成是“一次模型请求”，不是“先撤回、再 emulate 一次发送”。命令结果区分两种失败：
未改动即拒绝（`changed`），与**已撤回但新消息未接纳**（`RETRY_NOT_ADMITTED`）——后者把原文
（只有文字，图片字节在这条路径上从未被读取）回填到面板的恢复区，不假装成功。

### 3. 仅恢复文件

`/redo <seq> restore` 立刻还原文件、一个事件都不写（Cline 的 "Restore Files"、Claude Code 的 "Restore code"）。
它走 `runMaintenance`，与正在写盘的 turn 互斥。

### 文件恢复＝快照 + 多轮合并

`fs/write-intent` / `edit-intent` / `delete-intent` 在**真正改盘前**按 Turn 捕获整文件
（`src/snapshot.ts` 内容寻址存到 `$DSH_HOME/redo/snapshots`，`src/record.ts` 每轮落一份索引）。

- **撤回到 targetTurn 时还原 targetTurn 及之后所有轮的快照**：按轮次升序合并每个路径的**最早前态**
  （早轮已有前态就保留早轮的；后轮新出现的路径取它首次捕获的前态，后轮新建的文件前态是 `absent`，还原即删除），
  一次性应用并汇总成一份 `RestoreReport`。只还原目标那一轮会让工作区留着模型已经不记得的后续改动。
- **两档严格度**由调用方选：撤回（`files`）是严格档——`planRestore` 先做**不写盘**的分类，任何路径注定
  恢复不了（超限 / 符号链接 / 父级 junction / 副本缺失 / exec-host / 冲突 / 无可信修改后状态）就在**命令里、开 turn 之前**拒绝（零事件），
  预检通过后写盘阶段的失败也照样拒绝撤回并回传计数；仅恢复文件是宽松档——用户只要文件，部分成功加报告
  好过什么都不做，但摘要后会追加 `range incomplete: …`，不会自称完整成功。
- **顺序不能反**：先还原、再写替换。反过来的话，还原一失败就留下「对话已撤、文件还留着这一轮的工作」两个事实。
- 覆盖范围与 Claude Code 的 `/rewind` 一致：`write`/`edit`/`apply_patch`/`str_replace_editor`；
  **shell 与未捕获改动的 MCP 工具不能自动还原**。范围内的 `coverage.opaqueTools` 由共享范围归约去重后
  送到确认面板，按工具名列出（例如 `pwsh`、`mcp__netcatty__exec`），而不是笼统说“终端改动”。确认面板
  默认内联前三个名称，其余通过可展开控件查看全部；名称只证明
  该调用没有产生可验证的文件快照，不证明它一定改了盘；因此文案是“无法确认文件未改动”。具体命令行参数
   不进入索引，避免把可能含凭据的参数复制到持久文件，也避免猜测第三方 MCP 工具的参数语义。默认只豁免
   宿主内置的 `read` / `read_image` / `glob` / `grep`；其他工具（含 MCP、未知工具）继续 fail-closed，
   需要豁免的第三方工具由用户在 `config.readOnlyTools` 显式配置。宿主没有工具自报文件影响的公开接口
   （[0004](adr/0004-declarative-tool-file-effects.md) 已核对并关闭），插件不发明协议。
- 快照必须持久：官方 `workspace-changes` 把捕获放在 `tmpdir()` 并随 Session 释放丢弃，展示够用，
  还原则重启即失效，所以这里自己存 `$DSH_HOME`。

### 可信修改后状态与 before / after / current 规则（P1/P2）

只记录 before 时，"当前还是不是 AI 改完的样子"无从判断：`A → B` 后用户改成 `C`，旧实现会直接覆盖回 `A`；
而把覆盖一律关掉（要求 current == before）又会拒绝 AI 正常改完的 `B`。所以每个 Turn 的每个路径同时记录
**可信 after**，恢复只在当前内容等于 after（或已经等于 before）时发生：

- **来源**：上游 `fs/observed(target, observation, actor)` 在写入成功后以工具体收到的同一个 `exec` 对象为 actor 发出
  `{ kind: 'present', version }`（删除为 `{ kind: 'absent' }`）。`TurnExecutionTracker` 只接受"actor 是已知执行、
  目标在该执行解析过 mutation intent 的集合里"的观察；读工具或其他执行的观察被忽略。`FsVersion` 是**不透明**
  令牌，只与 `ctx.fs.stat(target).version` 做相等比较，不解析。`tools/execute` 在工具体返回后、把结果交回 loop
  之前结算 after，后续 step 不会先插进来写文件。
- **证明**：version 相等后由 `digestFile`（`src/snapshot.ts`）用单句柄读回字节、前后 `fstat` 一致、受 `maxFileBytes`
  限制，再确认一次 version 仍相等，得到 `{ kind: 'file', digest, size, binary }`；删除则确认 `stat` 为 absent。
  任何一步不成立都写显式 `unknown` 及原因（`legacy` / `unverified` / `changed` / `failed` / `large` / `chain-broken`），
  不伪造 after。同 Turn 内最后一次写入胜出，但可信值不会被后来的 unknown 擦掉。
- **单一决策表**（`decideRestore`，`src/restore.ts` 一处）：current == 可信 after → 还原 before；current == before →
  `already`（不写盘）；其余 → `conflict`；没有可信 after → `unverified`。`RestoreOptions.overwrite` 已删除，
  严格与宽松恢复走同一条规则。`RestoreReport` 区分 `restored` / `removed` / `already` / `skipped`。
- **多轮合并**保留最早 before 与最后可信 after，但只有链连续（后轮捕获的 before 等于前轮可信 after）才可信；
  断链记为 `chain-broken`，不覆盖。
- **旧索引**保留可读、可预览、可提取原始副本（`readCopy` 不变），但缺少可信 after 时默认禁止自动覆盖；
  C2 证据只把"非 masked 且有可信 after"的条目计为可还原候选，全部不可信时显示 `unverified` 而不是"可还原 N 个文件"。

### 恢复只能作用于被捕获的路径身份（R3）

只检查"末级是不是符号链接"不够：父目录可以被换成 junction/目录符号链接，写入就会穿透到另一个文件。
所以预检与应用是同一套规则的两端：

- `planRestore` 对**完整目录链**逐级 `lstat`（父级 + 末级），任一组件是符号链接或 junction 就 skip，
  并记录"从哪一级开始不存在"；计划携带每级目录的 `dev + ino` 作为身份依据，以及 target 的种类；
- `applyRestorePlan` 在**每个写入/删除之前**重新核对这条身份链，失配就按 `symlink` / `conflict` 报告，
  不会"预检通过就一路写下去"；`absent` 的删除同样受父链约束，不会被重定向到别处；
- 这不是第二套分类：预检决定"能不能做"，apply 只是复核"还是不是同一个地方"，规则仍在 `restore.ts` 一处；
- **如实披露**：Node 没有 `openat`/`O_NOFOLLOW` 原子绑定，验证与写入之间仍有不可消除的残差竞态；
  这里做到的是"每次写前复核并绑定到刚验证的身份"，不是原子写入。跨进程同理（见保留策略）。
  末级目标在规划时记录 `dev + ino` 与当前内容摘要，apply 前重新核对同一身份与摘要：预检到 apply 之间
  若有人用同名**新普通文件**替换目标，会按 `conflict` 拒绝，不会覆盖或删除那个新文件；硬链接（`nlink !== 1`）
  同样按冲突处理。

### 范围完整性：证明不了就拒绝（R4）

旧实现只合并"还在盘上的索引"，于是目标轮的索引被回收、后轮索引还在时，严格恢复会**假成功**：
A 没恢复、B 恢复了，对话却撤了。现在把完整性当成一等事实：

- **每个关闭的 Turn 都落一份索引**：真改了文件就记路径，没改就是一条空记录并标明这一轮有没有跑过工具。
  因此"纯文本轮"能被证明为「已知未改」，不会因为"没有索引"被永久堵死；旧索引没有这个字段，按
  **unknown** 读——缺失永远不等于"没改"；
- **“没跑过工具”与工具执行阶段观测（`src/tool-tracker.ts`）**：执行绑定挂在两版共有的 `tools/execute`（`{ prepend: true }`）而非 `tools/pre-execute`，被审批/guard 拒绝或取消的调用不再进入 `opaqueTools`，前置 `tools/pre-execute` 短路 `{ kind: 'allow' }` 也不再跳过 `owners` 绑定导致漏捕获。通过 `config.readOnlyTools`（默认 `['read', 'read_image', 'glob', 'grep']`，设 `[]` 可完全关闭按名豁免）放行已知只读工具，其余工具 fail-closed；真正经过 DSH 文件接口的写入继续由运行期 `fs/*-intent` / `fs/observed` 捕获，MCP `readOnlyHint` 不参与判定（宿主适配也不把它带进 `ToolDefinition`）。没观测到起点的轮、轮关闭后的迟到写入仍记为不可证明完整；插件自身的严格恢复写入在发出它的那一轮里按普通修改捕获（`side` = 恢复前状态，`after` = 恢复后状态，逐路径写前捕获、写后记账），因此该轮是可合并的链节而不是 unknown；旧索引遗留的 `selfRestored: true` 仍按不可证明拒绝；
- **回收先写边界，再删索引**：`sweep` 在删除任何索引之前，先把会话级 `boundary.json`（tmp + rename）
  单调推进到"从这里开始才可能完整"；重启后据此区分 `swept`（被回收）与 `unknown`；
- `readSnapshotRange` 返回 `integrity`：`complete` / `swept` / `unknown` / `corrupt`，索引解析按格式校验，
  坏文件是 `corrupt` 而不是"当作没有"；
- 严格档：预检或**写入前的重新分类**发现 `integrity !== complete` 或任何 skip（含 `conflict` / `unverified`），就**零文件写入、零 replacement、零新 turn** 拒绝，
  并说明原因；`already`（当前已经是 before）不算失败；写入前重新分类按同一合并快照与完整性重新读盘，因此"确认后到真正写入前文件被改"不会先还原一部分再拒绝整次撤回；apply 内部仍保留逐路径身份/摘要复核，残余竞态下出现部分写入时报告仍如实列出计数与跳过原因；宽松档只恢复已知安全项，摘要后追加 `range incomplete: …` 与已恢复/跳过说明；
- 索引写入排在本会话的写队列里，读取前 `whenRecorded()` 排空；但 `whenIdle()` 只证明 loop 静止，
  **不等于 fsync**，崩溃持久性没有额外承诺。

### 保留策略

- 加载时扫一次 + 每轮结束扫一次（**只在 turn 关闭后**，绝不在写路径上）：先写边界，再删索引，最后按幸存
  索引引用的 digest 删副本——共享 digest 只要还有索引引用就不删。
- **capture 的生命周期没有无引用空窗**：`CaptureLedger` 把 capture 从 `open` **同步**移到 `closing`，
  索引写成功后才进入 `published`；`closing` 期间它的 digest 仍算保护集。关闭失败会释放保护并上报，
  不会让副本永久占着。
- **store 级进程内互斥**：对象写入、索引发布、sweep 的「取保护集 + 删除」都走同一个按 root 的锁，
  所以 sweep 不会在"索引写了一半"或"副本刚写、索引还没发"的窗口里把活跃副本当 orphan 删掉；
  保护集在锁内同步读取，不会 await 一个可能等锁的 capture。
- **跨会话并发**由此覆盖；**跨进程没有锁**，两个进程共用同一个 `$DSH_HOME` 时的交错未实现，已披露。
- 命令的结算**不再等 loop 静止**（S11）：收口点是本次 turn 的 `turn/end` 或 dispose，之后只有一个有界
  macrotask，所以点撤回的 busy 时长不再包含用户后续那一整轮。S12 的 writer 锁同样在加载时取得，
  锁被占用时这个进程按 reader 处理：不 capture、不发布索引、不 sweep、文件恢复明确拒绝。
- ranged read 只报**第一个**不能证明完整的原因（回收 / 缺索引 / 损坏）；宽松档因此可能只说明其中一项。
- 会话目录按**该会话自己的幸存数**判断是否删除；`stat` 失败按「刚写过」处理，宁可下次再收也不误删。
- 会话被回收后，目录里可能只剩 `boundary.json`，直到边界本身超过 `keepDays` 才整目录删除。

### 配置（`src/config.ts`）

`Config` 用**手写 standard-schema**（`{'~standard': {validate}}`），不引 schemastery：cordis 的 `resolveConfig`
只读 `Config['~standard'].validate`，手写就能维持零运行时依赖。越界、非整数、非数字或非法工具名一律**抛错**而不是静默取默认值
（`keepTurns` 1..10000、`keepDays` 1..3650、`maxFileBytes` 1..64MiB、`readOnlyTools` 非空字符串数组、去重、上限 128，默认 `['read', 'read_image', 'glob', 'grep']`，设 `[]` 可关闭按名豁免）。

`fs` 是**必需** inject（`['agents', 'commands', 'fs']`）：cordis 的 inject 只接受服务名，没有可选依赖语法。
写成 `['fs', { required: false }]` 会被当成两个依赖，fiber 永远停在 `pending`——所有单测绿、宿主里插件没加载。

## 浏览器半（`src/client/`）

浏览器半边按**能力驱动声明生命周期**选位，官方气泡、时间、复制、`user.before` 与任何第三方 user action 全部保留：

- **`conversation.chat.user-actions`（主入口，`RedoUserActions`）**：通过 `wireUserActionsSeat` 监听宿主官方 `slots.inject('conversation.chat.user-actions', ...)`。在声明了该槽的宿主上，激活 `SeatPresence` 并在每条持久用户消息气泡下方 `时间 [复制]` 紧右侧渲染原生 28×28 图标按钮（`↻ 重新生成` / `↶ 撤回`，含报错/无回复轮）。使用 `WeakMap<ChatSnapshot, ReadonlyMap<string, RedoTarget>>` 做 O(1) 目标查找与 `sameTarget`/`sameComposer` 比较，流式输出期用户气泡 0 次重渲染；不可用态走原生 `aria-disabled` + `data-unavailable` + `onClick` 守卫以保留悬停提示；确认展开或运行中打 `data-action-ongoing="true"` 配合 CSS 规则保持历史悬停隐藏行可见。
- **`conversation.chat.turnTail`（自动兜底，`RedoTurnTail`）**：订阅 `SeatPresence`——当 `user-actions` 激活时返回 `null`（零重复按钮）；在未声明 `user-actions` 的宿主或自定义 `user` 渲染器、或声明动态坍塌时自动接管，按 `owner.turn.turn` 从 Chat location index 取本轮直接用户消息（排除 steering/context/turn-trigger/goal/synthetic/hidden，绝不用 `owner.seq` 当 target）。
- **锚定确认浮层与 `conversation.input.dock`**：正常确认在触发按钮旁打开，支持视口翻转、尺寸变化重定位、外部点击和 Escape 关闭；触发锚点不存在或卸载时回退到粘底 `input.dock` 并附单行目标消息摘要。运行中占位、原文恢复与全部错误/还原反馈仍由 `RedoOperationPanel` 承接；隐藏协调器 `RedoVisibility` 仍挂在 `input.dock`。

### 确认决策表与拒绝本地化（`src/client/confirm-policy.ts` / `src/protocol.ts`）

撤回与带损失的重新生成均由唯一纯函数 `resolveConfirmPolicy(pending, evidence)` 驱动（7 态真值表）：

- `none`（窗口证明无工具运行）：跳过 C2 查询（0 次 `readBytes`），紧凑单行「撤回 / 取消」；
- `checking`（C2 查询进行中）：显示「正在检查文件快照…」，不闪现红色文件按钮，对话按钮与取消立即可用；
- `available`（完整范围且 `candidates > 0`）：显示可还原文件数，提供严格联动、仅对话、仅还原文件与取消；
- `clean`（`no-snapshot / plain`）：提示「未改动文件」，隐藏全部文件按钮；
- `unrestorable`（`no-snapshot / tools-without-capture` 或 0 候选的 `swept`/`corrupt`）：明确说明原因；有工具名时
  点名文件改动未被捕获的工具，隐藏必然报错的文件按钮；
- `partial`（有已捕获候选但范围不完整）：隐藏必然被拒的严格联动按钮，保留「仅撤回对话」+ 宽松「仅还原已捕获文件」；
  可读索引里有未捕获工具时同时列出名称；
- `unknown`（C2 不可用/ACL/预算/缺索引）：提示提交时校验，保留全部操作按钮交由 Host 唯一严格预检裁决；
  已读到的索引若含未捕获工具，仍列出这些名称。
- **路径预览**（`IndexEvidence.paths` → `ConfirmPolicy.paths`）：可读索引按路径给出四种索引级结论——`restore`（可信 after 且前态为文件）、`remove`（前态 absent，还原即删除）、`unverified`（无可信 after）、`blocked`（masked 前态或 exec-host）。面板以「路径预览（提交时复核）」汇总并用原生 `<details>` 展示分组路径，每组渲染上限 50 条；同时明确当前磁盘的 `already` / `conflict` 仍由 Host 的 `planRestore` 在提交时决定（已恢复不重写、冲突跳过，严格撤回遇冲突拒绝整次）。浏览器不读取当前工作区文件、不复制 Host 的目录身份/权限/字节校验，因此不会给出会与 Host 结论漂移的“已恢复/冲突”预演。

Host `CommandResult.text` 保持可读英文日志；`src/protocol.ts` 的 `parseHostRefusal` 识别本插件发出的拒绝文本并由 `localizeFailure` 按 `zh`/`en` 渲染简洁提示，未知文本原样透传。

确认由**会话级操作状态**（`src/client/operations.ts`）承载，而不是行内组件：

- 行只负责把「目标 seq、文字、图片、后续轮数、文件证据、确认时输入框是否为空」捕成一份 `PendingAction`，
  然后打开确认；点击再次同一行不会有第二个确认；
- 执行期间 `busy` 是 **Session 级唯一所有权**：第二个破坏性动作被拒绝而不是排成两条；
- **每个破坏性提交点重验**：执行前、读图等 await 之后、以及还原之后写替换/发送之前，都重读目标是否
  仍存活、Session binding 代次是否仍是同一代、`running` 是否仍为 false、确认时看到的「后续轮数 / 文件证据」
  是否仍一致。范围变了不静默执行，而是刷新确认并让用户再点一次（`error.changed`）；
- 执行只调**一条命令**（`/redo <seq>` 或 `/redo <seq> files|restore|retry|retry-files`）；S06 之后客户端
  **不再组织 prompt、不再传 base64、也不再手铸 requestId**，所以“读图期间开始的运行中轮次被静默 queue”
  这类问题在重生成路径上不存在了；
- 失败分两类各自归位：命令拒绝 = 什么都没发生（文件与对话都不动）；命令报 `RETRY_NOT_ADMITTED`
  = 已撤回但新消息未接纳，原文进恢复区，绝不假装成功。

### 永久撤回后的回填

撤回成功后，内容由**存活的 composer 面**承接，而不是已经卸载的行：

- 图片字节在命令**之前**读到手里；命令成功后仍以 `File` 形式留在内存的恢复区（不是草稿，避免被拒时
  留下无主上传）；
- 只有「确认时输入框为空」且「此刻仍为空」才**自动采用**：先 `focus()`，再 `setDraft()`，再用
  `createDrafts` 建附件并 `addAttachments()`；
- 输入框此前有草稿，或用户在等待期间输入了新内容，**绝不覆盖**：恢复区保留，给出明确的
  `采用恢复内容 / 放弃` 选择；采用本身是用户点下的，才允许替换；
- `addAttachments` 的返回值要检查：被 composer 当前阶段拒绝时保留恢复区并说明原因
  （`error.attachment-busy`），不丢图片字节；
- 重新生成并恢复文件在「撤回已成功、发送失败」时同样把文字和已读图片放进恢复区；
- 恢复区是未完成操作的临时内容，不持久化、不靠 TTL、不写 localStorage；页面刷新即丢弃，这是已知边界。

### 整轮隐藏与 flow 生命周期

撤回后要离开屏幕的是**整轮**（消息、回答、工具卡、过程行、用量行），插件仍然只负责这一步：

- 协调器挂在 `conversation.input.dock`，只渲染一个隐藏锚点；它不认自己的 DOM 子树，而是从锚点的
  `closest('[data-conversation-session]')` 找到本 Session 的 flow；`hiddenTurns()` /
  `shadowedCommandKeys()` 仍由 `binding.eventSource` 的事件窗口推导，不建客户端账本；
- **所有权与刷新分开**：每个协调器实例在 mount 时登记一个不可复制的 claim，cleanup 幂等释放；
  表 revision 变化只刷新标记，不再登记新 claim（旧实现每变一次 revision 就 retain 一次、只 release
  一次，最后一行卸载后标记泄漏，R7）；
- **flow 发现靠 DOM，不靠日志 revision**：协调器在会话包装器上保留一个受控观察器，只对
  「新增/移除了 flow 形状的节点」作出反应并调用同一套 reconcile；per-flow 观察器仍负责行级候选，
  所以切 view 后重建的 flow 即使日志没有任何变化也会被认领（R8）；
- Session 被释放/重新 materialize 时，range feed 与 running source 按 binding 代次重挂；
  订阅的是新窗口，不会挂在已销毁的窗口上；
- 一个 flow 仍然只有一个行级观察器：`TURN_MARKS` 按 reader 身份引用计数，初次查询整个 flow，
  之后只索引新增子树，移除页面会释放候选，跨 flow 移动不会撤掉目标 flow 的标记；
- 隐藏规则仍覆盖三类轮：被区间覆盖的轮、只装替换的撤回轮、被 `RETRACT_HOOK` 中止的失败撤回轮；
  用户自己按停止的轮次不藏。迟到工具/用量行、分页、goal 轮、命令卡文本结果由观察器与 revision 覆盖。

### 本地化

- 字典仍由 `ctx.locale.register('redo', { zh, en })` 注册；seat 在注册时声明 `locale: 'redo'`，
  组件使用框架给的 `t`（`PropsLocale`），**不再**自己读 `locale.getLocale()` 拼格式化函数（C1），
  语言变体与 fallback 交给宿主的 locale 服务；
- 文案只说一次损失范围与不可撤销；文件能力、终端限制、恢复结果各自只出现一次。

### 文件能力（C2 边界）

- 「这段改没改文件」仍是从会话自己的事件窗口读出的三态证据（`changed` / `none` / `unknown`），
  不是快照能力；`none` 才允许一键重新生成，`unknown` 保留确认与恢复入口。
- **C2 已接线**（S02）。Host 在官方 `webserver/index-inject` 表里推一行 `__DSH_REDO_BOOT__ =
  {schema:1, snapshotRoot, pathSeparator}`，**只给 owner**（非 owner / 无 peer / Host 无 home 一律 `null`，
  行内没有凭据、profile 配置或索引内容）；客户端读这一行，用**同一份** `index-format` 解码器与完整性规则，
  经 Session ACL 的 `readBytes` 读同一个 index/boundary。
- 一次确认一次查询：128 个 index、单 1 MiB、总 8 MiB、并发 4、8 秒，页 offset 必须连续；四态答案是
  `available` / `partial` / `no-snapshot`（区分“纯文本未改”与“跑过工具无捕获”）/ `unknown`。
  读取被拒、文件在读取中移动、预算或 deadline 用尽都是 `unknown`，**绝不是“没有快照”**。
- 这仍然只是**索引证据**：它不证明路径身份、权限或副本字节，所以面板的措辞是“有 N 个路径有前态（提交时
  宿主仍会严格预检）”，执行时由 Host 的 `planRestore` 决定。面板另按可读索引展示路径预览（还原/删除/无法确认/
  无法还原分组），不读取当前文件，也不预演 `already` / `conflict`；执行时仍由 Host 重新分类。`workspaceFiles` / `commands` 两个 Remote namespace
  由 `src/client/remote-namespace.ts` 在需要时通过 `ctx.get()` 读取：先 `remote:<ns>`（cordis `4.2.2+`），
  缺失时回退 `remote.<ns>`（cordis `4.2.1`）。不把它们写进 `inject`，因为 cordis 的 inject 没有可选依赖语法，
  且 0.4 的临时点号兼容层以后会移除，写死任一拼写都会让整条客户端 fiber 永久 pending。
- 真实 Cordis 激活由 `test/activation.test.ts`（Host）与 `test/client-activation.test.mjs`（浏览器 bundle）覆盖；
  历史双宿主交互验证见[验证记录](<plans/verify-2026-12-14-dual-host.md>)。像素级视觉、Lexical 输入法、
  Node 24 与 POSIX 仍未覆盖。

## 不给用户加命令

命令没有隐藏开关，`commands.list()` 会把每个注册项都送进斜杠菜单，也**每次调用都往时间线追加一条可见的
`command/run` 卡片**，所以 `/redo` 只作为客户端背后的传输细节存在；它产生的卡片由 `hideCommandCard`
按"它撤回的目标是否已被遮蔽"隐藏（`/redo <seq> restore` 是例外：它不写日志，直接按参数隐藏）。

## 验证

**2026-12-13 实施轮（S02–S13；本机 Windows，Node 26.14.0，DSH `0.3.0-rc.1` / cordis `4.2.0` / React 19.3.1）**：

```sh
npm run typecheck                                  # exit 0
npm test                                           # exit 0：303 项 / 302 通过 / 0 失败 / 1 跳过
npm run build                                      # exit 0（lib/index.js 约 52 kB，lib/client.js 90.0 kB）
node scripts/check-contract.mjs                    # exit 0
node scripts/check-build.mjs                       # exit 0
```

**本轮新增的窄测都能单独跑**：`index-format`（解码/完整性）、`index-evidence`（四态与预算）、`index-source`
（启动数据/地址/页读器）、`index-c2`（Host 写、页面读的端到端）、`writer-lock`、`targets`（契约表）、
`activation`（真实 cordis：fiber 到 ACTIVE、真实 `ctx.emit` 推出启动行、锁按 pid 写入并在 dispose 后释放、
第二个实例降级为 reader）。
变异检验用过：跳过 digest/size 校验、放宽 opaque 规则、把 `markTurnUnobserved` 移出队列、独占创建改回覆盖、
retry 分支加 `cancel()`、reader 注册退化成“已注册即算自己”、每 claim 一只发现 observer、把 candidate 升成
verified —— 各自都让对应测试转红，恢复后全绿。

**2026-12-13 收口轮（历史，见下表的层次说明）**：

```sh
npm run typecheck                                  # exit 0
node --test --test-timeout=60000 "test/*.test.ts" "test/*.test.mjs"
                                                   # exit 0：233 项 / 232 通过 / 0 失败 / 1 跳过
npm run build                                      # exit 0（lib/index.js 51.8 kB，lib/client.js 65.2 kB）
node scripts/check-contract.mjs                    # exit 0
node scripts/check-build.mjs                       # exit 0
```

跳过项是原有的 Windows 文件符号链接用例（创建需要提权）；父目录 junction 的实盘回归改用
`fs.symlink(..., 'junction')`，在本机真实执行。

**历史接线的实际层级（2026-12-14 前）**：real-loop确实用生产Context/TestKit/Agent/Session/commands与离线Adapter，但它直接apply(ctx as never)，默认TestKit也未必挂fs，尚未证明必需inject完整激活；wiring是fakeCtx。客户端是生产组件+jsdom/public faces，尚未证明发行Slots/Renderer/SessionInput完整组合。2026-12-14 已用隔离宿主在 `0.2.2-rc.5`/`0.3.0-rc.1` 上补真实 GUI 激活、turnTail 渲染、input.dock 面板与 C2 证据；真实 Cordis 激活由 `test/activation.test.ts` 覆盖。N6 的像素/Lexical/Node24/POSIX 仍未跑。

**前轮回归与变异记录（本次只回读，未重跑；不得将所有变异记录都等同于修复前TDD证据）**：

- `test/redo.test.ts`（22）：三种模式在第一个 await 前占用同一操作槽；并发 files/files、files/restore、
  retract/restore 冲突拒绝；预检期间用户/goal 入队则拒绝；release 比较 token；只按本次 id 清队列；
  同批 rival 过滤**所有**内部哨兵，且把批次交回 pre-step 链（下游监听器仍执行、用户消息照常进入）；
  缺模型/装配失败/dispose 不卡死；连续撤回冷读。
- `test/real-loop.test.ts`（6）：不调 `next()` 的合法 request 监听、下游抛错、缺模型、装配失败、
  dispose、正常 prompt 不被吞。断言命令结果、adapter 调用次数、哨兵 user/message 数、replacement 数、
  `turn/end` 原因与 `agent/error` 缺席。
- `test/restore-flow.test.ts`（20）：严格档在范围不完整（swept/unknown/corrupt）时零写入零替换零 turn；
  keepTurns=1 实盘旧假成功；索引损坏；shell-only；纯文本；混合 exec-host；缺失副本；
  预检后父目录被换成 junction 时命令拒绝。
- `test/snapshot.test.ts`（30）/ `test/retention.test.ts`（16）：父 junction、多级链、预检后目录/目标被替换、
  `absent` 删除不写穿；边界先写后删；closing 保护到索引发布；失败关闭释放保护。
- `test/wiring.test.ts`（11）：`prepend` 接线、捕获必须 await、exec-host 不碰本地 fs；
  未观测过的轮记为 `unknown`、观测过且没跑工具的轮可证明"没改"、轮关闭后的迟到写入把记录降级为 `unknown`。
- `test/client-attachments.test.mjs`（21）：读图在命令之前、命令在草稿之前；读图期间开始新轮/换代/范围变化
  都拒绝提交；发送失败保留恢复内容；focus→draft→attachments 顺序与附件接受结果；回填字节是复制后的自有
  buffer，不是宿主视图；恢复区采用/放弃。
- `test/client-hidden-rows.test.mjs`：turnTail 的 0/1/多条直接用户消息、按 owner Turn 取节点、
  goal/steering/context/hidden/synthetic 排除、`owner.seq` 不作 target；确认在触发按钮旁浮层、
  无锚点时回退 `conversation.input.dock`；官方复制与第三方动作保留；busy/Escape/错误归属；revision 不累积 claim；
  切 view 重建 flow 仍隐藏；StrictMode 下每 flow 单观察器、卸载后标记归零。
- `test/client-hidden-turns.test.mjs`：生产入口 + 真实 fixture；窗口复用、流式过滤、命令快照缓存、
  运行态通知、Session 重建后重挂；动作槽按能力在 `user-actions` 与 `turnTail` 间自动选择。
- `test/intervals.test.ts`（27）/ `test/hidden-turns.test.ts`（16）：区间推导、goal 轮、撤回轮、
  用户停止的轮不藏、三态文件证据。

**变异检验**（每条都让指定回归变红）：revision 变化时重复 retain（R7 泄漏用例红）、
去掉会话包装器上的 flow 发现观察器（R8 切 view 用例红）、读图后不再复核 running/代次/范围（R10 三条红）、
忽略 `addAttachments` 的拒绝（R6 附件用例红）、把 `focus` 放到 `setDraft` 之后（顺序断言红）、
pre-step 的 rival 分支只过滤本次哨兵（残留哨兵用例红）、去掉 closing 保护（ledger orphan 用例红）、
让 integrity 恒为 `complete`（R4 七条红）、禁用目录链检查（R3 命令级用例红）。

**未验证**：实际像素/缩放/读屏/触屏尺寸；Lexical 光标与输入法（自动回填后的末尾光标已在本机真机检查）；
真实语言包与中文 fallback 变体；CI Node 24；POSIX 目录符号链接实跑（本机只跑 junction，代码路径相同）；
跨进程共享 `$DSH_HOME` 的交错；崩溃后的 fsync 持久性。

**2026-12-13 首轮历史基线（先于收口，保留作对照）**：185 项 / 184 通过 / 1 跳过，`typecheck`/`test`/`build`/
两个契约脚本退出 0。它不能证明 R1–R10 已通过——复审用真实 loop、实盘故障注入和实际 React 生命周期探针
分别复现了 request 短路、路径写穿、范围假成功、closing 保护缺口与 UI 泄漏。

**2026-12-10 口径**：173 项（172 通过，1 项在 Windows 上因创建符号链接需要提权跳过）。

本轮性能指标、复跑命令和测量边界见 [性能验证记录](performance-2026-12-10.md)（该记录针对 0.6.2，
本轮没有重新测吞吐，也没有把 bundle 变化当作性能结论）。

**真机**（packaged GUI + `redo-test` profile + 本地非官方网关）：见 `AGENTS.md` 的「已验证」一节；
本轮**未运行**，那里的记录仍是 2026-12-09 的历史证据。

## 排障

```sh
node scripts/dump-session.mjs <session.v4.jsonl.zstd>   # 解码一份会话
node scripts/check-sessions.mjs <目录或文件>             # 用上游 V4 校验器逐份冷读，报第一处坏事件
node scripts/repair-session.mjs <日志>                   # 修 turn 号撞车（先 --dry-run 验证，写盘前自动备份）
node scripts/hidden-turns.mjs <日志>                     # 用真实日志回放"哪些轮会离开屏幕"
node scripts/trim-fixture.mjs <日志|fixture.json> <fromSeq> <toSeq> <out.json>  # 裁成 fixture（只保留事件结构字段）
```
