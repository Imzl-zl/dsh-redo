# dsh-redo

DSH 插件：编辑/重试已发送的用户消息并重新生成。

## 固定事实（无需每次重新交代）

- **DSH 源码**：`D:\sudy\github\deepseek-harness`（monorepo，pnpm workspace）。
- **运行中的 DSH**：打包版 `D:\soft\DeepSeek Harness\resources\app.asar\dsh\`；Web GUI 端口每次启动都会变，
  以运行时给的 URL 为准，不要把端口写死。
- 本仓库是**外挂插件**，不改上游源码；上游只读引用。
- **已发布 npm**：`dsh-redo`（无 scope，公开，账号 `imzl`）。**发版只走 tag 驱动的 CI**，见下文「发版」。
  紧急情况下的手工发布事实（踩过一次，别重复踩）：npm 对新包首发用**暂存发布**，先落 `0.0.0-stage`
  占位、真版本进审核、几分钟后自动成为 `latest`；`npm publish` 要求 2FA 时给的网页链接会被 npm
  打成 `***`，所以只能网页建临时 granular token 并用 `--//registry.npmjs.org/:_authToken=…` 传入
  （`NODE_AUTH_TOKEN` 会被 `~/.npmrc` 的 web token 盖掉），发完**立刻在网页删掉**。
- **测试渠道**：`redo-test` profile **不许走官方渠道**。它的 `cordis.patch.yml` 当前把默认模型指到本地
  magpie 网关（`http://127.0.0.1:3425/v1`，key 用凭据里的 `MAGPIE_GATEWAY_KEY`，默认模型是一个
  `free/...`-系路由）；历史记录里的本地 Cherry 网关 `http://127.0.0.1:23333/v1` 现在没有在监听。
  用哪个都行，只要不是官方额度；以运行时打印的 URL 和模型选择器为准。
- **`redo-test\node_modules\dsh-redo` 必须是指向本仓库的链接**（junction / `link:`），不能是克隆或拷贝：
  宿主只从 profile 的 `node_modules` 解析插件，一份克隆会停在"装的那天"，改完代码也不生效——2026-10-29
  就因为那里是一份 10/26 的克隆，把"改完了"误当成"隔离实例里生效了"。宿主加载的是 `lib/`，所以链接后仍要
  `npm run build`。`desktop` 那份是 npm tarball 拷贝，属于发布形态，不要当开发入口。
- **兼容性契约是 `engines.dsh`**，不是 devDeps：DSH 在安装和 profile 启动时按这个范围决定装不装、加不加载
  （`packages/boot/app-boot/src/plugin-compatibility.ts`；声明了 `engines.dsh` 时 peer 依赖被忽略）。devDeps
  只是**类型检查目标**。范围两端由 CI 的 `compatibility` 矩阵各装一次依赖验证，改范围必须同时改矩阵。
  DSH ↔ vendored cordis 绑定：`0.2.0-rc.1`→`4.0.4`、`0.2.1-rc.5`→`4.0.5`、`0.2.2-rc.1`/`0.2.2-rc.2`→`4.1.0`。
  `0.2.0-rc.1` 上 `renderFactorySlot` 和 `UserContentData` 还不存在（类型直接过不了），扩展点下界是
  `0.2.1-rc.2`；当前插件还依赖 `Session.readAttachment(ImageAttachmentRef)`，所以已验证范围从 `0.2.2-rc.1` 开始。
  `ctx.sessions.scope(SessionId)` 与 `SessionInput.focus()`（回填后自动聚焦用）在 `0.2.2-rc.1` 就存在，已在本机
  用 `scripts/pin-dsh-deps.mjs` 装 rc.1 实跑过 `typecheck` + `test`。
- **滚版本，不写兼容垫片**：需要更新的宿主 API 只在**更新**的 rc 里有时，直接抬高 `engines.dsh` 下界并同步
  `.github/workflows/ci.yml` 的矩阵版本；源码里**一律不写**版本判断、`try/catch` 探测分支或双路径垫片。理由：
  DSH 的 rc 之间没有语义化保证，探测分支会在某个 rc 上静默走错路，而抬高下界让不兼容的组合在安装/启动时
  就被 DSH 自己挡掉。历史范围变更见 [CHANGELOG](CHANGELOG.md)（`0.4.1` 把下界从 `0.2.0-rc.1` 抬到
  `0.2.1-rc.2`，`0.4.2` 又抬到 `0.2.2-rc.1`）。
- **插件对宿主零运行时依赖**：`src` 里对 `@deepseek-ai/*` 全是 `import type`，构建产物 `lib/*.js` 里出现
  0 次。这保证不需要把宿主包打进插件，但不代表宿主 API 跨版本兼容；修改公共 API 参数或行为时，必须重新验证并收窄 `engines.dsh`。
- 结论与接入点调研见 [docs/research/2026-10-24-edit-resend-seams.md](docs/research/2026-10-24-edit-resend-seams.md)；
  面向人的设计与验证说明在 [docs/design.md](docs/design.md)，README 只放安装与用法。

## 不可违背的约束（读源码得出，别再试错）

1. 会话是 **append-only 事件日志**：已落盘的 `user/message` 不能改文本，只能追加一次 **surface replace**（`{op:'replace',startSeq,endSeq}`）遮蔽旧区间。
2. `developer/message` / `system/message` **必须落在已打开的 turn+step 内**且 turn/step 精确匹配，否则重启后 JSONL 读取报 `SessionPersistenceCorruptionError`。`user/message` 无此约束。
3. surface 替换的 `sourceEventSeqs` 必须**完整覆盖**被遮蔽的当前 surface 节点。
4. surface 节点 0 若是 `system/message` 则受保护，只能由 `system/message` 单节点改写。
5. **不存在"无输入的 turn"**：loop 只有 claiming 到非空消息才会发起模型请求；空消息批次直接结束 turn 且不调模型。
6. 原生没有"编辑已发送消息"的 RPC；`updateQueue(edit)` 只作用于**未发送**的队列项，`sessions.fork({atSeq})` 是唯一公开的"回到过去"能力。
7. **turn 边界归宿主，插件一律不许自己开 turn**：`turn/start` 只能在**没有未关闭 turn** 时开，且编号必须等于"已关闭
   turn 数 + 1"，否则冷读报 `SessionFormatError: turn/start does not open the expected turn`。loop 的编号来自它自己的
   计数器（`agent-loop/src/agent.ts:329` `phase.turn + 1`），只在创建 agent 时从日志折叠取一次
   （`agent-loop/src/index.ts:569`）——插件插进去的 turn 它看不见，下一次轮次必然复用同一个号并把会话写坏
   （2026-10-29 就这样毁了一份 3700 事件的会话）。撤回只能写在 loop 已打开的 step 里（`agent/request`），
   编号天然一致。
8. **宿主会销毁并重建 Session，`eventSource` 与运行态 store 都是新对象**：最后一个视图释放会话时引用计数归零 →
   `retireScope` → `SessionManager.drop` 删掉实例（连同它的 `eventSource`）；再进入会话时 `materializeScope`
   新建一个 Session。`retainInfo(id).subscribe` 是宿主自己的代次信号（引用计数离开/回到 0 时发布）。所以任何按
   `sessionId` 缓存的订阅**必须按代次重挂**，只判断"订阅过没有"会让订阅永久挂在已销毁的窗口上：之后追加的
   `system/message replace` 再也不触发重算，撤回的 UI 要等下一次重新进入/重挂才生效（2026-12-09 "撤回后 UI 不消失、
   切走再回来才消失"，`test/client-hidden-turns.test.mjs` 的 re-materialize 用例锁住它）。

## 插件协议（已实现并实测）

三条路径，同一个追加，**都不开 turn**：

- **撤回＝先只读预检，再借 loop 的一轮并当场取消**：`/redo <seq>` 是客户端在背后调的命令。它校验空闲态
  （`agent.status === 'idle'`、`agent.inbox.nextTurn` 为空）与目标合法后，**先**对 `files` 变体做只读预检
  （`readSnapshotRange` → `mergeSnapshots` → `planRestore`）：没有快照（shell-only）、超限 / 符号链接 / 副本
  缺失，都在**调用 `agent.followup(哨兵)` 之前**直接返回 `{kind:'error'}`——一个事件都不写、不开任何 turn。
  预检通过后 `agent.followup(哨兵)` 唤醒 loop 让它自己开 `turn/start`+`step/start`；`agent/pre-step` 认出哨兵
  （`source.kind === 'redo-retract'`）只让它进入这一步；`agent/request` 在 step 已打开、哨兵尚未落盘时用
  **同一份已算好的 plan**（`applyRestorePlan`）落盘，再写 `system/message(replace target..surface 尾)`，随即
  `agent.cancel({kind:'hook', reason:'dsh-redo/retract'}, {keepInbox:true})`。
  `prepareRequest` 下一行 `signal.throwIfAborted()` 抛错，于是哨兵不落盘、零模型请求、不触发 `agent/error`，
  该轮收成 `aborted`（原因为 `RETRACT_HOOK`）。命令 `await whenIdle()` 后返回带 `sourceEventSeq` 的 success。
  **没有登记状态**：旧的 `armed`/`ARM_TTL_MS`/`/redo off` 全部删除。
- **重新生成**：客户端把目标写进 prompt 的 `requestId`：`redo:<targetSeq>:<uuid>`（每击一次必须换 uuid，Host 会按 rpcId 去重）；
  `agent/pre-step` 从认领到的消息上读回来，`agent/request` 在已打开的 step 内写同样的替换。
  **文件恢复不在这条路上**：request id 里没有 `files:` 段了（`REDO_REQUEST_ID` 是 `/^(\d+):/`），
  要恢复文件时客户端先调 `/redo <seq> files`，成功后用**普通 prompt**（不带 `redo:`）发原内容。
  这样“严格文件恢复”只有一处实现，宿主不会再有第二套更宽松的恢复路径。
- **仅恢复文件**：`/redo <seq> restore`，只动文件、零事件。
- **文件恢复＝快照 + 多轮合并**：`fs/write-intent` / `edit-intent` / `delete-intent` 在**真正改盘前**
  按 Turn 捕获整文件（`src/snapshot.ts` 内容寻址存到 `$DSH_HOME/redo/snapshots`，`src/record.ts` 每轮落一份索引）。
  撤回到 targetTurn 时还原**该轮及之后每一轮**的快照：按轮次升序合并每个路径的最早前态（后轮新建的文件前态是
  `absent`，还原即删除），一次应用、一份报告。顺序不能反：先还原、再写替换，否则还原失败会留下
  「对话已撤、文件还留着这一轮的工作」两个事实。
  - **两档严格度，且预检在开 turn 之前**：撤回（`files`）是严格档——`planRestore` 先做不写盘分类，任何注定
    恢复不了的路径（超限 / 符号链接 / 副本缺失）在**命令**里就拒绝（不开 turn、零事件）；预检通过后落盘阶段
    若仍失败（I/O 突发），也拒绝撤回并把计数带回结果，那时才走 cancel 兜底。仅恢复文件是宽松档——部分成功
    + 报告，好过什么都不做。
  - **分类只有一处、副本只算一次**：`planRestore` 只读盘分类，`applyRestorePlan(plan)` 只落盘应用；
    `restoreSnapshot` 只是两者串联的便捷入口。撤回把预检拿到的 plan 带进 `retraction`，`agent/request` 直接
    应用它——旧实现里 `restoreRange` 与 `restoreSnapshot` 各调一次 `planRestore`，同一批副本被读了两遍。
  - **shell 改的文件撤不回来**：这种轮次没有索引，命令明说「没有快照，终端命令的改动无法恢复」，
    不假装成功、也不误报"命令没挂载"。
  - **监听必须 `{ prepend: true }` 且自己调 `next()`**：`fs-observation-policy` 独占这个单槽决策位
    且**不调 `next()`**，注册在它后面的监听永远不执行。
  - **捕获必须在 intent 瀑布里 `await` 完成**：`next()` 只返回写入*决策*，工具是在瀑布结算后才落盘；
    只启动不等待会与写入竞争，把**新**字节存进快照，让每次还原都变成空操作（开发时踩过）。
  - 覆盖范围与 Claude Code 的 `/rewind` 一致：`write`/`edit`/`apply_patch`/`str_replace_editor`。
  - 快照必须持久：官方 `workspace-changes` 把捕获放在 `tmpdir()` 并随 Session 释放丢弃，展示够用，
    还原则重启即失效，所以这里自己存 `$DSH_HOME`。
  - **保留策略可配置**（`Config`，见下）：加载时扫一次 + 每轮结束扫一次，先删索引、再按幸存索引引用的
    digest 删副本——共享 digest 只要还有索引引用就不能删。清理**绝不在写路径上**：删掉一个撤回正要读的
    索引，会毁掉用户最可能去撤回的那一轮。`stat` 失败按「刚写过」处理，宁可下次再收也不误删。
  - **跨会话并发**：清理只看盘上的索引，而进行中的 Turn 还没有索引，所以必须把所有活跃 `TurnCapture`
    已写出的 digest（`capturedDigests()`，先 `settled()`）当保护集传进 `sweepRetention` 的第 4 个参数；
    否则会话 A 收尾时会把会话 B 正在写的副本删掉。会话目录按**该会话自己的幸存数**判断删除。
  - 配置用**手写 standard-schema**（`Config = {'~standard': {validate}}`），不引 schemastery：
    cordis 的 `resolveConfig` 只读 `Config['~standard'].validate`，手写就能维持零运行时依赖。
    越界、非整数、非数字一律**抛错**而不是静默取默认值（`keepTurns` 1..10000、`keepDays` 1..3650、
    `maxFileBytes` 1..64MiB）。
  - `fs` 是**必需** inject（`['agents', 'commands', 'fs']`）：cordis 的 inject 只接受服务名，
    **没有可选依赖语法**。写成 `['fs', { required: false }]` 会被当成两个依赖（`'fs'` + 一个垃圾对象键），
    fiber 永远停在 `pending (waiting for service: fs,[object Object])`——所有单测绿、宿主里插件根本没加载，
    就是这么来的（实测踩过）。`fs` 基础/Web 组合都带，要求它没有额外代价。
- **不给用户加命令**：命令没有隐藏开关，`commands.list()` 会把每个注册项都送进斜杠菜单，也**每次调用都往时间线追加一条可见的 `command/run` 卡片**，所以：
  - 还原不能做成 `/redo-restore` 之类的独立命令；
  - 「这一轮改了文件吗」也不能靠探针命令去问，否则用户会在对话里看到一张自己没问过的卡片。
    改用**客户端从自己的事件窗口读**：官方 `workspace-changes` 每轮改动后追加一条 `workspace/changes`，
    没改动就不写（`turnChangedFiles`，`src/client/intervals.ts`）。
  - 事件窗口的 entry 是**传输信封** `{type:'event', event}`，不是事件本身；把信封当事件读会让所有判断
    恒为 false（实测踩过：`types` 全是 `'event'`）。必须 `if (entry.type === 'event') events.push(entry.event)`。
  - 用户只点按钮；`/redo` 是客户端在背后调的传输细节（其 `files` / `restore` 后缀也属于同一个调用）。
- 替换节点是**空 content 的 `system/message`**，节点 0 之外都能改；不要换成空 `user/message`（`deriveEventMessage`
  对 user 直接返回 `event.data`，空内容照样发给 provider）或空 `developer/message`（时间线多一行空上下文）。
- requestId 里的目标必须按**纯数字**解析（`/^(\d+):/`）。用 `Number()` 会把 `redo::uuid` 读成目标 `0`、
  `0x10` 读成 `16`——畸形 id 于是去改写受保护的头节点，从"无操作"变成宿主抛错。`test/redo.test.ts` 锁着这一条。
- **为什么写入点必须是 `agent/request`**：它是 step 已打开、而这次发送的用户消息**尚未落盘**的唯一时刻——
  早了没有 step 坐标，晚了新的消息会被一起遮蔽。
- **失败怎么回话**：哨兵被同批的别的东西抢走、用户的消息挤进同一批、模型路由缺失、prompt 装配抛错、agent 被
  dispose——每一条都必须让 `/redo` 干净地拿到错误（`Promise.race([retraction.settled, whenIdle])`），
  不能挂住命令、也不能留下悬挂的 plan。


## 为什么走的是「消息上的按钮 + 宿主命令」

- composer 提交时的 requestId 由 `Session.beginSubmission` 内部铸（`randomUUID()`），`BeginSubmissionInput`
  **不接受**外部注入；prompt 复用的就是这个 id，所以提交那一刻没有钩子能把它换成 `redo:`。
- `inputActions.setDraft(text)` / `addAttachments(ids)` 公开；但 `ids` 只能由
  `ctx.conversation.createDrafts(sessionId, files, uploadImages)` 生成——该方法在导出的
  `ConversationController` 上，**不在** `IConversation` 里，所以客户端做了一次结构性窄转换
  （`ConversationDraftsFace`），失败即禁用按钮而不是静默丢图。
- 采用的通道：`ctx.commands`（宿主命令注册）——客户端点一下 = 调 `/redo <seq>`，命令当场完成撤回并把结果
  交回来；客户端读完这个结果才回填 composer。纯公开扩展点，不需要 RPC，也不需要改 composer。
- **排除** monkeypatch `beginSubmission`/`prompt`：提交回显 `pendingSubmissions` 是按 requestId 关联退休的，
  换掉 id 会留下永不退休的幽灵气泡。
- **排除** 草稿里埋零宽标记：插件在 composer 序列化路径上没有挂点，标记会原样进 provider。
- 代价（已知、可接受）：撤回时时间线会多一条 `/redo <seq>` 命令记录，替换落盘后它跟着被撤回的那段一起隐藏。

## 交互

- 气泡下的操作行：`时间`、`复制`、`重新生成`、`撤回`（三个动作按钮）。**撤回是回退箭头 ↶，不是垃圾桶**：
  它删的是"这条消息及其之后"，语义是「回到这条消息之前」；垃圾桶会被读成"只删这一条"（用户看到过就提过）。
- **撤回**＝立即、永久：点一下先展开行内确认（无文件改动 `取消 / 仅撤回对话`；有文件改动
  `取消 / 仅撤回对话 / 仅恢复文件 / 撤回并恢复文件`，并注明「仅还原文件工具改动，终端命令改动无法自动还原」）。
  成功后**先**把焦点交回 composer（`focusComposer`：`ctx.sessions.scope(sessionId)` →
  `actx.get('conversation').input.for(actx).focus()`，与上游 `QueueDock.tsx` 拿 `SessionInput` 的路子一致；
  `scope`/`input` 不可用时静默跳过，不抛错），**再**经 `inputActions.setDraft` 回填原文、图片经
  `readAttachment` → `File` → `createDrafts` → `addAttachments` 挂成草稿。
  **顺序不能反**：`focus()` 是 Lexical 的 focus，会恢复 composer「上一次的光标」——刚提交完是 0，所以放到
  `setDraft` 之后会把光标拽回开头；放前面则 `setDraft` 内部的 `root.selectEnd()` 把光标落到末尾（真机实测）。
  **图片字节在读命令之前校验**（读不出来就什么都不做），`createDrafts` 在命令成功之后才建——撤回被拒时不能
  在草稿区留一张没主人的图。
- **重新生成**：无后续轮次且无文件改动时一键直发（原样重发，不经过输入框，走 `redo:<seq>:<uuid>` 单轮快速通道）；
  否则同样的确认框，主按钮是「重新生成」。
  - **「重新生成并恢复文件」不再是 prompt 里的 `files:` 标志**：客户端先把图片字节读到手里，再调
    `/redo <seq> files`（预检 + 严格恢复 + 永久撤回），成功后才用**普通 prompt**发原内容。恢复失败时行内报错、
    对话与文件都不动、不发新请求；`prompt` 在撤回之后才失败时，`resend` 把已读到的字节重新挂成草稿返回，
    行内回填原文——否则这条消息已经被撤掉，文字就真的丢了。
- **仅恢复文件**成功后短暂显示「已恢复 N 个文件，删除 N 个，跳过 N 个」。
- 「之后还有几轮」按**轮**数（`countLaterTurns`），不是数本插件的气泡：goal 轮、通知唤醒的轮没有 `user` 气泡，
  只数气泡会在后接 9 轮 goal 时显示成 0，于是不弹确认直接撤回。
- **被撤回的那一轮整轮从时间线撤掉**，不是变暗：消息、回答、工具卡、过程行、用量行一起消失。只变暗会让它
  读起来像「又发了一遍」，正是插件要避免的效果。
- 撤掉靠两层：插件自己的 `user` cell（被遮蔽就渲染空 div），加上挂载后按 `data-chat-turn` 隐藏**整个 Turn**
  ——回答/工具卡/用量行是官方 cell 渲染的，插件碰不到它们的组件。`MutationObserver` 负责补上晚到的行。
- **只有一个隐藏 effect**（`hiddenTurns()` + 引用计数 `TURN_MARKS`）。`deriveHiddenTurns` 同时覆盖三类轮次：
  被区间覆盖的轮、只装替换的撤回轮（`deriveRetractionTurns`）、以及被 `RETRACT_HOOK` 中止的失败撤回轮
  （它没写替换，只剩一条过程行）。用户自己按停止的轮次**不许**被藏。
- 区间和隐藏轮次 **都不靠客户端记账**：都用会话自己的事件窗口（`binding.eventSource`）里的
  `surfaceOp: replace`、turn 边界和 `turn/end` 的取消原因反推（`src/client/intervals.ts`）。刷新后依然撤掉，
  没有 localStorage、没有 TTL。
- 命令卡是 log-only 事件，seq 落在 replace 区间的**外面**，所以不能用 seq 判断，只能看它撤回的目标。
- 生成期间按钮置灰：重发不走 queue，避免出现在输入框上方的「排队消息」里。
- 图片：存的图走 `session.readAttachment` 重新挂成草稿，不再由插件前端弹窗自己编码；文件块仍不可重发。

## 命令

```sh
npm install
npm test            # node --test "test/*.test.ts" "test/*.test.mjs"：直接跑 TS/JS 源码，不需要构建
npm run build       # lib/index.js + lib/client.js
npm run typecheck
node scripts/dump-session.mjs <session.v4.jsonl.zstd>            # 解码会话日志
node scripts/check-sessions.mjs <会话目录或文件>                  # 用上游 V4 校验器逐份冷读，报第一处坏事件
node scripts/repair-session.mjs <session.v4.jsonl.zstd>           # 修 turn 号撞车：从第一处错位起整体后移，备份+校验后才写盘
node scripts/pin-dsh-deps.mjs <dsh> <cordis>                      # 把 devDeps 钉到某个 DSH 版本（复验 engines.dsh 范围用，用完还原 package.json/package-lock.json）
node scripts/hidden-turns.mjs <session.v4.jsonl.zstd>             # 用真实日志回放「哪些轮会离开屏幕」
node scripts/trim-fixture.mjs <session|fixture.json> <fromSeq> <toSeq> <out>  # 裁成 fixture，只保留事件结构字段（27 KB / 256 事件）
```

上游源码仍**未安装依赖**；需要跑上游测试时才 `pnpm install`。

## 发版（规范化流程，别再用临时 token）

1. 改 `CHANGELOG.md`：把 `## [Unreleased]` 里的内容整理好（Keep a Changelog 格式，**每个版本标注对应的
   DSH 版本**，因为本插件没有兼容垫片）。
2. `npm version patch|minor|major` —— `preversion` 会先跑 `typecheck + test`，然后改版本号并打 `vX.Y.Z` tag。
3. 把 CHANGELOG 的 `Unreleased` 段落改成刚发布的版本号（连同底部的 compare 链接），提交。
4. `git push --follow-tags`。
5. `.github/workflows/release.yml` 用 **npm trusted publishing（OIDC）** 发布并附 provenance：
   它先核对 tag 与 `package.json` 一致、`npm pack --dry-run` 看产物，再 `npm publish --provenance`。
   仓库里**不存任何 token**。

**发布成功 ≠ registry 立即可见**：带 provenance 的发布会停在 npm 的 `Your package is being processed`
队列里（0.6.0 实测约 4 分钟），这期间 `npm view` / `registry.npmjs.org/<pkg>/<version>` 仍然是 404，
`dist-tags.latest` 也还是旧版本。别把它当失败去重发；按 registry 的 `/dsh-redo/<version>` 直接轮询即可。

**这个工作流文件被 npm 侧的 trusted publisher 按路径绑定**（org `Imzl-zl`、repo `dsh-redo`、
workflow `release.yml`）。重命名/移动它必须在 npmjs.com 的包设置里同步改，否则发布 403。
首次配置那一次需要网页端 2FA，属于一次性的。

## 配置（profile 里的 `redo` 条目）

```yaml
- id: redo
  name: dsh-redo
  config:
    keepTurns: 100      # 每个 Session 保留多少轮快照（默认 100）
    keepDays: 30        # 一个 Session 多久没写就整体回收（默认 30 天）
    maxFileBytes: 2097152  # 单个文件副本的字节上限（默认 2 MiB，上限 64 MiB）
```

## 已验证

**2026-12-10 性能优化后**：自动化 `npm test` 173 项（即时撤回与宿主不变式 14 / 区间推导与后续轮数 25 /
隐藏轮次规则 16 / 撤回+恢复路径 9 / 快照与还原 15 / 捕获分配与并发变化 13 / 保留策略 12 / 钩子接线 2 /
命令卡片 8 / 命令结果映射 9 / 行组件 DOM 21 / 客户端窗口与订阅 10 / 客户端附件与焦点 15 / 会话日志解码 4）；
本机 172 通过、0 失败、1 项原有 Windows 符号链接用例跳过，类型检查与构建通过，测试直接跑 TS 源码。
CI 的 `build` 跑 `typecheck` → `test` → `build`，`compatibility` 矩阵对 `engines.dsh` 下界（`0.2.2-rc.1` +
cordis `4.1.0`）跑 `typecheck` → `test`。2026-12-09 已在本机用 `pin-dsh-deps.mjs` 按该下界实跑全绿；
本次新增使用的事件窗口/Chat 快照契约源码已核对与下界一致，下界完整复验交给本次 CI 矩阵。
出现新的 DSH 上界时再加一行。变异检验记录见 [docs/design.md](docs/design.md#验证)，
本次测量口径与限制见 [docs/performance-2026-12-10.md](docs/performance-2026-12-10.md)。

**真机验证（2026-12-09 收口轮，`redo-test` profile + 本地 magpie 免费路由 `workbuddy-2/hy4flash-free`，
端口 3471，Chrome DevTools 驱动；6 份测试会话跑 `check-sessions.mjs` → **0 refused**）**：

- **shell-only 的撤回被拒 = 零 turn**：发「只使用 pwsh…创建 `.verify/shell-only.txt` = `CHANGED-BY-SHELL`」→
  点「撤回」→ 确认框四键齐全 → 点「撤回并恢复文件」：行内报错
  `redo: turn 1 has no file snapshots; files changed by terminal commands cannot be restored`，文件仍是
  `CHANGED-BY-SHELL`，对话原样；日志只多 `command/run` + `command/done`，**没有 `turn/start`、没有 `turn/end`、
  没有 `system/message`**。再点「仅恢复文件」：同样原文报错、同样零 turn。
- **撤回 + 自动聚焦**：撤回一条普通消息后不点输入框，`document.activeElement` 就是 composer 的 contenteditable，
  且选区在**文本末尾**（`anchorOffset` = 末节点长度）；不点输入框直接键入的字符追加在末尾。刷新后该轮仍隐藏。
- **带图片消息撤回**：上传 8×8 PNG + 文字发送 → 撤回 → 文字回填、图片以 blob 预览挂回草稿区
  （`yTDIAG_thumbnail`），焦点与光标同前；对话里 0 张图。
- **重新生成**：无后续轮次且无文件改动时一键直发（**没有确认框**），新回答落地、旧轮隐藏、仍只有 1 个用户气泡。
  有文件改动（write 工具把 `.verify/regen3.txt` 从 A1 改成 A2）时确认框给四键；点「重新生成并恢复文件」后
  40 ms 采样到 `A2 13:09:46.787 → A1 13:09:49.920 → A2 13:10:00.820`：**先还原、再发新请求**，新一轮按同一指令
  又写了一次；全程无行内报错。
- **挂着 goal 的会话撤回**：普通一轮 + `/goal …goal_complete`（goal 轮没有用户气泡）→ 确认框说
  「这条消息和它之后的 **1 轮**会一起被撤掉」（goal 轮被计入）→ 撤回后普通轮与 goal 轮一起隐藏（0 个可见用户
  气泡），等 6 s 无新轮、刷新后仍隐藏、再等 6 s 仍无新轮（goal 未被自动续跑）。日志尾：`command/run` → spliced →
  `turn/start` → spliced → `step/start` → `system/message replace 8..44` → `step/end` →
  `turn/end{aborted, reason:{hook,"dsh-redo/retract"}}` → `command/done`，**零 `request/header`**。
- **这一轮真机反馈直接改了两处**：撤回图标从垃圾桶换成回退箭头 ↶（垃圾桶读起来像"删掉这一条"）；
  `focusComposer()` 从「回填之后」挪到「回填之前」（Lexical 的 focus 会恢复上一次的光标 = 0，放后面会把光标拽回开头）。

**前一轮真机验证（2026-12-09，端口 3467，同一 profile/网关）**：

- **即时撤回（不发新消息）**：新建会话发「用 write 创建 .verify/demo.txt = ORIGINAL CONTENT」→ 回答完成后
  点「撤回」→ 确认区出现「这条消息和它的回答会从时间线撤掉」+「这条消息或之后的轮次改动了文件」+
  「仅还原文件工具改动，终端命令改动无法自动还原」+ `取消/仅撤回对话/仅恢复文件/撤回并恢复文件` 四键 →
  点「仅撤回对话」：消息与回答立刻消失，原文已回填输入框；**刷新页面后仍然消失**。
  该会话日志：`command/run` → `agent/inbox/spliced`(插入哨兵) → `turn/start{turn:2}` → `agent/inbox/spliced`(claim)
  → `step/start` → `system/message replace 8..23 src=[8,9,10,11,12,18,20,23] content=0` → `step/end` →
  `turn/end{aborted, reason:{hook, "dsh-redo/retract"}}` → `command/done`，**没有 `request/header`、没有
  user/message、没有 assistant/message**。
- **哨兵不闪排队条**：撤回后以 10 ms 间隔轮询 2 秒，`[data-queue-dock]` 一次都没出现；哨兵从插入到被 claim
  之间没有任何一帧被渲染。
- **多轮合并恢复**：三轮分别 edit demo.txt→MODIFIED-A、write b.txt→BEE、edit b.txt→BEE2；从第一轮点
  「撤回并恢复文件」→ `demo.txt` 回到 `ORIGINAL CONTENT`（16 字节，取自早轮前态），`b.txt` 被删除
  （后轮新建 → 前态 absent）；三条消息全部离开时间线，原文回填。
- **仅恢复文件**：再发一轮把 demo.txt 改成 MODIFIED-B，点「撤回」→「仅恢复文件」→ 文件回到
  `ORIGINAL CONTENT`，对话**一个事件都没有新增**，那张 `redo: restored 1, removed 0, skipped 0` 命令卡片
  `display: none`，行内短暂显示「已恢复 1 个文件，删除 0 个，跳过 0 个」，4 秒后自己消失。
- 上述会话（`session-af0188fd-c5b6-4ffc-96f7-7b27c080b916`，144 事件）
  跑 `node scripts/check-sessions.mjs` → **OK，0 refused**；`test/redo.test.ts` 也在同一形状上跑
  `assertReleasedV4Relationships`。
- **goal-round-driver 交互（当时只读源码确认；本轮收口已在真机上挂 goal 验过，见上）**：它只在 claim 到
  goal 轮消息时介入（`submitted === undefined` 时直接 `next()`），而 claim 一次只取一条 `next-turn`，
  所以我们这一批要么是哨兵、要么是 goal 轮，不会是两者；收到非 `disposed` 的 `turn/end(aborted)` 时若没有
  claimed/admitted 的 goal attempt，它会调用 `disarm(state)`（`ctx.goals.disarm`，解除自动续跑权限、durable
  goal 仍保留为 active），`drivable(goal)` 随后返回 false，不会在撤回后立刻自动再跑一轮。撤回本身也会在
  `inbox.nextTurn` 非空时直接拒绝，避免和已排队的 goal 轮抢同一轮。
- 这一轮验证中确认/修掉的宿主侧要点：
  1. `prepareRequest` 在 `agent/request` 之后紧接 `signal.throwIfAborted()`——撤回正是靠这一点"写了替换又不多发一次请求"；
  2. 命令必须在 `whenIdle()` 之后再返回一次，保证返回时那一轮已经闭合；
  3. `planRestore` 先不写盘分类，让"恢复不了"在动盘之前就能拒绝撤回；
  4. 保留策略把活跃捕获的 digest 也当作保护集，跨会话并发不再误删。


