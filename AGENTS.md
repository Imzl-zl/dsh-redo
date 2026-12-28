# dsh-redo

DSH 插件：编辑/重试已发送的用户消息并重新生成。

当前交接基线见 [memory.md](memory.md)，稳定命令见 [tools.md](tools.md)。

## 当前收口任务

**2026-12-28 撤回安全 P0–P3、P5–P7（当前，已发布 `0.11.0`）**：见[撤回安全计划](<docs/plans/2026-12-28-rewind-safety.md>)、[P6 验证记录](<docs/plans/verify-2026-12-28-p6.md>)、[ADR 0007](docs/adr/0007-trusted-after-state-and-conflict-restore.md)。`SnapshotEntry.after` 记录可信修改后状态（`absent` / `file(digest,size,binary)` / `unknown(reason)`）：只在执行对象身份匹配、该执行解析过 mutation intent、工具成功、`fs/observed` 的 version 与 `ctx.fs.stat(target).version` 相等、单句柄稳定读回后再次确认 version 时成立；`FsVersion` 只做相等比较不解析。`src/restore.ts` 的唯一 `decideRestore` 规则：current == 可信 after → 还原 before；current == before → `already`（不写盘）；其余 `conflict`；无可信 after → `unverified`。`RestoreOptions.overwrite` 已删除；多轮合并保留最早 before + 最后可信 after，断链 `chain-broken`；旧索引可读/可预览/可提取副本但不可自动覆盖；C2 只把有可信 after 的路径计为可还原候选。严格恢复在命令预检与 `agent/request` 写入前各分类一次：任何 skip 零文件写入、拒绝且不写 replacement（预检到写入前的磁盘变化因此不会产生部分还原）；恢复轮自身的写入按单路径写前捕获 `side`、写后记录 `after`，该轮索引是完整可合并链节，之后撤回更早消息可穿过它；旧索引的 `selfRestored: true` 继续拒绝。`chain-broken` / `conflict` 文案说明"在捕获轮次之外被修改"（不声称能区分修改者）。测试含上游真实 `@deepseek-ai/dsh-tool-fs@0.4.0-rc.1`（devDependency，仅测试）的 `edit` / `write` / `apply_patch` 端到端冲突用例，以及恢复轮后再撤回、应用前冲突零写入回归；根图与七个隔离目标图均通过 typecheck、395 项测试（394 通过 / 1 Windows symlink 跳过）、build、check-build；根图另通过 check-contract。P4 已核对宿主无公开文件影响接口并关闭（不实施、不发明协议）；P5 索引级路径预览已实施（面板按共享索引列出还原/删除/无法确认/无法还原路径，提交时仍由 Host 按当前磁盘复核 already/conflict，浏览器不读工作区文件）；P6 七目标全新隔离依赖图与 npx Web 启动冒烟已通过，`0.4.0-rc.1` 另在隔离 npx Web + 本地 magpie 网关（商汤 `token-sensenova/deepseek-flash`）用真实 Chrome 完成发送/撤回/刷新/重新生成、新建/编辑文件恢复与 P5 路径预览、手工冲突零写入拒绝、Shell-only 风险提示、只读轮和冷读 135 事件 0 refused，控制台无 error/warn；其余六版本 GUI、混合工具、`retry-files` 等组合未跑。复用强停过的隔离 `DSH_HOME` 前必须清理死 pid 的 `writer.lock`（`scripts/store-writer.mjs status/unlock`），否则按设计降级 reader 且无快照/恢复入口。P7 发布收口已完成：`0.11.0` 已发布（tag `v0.11.0` → `b79ed5d`；npm `latest = 0.11.0`；main CI run `52253596218`、Release run `52253596397` 成功；shasum `abb0ea887a393ffff50d3914fe919850b4267bb0`）；临时验证目录与脚本已清理。

**2026-12-27 宿主兼容收口**：`engines.dsh` 保持范围下界 `>=0.3.0-rc.3`；根开发图升到 `0.4.0-rc.1`（Cordis `4.3.0` + companion `1.3.0` + React `19.3.1`），目标表加入 `0.4.0-alpha.2` / `alpha.3` / `rc.1`。上游 tag 核实后未发现需要新增运行时分支的宿主 API 变化。`ToolExecution.host` 在兼容下界 rc3 已存在，删除了针对已不支持 0.2.2 的类型强转；`remote.<ns>` 回退继续保留，因为 rc4/rc5 仍使用 Cordis `4.2.1`。

- **2026-12-27 验证证据**：根 `0.4.0-rc.1` 与隔离 `0.3.0-rc.3` / `rc.4` / `rc.5`、`0.4.0-alpha.1` / `alpha.2` / `alpha.3` / `rc.1` 七个依赖图均通过 typecheck、361 项测试（360 通过 / 1 Windows symlink 跳过）、build、contract、build artifact check。五个新增宿主版本分别用独立 `npx` 进程与 `DSH_HOME` 安装同一个 tarball（SHA-256 `e4ec3e8dbb3e09ce3b1412a60f33aa34ed7d16976e0ad2aafc2bb43a29926476`），`verify-tarball` 均通过，各自 `--dump-config` 都包含插件 bundle，未使用 `allow-version`。这轮没有在五个新目标上执行 Web GUI 对话交互；细节见[验证记录](<docs/plans/verify-2026-12-27-dsh-targets.md>)。未 commit/tag/push/发布。

**2026-12-15 交互位置、文件快照状态闭环、模块化架构优化（[优化方案](<docs/plans/2026-12-14-ux-and-architecture-optimization.md>) U0–U6）与 `0.3.0-rc.2` 支持已落地并通过全量与隔离真机验证**：

- **U1 Host 配置与执行阶段追踪（`src/config.ts`、`src/tool-tracker.ts`）**：工具观测从 `tools/pre-execute` 迁至两版共有的 `tools/execute`（`{ prepend: true }`），被审批/guard 拒绝或取消的调用不再进入 `opaqueTools`，前置 `tools/pre-execute` 短路 `{ kind: 'allow' }` 也不再漏绑 `owners` 漏捕获写入；新增显式可配置的 `config.readOnlyTools`（当前默认 `['read', 'read_image', 'glob', 'grep']`，设 `[]` 可完全关闭按名豁免，`resolveConfig` 严格校验非空字符串、去重、上限 128），`bash`/`pwsh`/`run_code`/`str_replace_editor`/MCP/未知工具继续 fail-closed。宿主没有原生文件影响字段（MCP 注解也未进入 `ToolDefinition`，`workspaceChanges` 只是工作区级摘要），插件不自造生态级声明契约；[0004](docs/adr/0004-declarative-tool-file-effects.md) 已核对并关闭（不实施），最终生效策略见 [0003](docs/adr/0003-tool-observation-and-read-only-policy.md)。
- **U2 客户端唯一确认决策表与错误本地化（`src/client/confirm-policy.ts`、`src/protocol.ts`、`src/client/locales.ts`、`src/client/index-evidence.ts`）**：纯函数 `resolveConfirmPolicy(pending, evidence)` 统一驱动 7 态确认面板（`none` / `checking` / `available` / `clean` / `partial` / `unrestorable` / `unknown`）；`fileChanges === 'none'` 跳过 C2 查询（0 次 `readBytes`）；`checking` 不闪现红色文件按钮；`no-snapshot (plain / tools-without-capture)` 与 0 候选的 `swept`/`corrupt`（已修复 0 候选损坏索引保留 `integrity.kind === 'corrupt'`）隐藏必然失败的文件按钮；`partial` 仅提供「仅撤回对话」+ 宽松「仅还原已捕获文件」。`parseHostRefusal` 保留 Host 英文日志并由客户端 `localizeFailure` 按 `zh`/`en` 渲染简洁提示，未知文本原样透传。
- **U3 能力驱动双槽位选位与确认面（`src/client/seat-arbitration.ts`、`src/client/chat-targets.ts`、`src/client/components.tsx`、`src/client/styles.ts`）**：通过宿主官方 `ctx.slots.inject('conversation.chat.user-actions', ...)` 的声明生命周期驱动 `SeatPresence`——宿主声明该槽（`0.3.0-rc.1`）时 `RedoUserActions` 在用户气泡下方 `时间 [复制]` 紧右侧渲染原生 28×28 图标按钮 `↻ 重新生成` / `↶ 撤回`（含失败/无回复轮、`aria-disabled` + `data-unavailable` + `data-action-ongoing` 悬停保持），同时 `RedoTurnTail` 返回 `null` 保证零重复；未声明该槽（`0.2.2-rc.5` 或自定义 `user` 渲染器）时 `RedoTurnTail` 自动兜底。零版本探测、零 `try/catch` 试探、零新增 `any`/双重 `unknown`。`WeakMap<ChatSnapshot, ReadonlyMap<string, RedoTarget>>` 实现 O(1) 查找与流式期 0 次重渲染。确认面板在触发按钮旁打开，无法保持锚点时回退 `conversation.input.dock`；运行中占位、原文恢复及全部反馈由 `input.dock` 的 `RedoOperationPanel` 承接。决策见 [0002](docs/adr/0002-capability-seat-and-confirm-policy.md) 和 [0006](docs/adr/0006-anchored-confirmation-popover.md)。
- **U4 职责拆清（S15）**：Host 拆出 `src/config.ts`、`src/tool-tracker.ts`、`src/rewind.ts`（`src/index.ts` 1836 → 612 行，删除死状态 `agentsOf`）；Client 拆出 `src/client/confirm-policy.ts`、`src/client/chat-targets.ts`、`src/client/seat-arbitration.ts`、`src/client/visibility.ts`、`src/client/feeds.ts`、`src/client/components.tsx`、`src/client/styles.ts`（`src/client/index.tsx` 2494 → 528 行）。
- **当时验证证据（2026-12-15）**：`0.3.0-rc.2` 根目标与隔离 `%TEMP%\dsh-redo-verify-rc5`（`0.2.2-rc.5` + Cordis `4.1.0` + React `18.3.1`）均通过全套命令（`typecheck`、`npm test` 345 项 / 344 通过 / 1 Windows symlink 跳过、`build`、`check-contract`、`check-build`）及 3 组关键变异核验；隔离 `0.3.0-rc.2` Web GUI（独立 `DSH_HOME`、随机端口、本地网关 `apifuli/gpt-6.1-sol`）实测通过加载、`user-actions` 原生图标行零重复、`read` 失败只读轮显示 `未改动文件` 且隐藏文件按钮、编辑轮 C2 显示 `可还原 1 个文件` + 严格「撤回并还原文件」删除新建文件 + 原文回填 + 刷新后保持隐藏 + `check-sessions` 53 事件 / 0 refused；性能基准 `bench-performance.mjs` 10,000 区间查询中位数 0.54 ms。这里的旧宿主集合已被当前 `engines.dsh` 下界替代。

前序基础实施入口为[单一插件双宿主计划](<docs/plans/2026-12-13-single-plugin-dual-host.md>)的 **S01–S16 / N0–N7**（目标：**一个插件版本、同一个安装包兼容 DSH `0.3.0-rc.1` 与 `0.2.2-rc.5`**，不拆仓库、不设 legacy 包/发行线/标签，不按宿主版本探测分支；官方气泡/时间/复制/user.before/第三方按钮全部保留）。当前 UI 与工具观测取舍见 [0002](docs/adr/0002-capability-seat-and-confirm-policy.md)、[0003](docs/adr/0003-tool-observation-and-read-only-policy.md) 和 [0006](docs/adr/0006-anchored-confirmation-popover.md)。

**2026-12-14 双宿主收口轮已完成**：客户端从 `conversation.chat.user-actions` / `conversation.composer.dock` 迁到两版共有的 `conversation.chat.turnTail` / `conversation.input.dock`。Step 2 的同一 tarball（`sha256 b0956b37…f055b5a`）在 `0.2.2-rc.5`（当时需 `allow-version`）与 `0.3.0-rc.1` 的隔离 profile 中完成了加载、turnTail 渲染、input.dock 确认 + C2 证据、撤回+恢复（原文回填、末尾光标、刷新后仍隐藏）与重新生成（Host 单命令、新轮一次模型请求并 completed）。随后补上“`readAttachment` 字节显式复制到自有 ArrayBuffer”并收口契约；**最终 tarball `sha256 3752a965080bc2620e2d70e37976e92b93ee5e79c226e428ea418b7409bbc8fe`** 在全新 rc.5 profile **不加 `allow-version` 豁免**直接安装成功，rc.1 装同一文件，两边 `verify-tarball check` 同 SHA、页面加载与 C2 启动行正常。最终产物与完整交互产物**不是同一份 `lib/client.js`**：只差 `draftFile` 的显式字节复制（两版同一边界，不是版本分支）；最终产物只做了安装/加载检查，未重复跑完整交互。详细证据见[验证记录](<docs/plans/verify-2026-12-14-dual-host.md>)。

**本轮（2026-12-13 实施轮）已落地 N1 的 S08–S10 与 N2 的客户端一半（S03–S05）**，全部先红后绿并做过变异检验：

- **S08**：新增纯模块 `src/index-format.ts`（唯一 index/boundary 解析与范围完整性 reducer，Host 与 Client 共用）；digest 必须是 64 位小写 SHA-256、size 有界整数、path 必须绝对、重复路径/半截 coverage 一律 corrupt；`readCopy` 打开对象后核对常规文件/size/重算 hash，不符报 `bad-copy` 且不写盘；未读出的幸存索引让 sweep 放弃对象回收并上报 `unreadableIndexes`；失败写清理自己的临时文件。
- **S09**：每轮 index 写 `coverage`（`observedFromStart`/`opaqueTools`/`selfRestored`/`lateWrites`），完整性只按它判定（有/无 entries 都参与）；同一轮里有文件工具写入 + 一个**没有任何 `fs` 活动**的执行（shell/spawn 搜索）⇒ 明确 unknown 并点名工具，不再假 complete；执行绑定在 `tools/pre-execute` 的那一轮，迟到工具不会记到下一轮。
- **S10**：`close()` 在 `turn/end` 同步登记进 Session 写队列（`whenRecorded` 也覆盖等待 capture 的 closing）；`markTurnUnobserved` 在队列**内部**重读再改写，因此不会被排队中的 publish 覆盖；sealing 之后到达的 capture 计入 `lateWrites` 而非静默丢弃。
- **S03/S04/S05**：恢复 payload 由显式 `committed` 阶段决定（不再用“有没有图片/有没有 files”推断）；prompt 抛错等同拒绝；自动采用核对 `generation + phase==='plain' + draftRev + attachmentIds`，期间编辑后清空也不再获得自动覆盖资格；`setDraft` 后回读核对，草稿只建一次可复用；未处理恢复内容禁止开新动作，面板在运行中有块级占位，反馈有显式关闭、无 TTL。
- **S07**：`TargetIdentity` 现在带末级 `dev+ino`。计划里存在的文件走“先不截断打开 → 同一句柄 fstat 复核身份 → 同一句柄读现内容判冲突 → truncate+写”；计划里 `absent` 的路径用**独占创建**（`wx`），被人抢先建就报 conflict 而不是覆盖；删除仍复核父链与末级身份。同名同内容的新文件也会被拒（按身份，不按字节）。
- **S11**：命令不再与全局 `whenIdle()` 赛跑——收口点是**本次** turn 的 `turn/end` 或 dispose（`turn/end` 时按 operation 绑定的 turn 结算，step 前失败则按“queued 且未绑 turn 的下一个 turn/end”兜底），之后只留一个**有界**的 macrotask 让驱动退休，用户/goal 的下一轮再也不会拖住命令。`applyRestorePlan` 遇到取消不再抛错，而是停下并返回已完成的计数（`stopped:'cancelled'`）；request 钩子对 partial/cancelled 一律不写替换。
- **S06**：重生成移进 Host 的 `/redo <seq> retry|retry-files`——Host 用 `session.eventAt(target)` 读回原消息、铸新 id、`followup` 这条**真实内容**；`agent/pre-step` 只登记（`return next()`，不覆盖 user 批次的 decision），`agent/request` 先应用严格恢复、再写替换、**不 cancel**，让 loop 正常接纳并发出**一次**模型请求。Client 删掉了 `prompt(...,'queue')`、base64/wire、`redo:` 请求 id、`partsFor/toBase64/uuid` 与本地 running 档位判断；`retryAction` 只调命令，并且区分“未改动即拒绝”与“已撤回但新消息未接纳”（后者用 `RETRY_NOT_ADMITTED` 这一整行常量把原文回填给面板，payload 只有文字并如实说明）。
- **S12**：新增 `src/writer-lock.ts`——store 根的 `writer.lock` 用**独占创建**决定唯一写者；锁被占用、或**任何**无法证明独占的原因（权限/不支持的文件系统）一律按 reader 处理：不 capture、不发布 index、不 sweep、所有文件恢复明确拒绝并点名持有者。释放比较自己的 token、绝不删别人的锁，且先等 `whenAllRecorded()` 收敛。崩溃残留锁只能由 `scripts/store-writer.mjs status|unlock --token` 人工确认后移除（活 pid / 别的 host / 不可读记录都拒绝）；无 TTL、无 heartbeat、不支持多写者。
- **S13**：`MARKED_FLOWS` 改为 `claims` + **每 flow 的 `registered` token 集合**：每个 claim 把自己这一对 reader 注册到 flow，释放只摘自己那份（第二个 mount 或 reader 身份变化都真正被观测，不再只 refresh 旧 reader）；发现 observer 改为**每个 conversation wrapper 一只**、与 revision 无关（原来每个协调器一只且随 revision 重建），flow 搜索从 wrapper 开始、不扫 `document`；不在 conversation wrapper 内的 dock 不再标记任何 flow（它无法拥有那棵树的 flow）。`test/client-hidden-rows.test.mjs` 新增两条（不同 reader 的两个 claim、单发现 observer + 迟到 flow + 零 document 扫描），并用 MutationObserver 构造计数；变异（任意已注册即当作自己 / 每 claim 一只 observer）分别转红。


**已完成与仍未覆盖的边界（2026-12-14 复核）**：**S02 C2 已接线并在两版真机激活**（Host 推 `__DSH_REDO_BOOT__` → 客户端 `index-source.ts` 读 boot/拼地址/`readBytes` 取页 → `index-evidence.ts` 四态 → 面板一行；确认时**一次** query，重开/取消/执行即 abort，迟到答案丢弃；`remote.workspaceFiles` 走**嵌套可选 fiber 注入**），`test/index-c2.test.ts` 用 Host 的真实写入验证两半相接；两版面板都实测显示「1 个路径有前态」。**S01 已完成**：唯一目标表 `scripts/dsh-targets.mjs`（契约/pin/CI 同源）、`scripts/verify-tarball.mjs`（同一 tarball 的 SHA 校验器）与双环境真实安装都已落地；`0.2.2-rc.5` 已是 `verified`，该系列从未发布 `@deepseek-ai/dsh-session-store`（表里 `omit` 记了原因）。**S14 的 Host 一半**由 `test/activation.test.ts` 用真实 `@deepseek-ai/cordis`（`reflect.provide` + `ctx.plugin` + 真实 `ctx.emit`）证明 fiber 到 ACTIVE、启动行按 owner 分发、writer 锁按 pid 写入并在 dispose 后释放、第二实例降级 reader；**客户端真实 GUI 激活已在两版隔离宿主完成**，但像素/Lexical/输入法、Node 24、POSIX 与性能计数仍无证据。未 commit/tag/push/发布。

> 空会话元数据误告警已修：`warnUnassembled` 只在窗口包含真正对话事件（`user/message` / `assistant/message` / `command/run` / `turn/start`）而 Chat 节点仍为空时才告警，新建会话实测 0 error / 0 warn。

> UI 选位与确认面已按 U1–U3 及 0.8.1 的锚点修订收口：`0.3.0-rc.1`（声明了 `conversation.chat.user-actions`）在用户气泡下方图标行紧贴时间与复制按钮渲染原生 28×28 图标按钮 `↻ 重新生成` / `↶ 撤回`，`RedoTurnTail` 订阅 `SeatPresence` 返回 `null` 保证零重复；`0.2.2-rc.5`（未声明该槽）由 `RedoTurnTail` 自动兜底。已删除重复的 `RedoInlinePanel`；确认由 7 态决策表驱动并在触发按钮旁打开，锚点不存在或卸载时回退 `conversation.input.dock`，运行中占位、原文恢复与全部错误/还原反馈继续由 `RedoOperationPanel` 承接。

> 交付口径补充：S11 的“按本次 turn 收口”落实为 `turn/end` 或 dispose（`agent/request` 钩子本身没有 signal 通道，所以那里只能靠 token/target/身份复核，已如实披露，不宣称取消可穿透到 apply）。

> 语义安全口径（U1 更新）：`coverage` 出现之前写下的旧 index 仍只有 `tools:false` + 空 entries 才算可证明，其余旧索引按 unknown 读；工具观测改挂两版共有的 `tools/execute`（`{ prepend: true }`），并用显式可配置的 `config.readOnlyTools` 放行已知只读工具（当前默认豁免 `read` / `read_image` / `glob` / `grep`；ToolSearch 三个临时入口名已移除；用户可设 `[]` 完全关闭按名豁免，默认前提是 profile 未用会写盘的自定义工具覆盖这些名称）。其余工具按无 `fs` 活动即 fail-closed 处理；真正经过 DSH 文件接口的写入仍由运行期 `fs/*-intent` / `fs/observed` 捕获，MCP `readOnlyHint` 不参与判定；`bad-copy` 是独立 skip 原因；sweep 遇到不可读索引宁可跳过对象回收。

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
  只是**类型检查目标**。当前 manifest 声明 `>=0.3.0-rc.3`（DSH 以 `includePrerelease: true` 求值，后续 alpha / 正式版直接准入），
  根开发图是 `0.4.0-rc.1`。`scripts/dsh-targets.mjs` 的 `TARGETS` 钉住每个已验证版本的 DSH/Cordis/React 图
  （当前 `0.3.0-rc.3` / `rc.4` / `rc.5` 与 `0.4.0-alpha.1` / `alpha.2` / `alpha.3` / `rc.1`）；`contract` 门要求 `engines.dsh` 恰好等于 `ENGINES_DSH`、
  每行都在范围内、`FLOOR_TARGET` 与最新行都 `verified`、所有 `@deepseek-ai/dsh*` devDeps 在最新根图，
  CI 按表在隔离 checkout 跑每个目标。范围准入 ≠ 已验证：新版本靠范围直接安装，需要证据时再加目标行跑 CI。
  DSH ↔ vendored cordis ↔ client React 绑定：`0.3.0-rc.3`/`rc.4`/`rc.5`→cordis `4.2.1` + React `19.3.1`；
  `0.4.0-alpha.1`→Cordis `4.2.2-alpha.3` + companion `1.2.2-alpha.3`；`alpha.2`/`alpha.3`→`4.2.2-alpha.4` + `1.2.2-alpha.4`；
  `0.4.0-rc.1`→`4.3.0` + `1.3.0`；这些图的 React / React DOM 均为 `19.3.1`。
  `scripts/pin-dsh-deps.mjs --target <dsh>` 按目标表**同时钉 cordis、companion、React 与 @types**，只钉宿主类型会检查一个没人跑的混合图。
- **能力驱动选位，零版本探测**：同一产物按宿主声明能力选位，源码不加宿主版本判断或 `try/catch` 试探垫片。利用 `ctx.slots.inject` 声明生命周期，宿主声明 `conversation.chat.user-actions` 时由 `RedoUserActions` 落在用户气泡下方图标行且 `RedoTurnTail` 返回 `null`，未声明时（自定义渲染器或没有该槽的宿主）由 `RedoTurnTail` 自动兜底；确认面板跟随触发按钮，无锚点时回退 `conversation.input.dock`，运行状态、原文恢复和反馈继续由 `input.dock` 承接。客户端 Remote 关联服务键不写死在 `inject`：`src/client/remote-namespace.ts` 用 `ctx.get()` 先读 `remote:<ns>`（cordis `4.2.2+`），缺失时回退 `remote.<ns>`（cordis `4.2.1`）。历史范围变更见 [CHANGELOG](CHANGELOG.md)，当前设计取舍见 [0002](docs/adr/0002-capability-seat-and-confirm-policy.md)、[0003](docs/adr/0003-tool-observation-and-read-only-policy.md) 和 [0006](docs/adr/0006-anchored-confirmation-popover.md)。
- **插件对宿主零运行时依赖**：`src` 里对 `@deepseek-ai/*` 全是 `import type`，构建产物 `lib/*.js` 里出现
  0 次。这保证不需要把宿主包打进插件，但不代表宿主 API 跨版本兼容；修改公共 API 参数或行为时，必须重新验证并更新目标表；
  确需放弃旧版本时才改 `ENGINES_DSH`。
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
   计数器（`agent-loop/src/agent.ts:322` `phase.turn + 1`，0.3.0-rc.1），只在创建 agent 时从日志折叠取一次
   （`agent-loop/src/index.ts:331` `loopCtx.agents.turnBoundaryOf(session).lastTurn`）——插件插进去的 turn 它看不见，
   下一次轮次必然复用同一个号并把会话写坏（2026-10-29 就这样毁了一份 3700 事件的会话）。撤回只能写在 loop 已打开的
   step 里（`agent/request`），编号天然一致。
8. **宿主会销毁并重建 Session，`eventSource` 与运行态 store 都是新对象**：最后一个视图释放会话时引用计数归零 →
   `retireScope` → `SessionManager.drop` 删掉实例（连同它的 `eventSource`）；再进入会话时 `materializeScope`
   新建一个 Session。`retainInfo(id).subscribe` 是宿主自己的代次信号（引用计数离开/回到 0 时发布）。所以任何按
   `sessionId` 缓存的订阅**必须按代次重挂**，只判断"订阅过没有"会让订阅永久挂在已销毁的窗口上：之后追加的
   `system/message replace` 再也不触发重算，撤回的 UI 要等下一次重新进入/重挂才生效（2026-12-09 "撤回后 UI 不消失、
   切走再回来才消失"，[客户端代次回归](<test/client-hidden-turns.test.mjs>)的 re-materialize 用例锁住它）。
9. **0.3.0-rc.1 起，没开 step 的失败会把 claim 还回队列**：`ReactLoopInbox` 在 `step/start` 结算 claim，
   `turn()` 的 catch 在 `turn/end` 之前调 `returnClaims()`，把「认领了但没进 step」的消息**放回 `next-turn` 队头**
   （`agent-loop/src/inbox.ts`，提交 `da3ba0f245`）。`cancel({keepInbox:true})` 不写 `claimDiscarded`，因此步前失败
   的 claim 可能归还；**正常成功撤回已在 `step/start` 结算 claim，不会重新归还它**。`claim` 一轮只取 **1 条**
   `next-turn`，所以步前失败残留的哨兵可能占掉用户下一次发送的认领位置。插件因此**必须按自己的消息 ID 清掉残留**，
   同时防止 request 短路或登记失配把哨兵接纳落盘；不能用 `inbox.clear()`（那会清掉用户的队列）。

## 首轮实现摘要（历史，不代表后续验收全部满足）

下文记录当前工作树的首轮调用方式。后续重生成、C2、公共UI与安全报告按主计划替代；“零事件”指能力读取/预检和恢复算法本身，不包括commands transport的command/run、command/done。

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
  该轮收成 `aborted`（原因为 `RETRACT_HOOK`）。命令在 `whenIdle()` 后按本次哨兵消息 ID 清理可能归还的队列项，
  然后返回带 `sourceEventSeq` 的 success。正常成功 claim 已结算；步前失败才可能归还。
  **一次只有一个破坏性操作**：`retract` / `retract files` / `restore` 三种模式在命令的第一个 `await` 之前
  同步占用同一个 agent 级 token；冲突点击明确拒绝（不排队）；释放是 compare-and-delete；队列清理只按本次
  消息 id `remove`。预检是唯一横跨的 await，followup 前要重读 token/dispose/target/idle/两种队列；
  预检期间用户或 goal 入队则拒绝这次点击。`restore` 走公开 `Agent.runMaintenance`（同步占用、不开 turn、
  与正在写盘的 turn 互斥）。
  **没有登记状态**：旧的 `armed`/`ARM_TTL_MS`/`/redo off` 全部删除。
- **重新生成（这一节的写法已被 S06 取代，见上文）**：首轮把目标写进 prompt 的 `requestId`（`redo:<targetSeq>:<uuid>`）再由 `agent/pre-step` 读回；
  现在由 Host 的 `/redo <seq> retry|retry-files` 自己从日志读回内容并发送，Client 不再组织 prompt、不再传 base64，也不再手铸请求 id。
- **仅恢复文件**：`/redo <seq> restore`，只动文件、零事件。
- **文件恢复＝快照 + 多轮合并**：`fs/write-intent` / `edit-intent` / `delete-intent` 在**真正改盘前**
  按 Turn 捕获整文件（`src/snapshot.ts` 内容寻址存到 `$DSH_HOME/redo/snapshots`，`src/record.ts` 每轮落一份索引）。
  撤回到 targetTurn 时还原**该轮及之后每一轮**的快照：按轮次升序合并每个路径的最早前态（后轮新建的文件前态是
  `absent`，还原即删除），一次应用、一份报告。顺序不能反：先还原、再写替换，否则还原失败会留下
  「对话已撤、文件还留着这一轮的工作」两个事实。
  - **两档严格度，且预检在开 turn 之前**：撤回（`files`）是严格档——`planRestore` 先做不写盘分类，任何注定
    恢复不了的路径（超限 / 符号链接或父级 junction / 副本缺失 / exec-host / 范围无法证明完整）在**命令**里
    就拒绝（不开 turn、零事件）；预检通过后落盘阶段若仍失败（I/O 突发），也拒绝撤回并把计数带回结果，
    那时才走 cancel 兜底。仅恢复文件是宽松档——部分成功 + 报告，摘要后追加 `range incomplete: …`，
    不冒充完整成功。
  - **分类只有一处、副本只算一次**：`planRestore` 只读盘分类，`applyRestorePlan(plan)` 只落盘应用；
    `restoreSnapshot` 只是两者串联的便捷入口。撤回把预检拿到的 plan 带进操作 token，`agent/request` 直接
    应用它——旧实现里 `restoreRange` 与 `restoreSnapshot` 各调一次 `planRestore`，同一批副本被读了两遍。
  - **恢复只作用于被捕获的路径身份**：预检对**完整目录链**逐级 lstat（父级 junction/符号链接也算 skip），
    plan 带每级目录的 `dev+ino`；apply 在每次写入/删除前重新核对身份，`absent` 删除同样受父链约束。
    规则仍只在 `restore.ts` 一处。Node 没有 `openat`，验证到写入之间的残差竞态如实披露，不宣称原子。
  - **范围完整性要证明，不默认成立**：每个关闭的 Turn 都落索引（空记录标明这一轮有没有跑工具），
    `boundary.json` 在**删除任何索引之前**原子写入（tmp+rename）并单调推进；ranged read 给出
    `complete`/`swept`/`unknown`/`corrupt`。旧索引可读，但缺失字段/缺失索引是 unknown，绝不等于"没改"。
    严格档无法证明完整时零写入/零替换/零新 turn；纯文本轮因为有空记录仍可证明。
    "没跑工具"只对本插件**观测过起点**的轮成立（工具记账来自 `tools/pre-execute` + 会话 `turn/start`，
    不依赖自己的 pre-step）；未观测的轮记 `unknown`，轮关闭后迟到的写入把该轮降级为 `unknown`。
  - **shell 改的文件撤不回来**：这种轮次没有索引，命令明说「没有快照，终端命令的改动无法恢复」，
    不假装成功、也不误报"命令没挂载"。
  - **只有默认本地执行可以捕获/恢复**：判定用 `ToolExecution.host`（`undefined` = 本进程 `ctx.fs`），
    在 `tools/pre-execute` 里按对象身份记进 `WeakMap`，`fs/*-intent` 只按 `actor` 查表——**不解析 `targetKey`**
    （契约禁解析，exec-host 的 key 是 `handle\0realpath`），也**绝不**把 exec-host 的 target 交给本地
    `fs.processPath`（那会得到一条任何 OS 都打不开的假路径，或读错同名本地文件）。非默认宿主写入记成
    `unrestorable: [{path, reason:'exec-host'}]` 存进该轮索引：严格撤回在开 turn 前就拒绝，
    `restore` 报为 skipped（`SkipReason: 'exec-host'`），本地+非本地混合范围不会被当成完整成功。
    旧索引没有这个字段，按「当时没有已知不可恢复项」读——不清旧快照、不加版本探测分支。
    公开层没有「这台 exec-host 是不是本机」的事实（`ExecHostInfo` 只有 handle/displayName，上游 README 明说
    exec host 可能就是本机），所以这一档粗粒度就是上限；要支持同机 exec-host 快照是另一个决定。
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
  - **跨会话并发与 closing 保护**：`CaptureLedger` 把 capture 从 `open` **同步**移到 `closing`，索引写成功
    （或失败并释放）之前它的 digest 一直在保护集里，所以不存在"既不在 open、也不在 closing、盘上也没索引"
    的空窗。对象写入、索引发布与 sweep 的"取保护集 + 删除"共用同一个按 root 的**进程内** store 锁；
    跨进程共享一个 `$DSH_HOME` 的交错**未实现**，已披露。会话目录按**该会话自己的幸存数**判断删除。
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
    没改动就不写。但它现在**只算正向证据**：`runInspection` 的 git 超时是 3 秒，超时就什么都不写，
    所以「没有卡片」不再等于「没改文件」（`turnFileChanges`，`src/client/intervals.ts`）。
    三态：`changed`（有卡片）/ `none`（这段**没跑过任何 tool**，模型没有别的改文件途径）/ `unknown`（其余）。
    `none` 才留给一键重新生成；`unknown` 一样弹确认并**保留恢复入口**，由宿主自己的严格预检决定能不能恢复。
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
  （`ConversationDraftsFace`）。当前只有结构性类型转换，尚非可靠的运行期能力检查；N2/N5须用真实SessionInput接线处理缺失/冻结/附件拒绝，不把转换当作验证。
- 采用的通道：`ctx.commands`（宿主命令注册）——客户端点一下 = 调 `/redo <seq>`，命令当场完成撤回并把结果
  交回来；客户端读完这个结果才回填 composer。纯公开扩展点，不需要 RPC，也不需要改 composer。
- **排除** monkeypatch `beginSubmission`/`prompt`：提交回显 `pendingSubmissions` 是按 requestId 关联退休的，
  换掉 id 会留下永不退休的幽灵气泡。
- **排除** 草稿里埋零宽标记：插件在 composer 序列化路径上没有挂点，标记会原样进 provider。
- 代价（已知、可接受）：撤回时时间线会多一条 `/redo <seq>` 命令记录，替换落盘后它跟着被撤回的那段一起隐藏。

## 交互（当前源码布局，2026-12-16 确认锚点修订）

宿主声明 `conversation.chat.user-actions` 时使用用户气泡下方动作槽，未声明或声明坍塌时由 `conversation.chat.turnTail` 兜底；确认面板跟随触发按钮，无锚点时回退 `conversation.input.dock`。官方 renderer/复制/时间/user.before/第三方 user-actions 全部保留。**纯文本/图片payload、草稿CAS、忙态与反馈已在 S03–S05 修掉**；**重生成已在 S06 移交 Host**（`/redo <seq> retry|retry-files`，Client 不再 prompt）。

- **轮末动作是兜底入口**：`conversation.chat.turnTail` 仅在 `user-actions` 未激活时，按 `owner.turn.turn` 从 Chat location index 取本轮所有直接用户消息（`kind: 'user'`，排除 steering/context/turn-trigger/goal 轮/无 durable id/hidden 节点），每条消息渲染一行摘要 + `重新生成` / `撤回`。0 条渲染 `null`，多条逐条列出，**不默认最后一条**，也**绝不拿 `owner.seq` 当 target**——它是 tail 的 closing seq（有已结算回答时是 assistant 消息 seq，否则是 tail 节点 seq），从来不是本条用户消息的 seq。官方气泡、时间、复制、悬停显现、`user.before` 与第三方 user-actions 一行都不动。
- **撤回**＝立即、永久：点一下先在**触发按钮旁的锚定确认浮层**展开确认
  （无文件证据 `取消 / 仅撤回对话`；有改动或**无法确认**时主组 `取消 / 仅撤回对话 / 撤回并恢复文件`，
  另起一行次级入口 `仅恢复文件`，终端/exec-host 限制只说明一次，无法确认时说明「可尝试恢复」）。
  锚点不存在或打开期间卸载时回退到 `conversation.input.dock`；运行中占位、原文恢复和全部反馈留在 `input.dock`。
  确认与执行归**会话级操作状态**（`src/client/operations.ts`）：动作行只捕获目标/文字/图片/后续轮数/文件证据/
  输入框是否为空；执行期间 busy 是 Session 级唯一所有权；每个破坏性提交点都重验 target、binding 代次、
  running 与确认范围，范围变了就刷新确认而不是换一段撤掉。
  成功后由**存活的 composer 面**承接内容：确认时输入框为空且此刻仍为空才自动采用，
  **先** `focusComposer`（`ctx.sessions.scope(sessionId)` → `actx.get('conversation').input.for(actx).focus()`，
  与上游 `QueueDock.tsx` 拿 `SessionInput` 的路子一致），**再** `setDraft`，**再** `createDrafts` +
  `addAttachments` 并检查返回值。输入框原有草稿、或等待期间新输入的内容**绝不覆盖**：恢复内容留在面板里，
  由用户点「采用恢复内容」；附件被拒时保留内容并说明原因。
  **顺序不能反**：`focus()` 是 Lexical 的 focus，会恢复 composer「上一次的光标」——刚提交完是 0，所以放到
  `setDraft` 之后会把光标拽回开头；放前面则 `setDraft` 内部的 `root.selectEnd()` 把光标落到末尾（真机实测）。
  **图片字节在读命令之前读**（读不出来就什么都不做），草稿在用户采用之后才建——撤回被拒时不能在草稿区
  留一张没主人的图。
- **重新生成**：`fileChanges === 'none'` 且无后续轮次时一键直发（不弹确认，直接调 Host 的 `retry`）；其余情况同样的确认框，主按钮是「重新生成」。
  **不能用「没有 `workspace/changes` 卡片」当这个条件**——那张卡片只证有，不证无。
  - **「重新生成并恢复文件」是一条命令**：`/redo <seq> retry-files` 在 Host 里先严格恢复文件、再撤回、再发原文；失败时面板报错、对话与文件都不动、不发新请求。Client 不再读图片字节、不再组 prompt；只有 Host 报“已撤回但新消息未接纳”时，面板才把**文字**放回恢复区（图片字节在这一路径上从未被读取，如实说明）。
- **仅恢复文件**当前面板显示真实计数与range incomplete详情；反馈行带**显式关闭**按钮，没有 TTL、不自动消失（S05 已实施）。
- 「之后还有几轮」按**轮**数（`countLaterTurns`），不是数本插件的气泡：goal 轮、通知唤醒的轮没有 `user` 气泡，
  只数气泡会在后接 9 轮 goal 时显示成 0，于是不弹确认直接撤回。
- **被撤回的那一轮整轮从时间线撤掉**，不是变暗：消息、回答、工具卡、过程行、用量行一起消失。只变暗会让它
  读起来像「又发了一遍」，正是插件要避免的效果。
- **整轮隐藏有一只专门的协调器，挂在 `conversation.input.dock`**（session 级 list 槽；只渲染一个隐藏锚点，用来定位本 Session 的会话包装器）。
  **不能挂在动作组件里**：那个座位和本轮被撤掉的那一行一起卸载，撤回第一条消息时就一个也不剩，
  而撤回轮自己的过程行/用量行正是那时要藏的。协调器不认自己的 DOM 子树，而是从
  `flow.closest('[data-conversation-session]')` 认出本 Session 的 flow（`ConversationContent` 打的那个属性），
  再把 `hiddenTurns()` / `shadowedCommandKeys()` 交给**同一个**每-flow 观察器（`TURN_MARKS`，引用计数、
  每flow一只行级observer；发现 observer 每 conversation wrapper 一只且与 revision 无关 —— **S13 已实施**：
  每个 claim 只摘自己注册的那对 reader，不再有“第二个 reader 不真正加入/释放错 reader”的问题；不新增客户端账本）。`MARKED_FLOWS` 只记"哪些 flow 已被认领"，
  是 DOM 声明不是会话事实。
- **只有一个隐藏 effect**（`hiddenTurns()` + 引用计数 `TURN_MARKS`）。`deriveHiddenTurns` 同时覆盖三类轮次：
  被区间覆盖的轮、只装替换的撤回轮（`deriveRetractionTurns`）、以及被 `RETRACT_HOOK` 中止的失败撤回轮
  （它没写替换，只剩一条过程行）。用户自己按停止的轮次**不许**被藏。
- 区间和隐藏轮次 **都不靠客户端记账**：都用会话自己的事件窗口（`binding.eventSource`）里的
  `surfaceOp: replace`、turn 边界和 `turn/end` 的取消原因反推（`src/client/intervals.ts`）。刷新后依然撤掉，
  没有 localStorage、没有 TTL。
- 命令卡是 log-only 事件，seq 落在 replace 区间的**外面**，所以不能用 seq 判断，只能看它撤回的目标。
- 生成期间按钮置灰；**重生成由 Host 的 `/redo <seq> retry|retry-files` 承接（S06）**，Client 不再调用 `prompt(queue)`；命令结果区分「未改动即拒绝」与「已撤回但新消息未接纳」，后者由面板回填文字。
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
node scripts/pin-dsh-deps.mjs --target <dsh>                   # 按 scripts/dsh-targets.mjs 的表钉 devDeps（含 React/类型），不动 engines.dsh；用完还原 package.json/package-lock.json
node scripts/check-contract.mjs                                   # CI 门：engines.dsh 与 devDeps/cordis/React 是否一致
node scripts/verify-tarball.mjs pack [--out <dir>]                 # 只打一次包并打印 sha256（双环境装的就是这一份）
node scripts/verify-tarball.mjs record <env> --tarball <tgz>       # 安装时记录该环境装的是哪个文件
node scripts/verify-tarball.mjs check <env> --tarball <tgz>|--sha   # 比对 SHA，不一致退出 1
node scripts/check-build.mjs                                      # CI 门：产物零宿主运行时依赖、React 没被内联
node scripts/store-writer.mjs status [--root <store>]             # 谁持有 store 的 writer.lock（崩溃残留锁先看这里）
node scripts/store-writer.mjs unlock --token <token> [--yes]      # 人工确认后才移除：活 pid / 别的 host / 不可读记录都拒绝
node scripts/hidden-turns.mjs <session.v4.jsonl.zstd>             # 用真实日志回放「哪些轮会离开屏幕」
node scripts/trim-fixture.mjs <session|fixture.json> <fromSeq> <toSeq> <out>  # 裁成 fixture，只保留事件结构字段（27 KB / 256 事件）
```

本阶段上游始终只读，不安装其全量依赖。双版本测试依赖只在插件的隔离目录/job准备，高成本安装先说明并确认。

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
    readOnlyTools:      # 显式豁免的只读文件/搜索工具名（默认 4 项；设 [] 可完全关闭按名豁免）
      - read
      - read_image
      - glob
      - grep
```

## 已验证

**2026-12-14 双宿主真机收口（本机 Windows，Node 26，Chrome DevTools MCP，本地 magpie `nexus/gpt-6.1-sol`）**：

- **同一 tarball，两份隔离 profile**：Step 2 产物 `dsh-redo-0.6.2.tgz`（`sha256 b0956b37…f055b5a`）先装 rc.5
  （官方 `allow-version` 豁免，因为当时 manifest 尚未扩大）再装 rc.1；两版都完成 turnTail 动作、input.dock
  确认、C2 证据、撤回+恢复与重新生成。Step 3 收口后重新打包最终产物
  `dsh-redo-0.6.2.tgz`（`sha256 3752a965080bc2620e2d70e37976e92b93ee5e79c226e428ea418b7409bbc8fe`，68 181 bytes），
  在**全新 rc.5 profile 不加豁免**直接安装成功，rc.1 装同一文件；两边 `verify-tarball check` 均为同一 SHA，
  `node_modules/dsh-redo/lib/client.js` 与仓库 `lib/client.js` 都是
  `F41ABF8FD612477DB69263F1EB35550CB7562B04A0DC19F45F2D82AC0C9DD983`。
- **rc.5（旧宿主）**：`conversation.chat.turnTail` 实际渲染出「重新生成 / 撤回」与消息摘要；官方气泡、时间、复制保留。
  点「撤回」→ 面板位于 `[data-slot="conversation.input.dock"]`、在 contenteditable 上方 22px，C2 行显示
  「这一段的文件快照可读：1 个路径有前态（提交时宿主仍会严格预检路径与副本）」；点「撤回并恢复文件」→
  `.verify/rc5-e2e.txt` 被删除（前态 absent）、原文回填、焦点在编辑器且光标在末尾、整轮 `display:none`，
  刷新后仍隐藏。日志 35 事件、`check-sessions` 0 refused；`system/message replace 8..22`
  `src=[8,9,10,11,17,19,22]` 完整覆盖，`turn/end{aborted, hook, dsh-redo/retract}`，撤回轮**零 `request/header`**。
  再发一轮并点「重新生成」→ 因该轮改过文件走确认 → 「重新生成并恢复文件」一条命令完成恢复、替换与重发；
  turn 4 内 `system/message replace 39..48` + 新 `user/message` + **一条 `request/header`**，`turn/end{completed}`；
  日志 72 事件、0 refused。
- **rc.1（当前宿主）**：同样渲染 turnTail 与 input.dock（面板距编辑器 22px、C2 显示 1 个路径有前态）。
  撤回+恢复后 `.verify/rc1-e2e.txt` 删除、原文回填、光标末尾、刷新后仍隐藏；日志 35 事件、0 refused、
  `replace 8..21 src=[8,9,10,11,16,18,21]`、撤回轮零 `request/header`。无文件改动的一轮点「重新生成」→
  **无确认框直接重发**；turn 4 内 `replace 40..44` + `replace 39..39` + 新消息 + **一条 `request/header`**，
  `turn/end{completed}`；日志 61 事件、0 refused。
- **Console**：交互全程 0 `error`；每次首次进入会话会出现 1 条既有 `warn`（Chat 尚未装配时
  `shadowedCommandKeys` 的诊断），刷新后不再出现，command 卡实际仍被隐藏。未把它当作错误。
- **清理**：两轮隔离宿主均停止，3080 端口释放；强停后的 `writer.lock` 用
  `node scripts/store-writer.mjs unlock --token … --root … --yes` 按死 pid 清理；没有改 `redo-test`/`desktop`
  profile，没有 commit/tag/push/发布。

**2026-12-14 自动化（本机 Windows，Node 26，DSH 0.3.0-rc.1 根图）**：`npm run typecheck`、`npm test`
（321 项 / 320 通过 / 1 跳过）、`npm run build`、`node scripts/check-build.mjs`、`node scripts/check-contract.mjs`
全部退出 0；契约门现在读到 `dsh 0.2.2-rc.5 || 0.3.0-rc.1`。新增回归覆盖 turnTail 的 1 条/多条用户消息、
goal 轮 0 条、steering/context/hidden/synthetic 排除、按 owner Turn 取节点，以及 `owner.seq` 绝不作为撤回 target。
失败/无回答轮由上游 `TurnTailNodeView` 在 `closing === null` 时仍渲染 tail 保证（源码核对），插件座位不读取
assistant 数据，因此没有额外兜底路径；本轮新增回归不声称覆盖该宿主行为。

**2026-12-13 前一轮收口自动化（历史记录，不是本轮重跑）**：Node26.14.0/DSH0.3.0-rc.1的233项（232通过、1跳过）以及typecheck/build/契约脚本退出0已记录，但不能证明新台账全部满足。真实loop确实用了生产Context/TestKit/Session/Agent/commands及离线Adapter；其apply直调绕过inject。wiring实际是fakeCtx，不是完整真实Cordis激活。C2当前未接线，但两版共有官方index-inject/global + Session文件Remote，插件可自行实施；“只能猜路径/manifest/projection”的旧结论撤销。其余恢复payload/coverage/句柄/生命周期缺口与未验证项统一见[主计划S01–S16](<docs/plans/2026-12-13-single-plugin-dual-host.md>)；真机/像素/Lexical/语言fallback/Node24与CI仍无证据。

**2026-12-13 首轮适配历史基线（先于收口；本机 Windows，Node 26，DSH `0.3.0-rc.1` / cordis `4.2.0` / React 19.3.1）**：

- `npm run typecheck`、`node --test --test-timeout=60000 "test/*.test.ts" "test/*.test.mjs"`、
  `npm run build`、`node scripts/check-contract.mjs`、`node scripts/check-build.mjs` **全部退出 0**。
  自动化 **185 项 / 184 通过 / 0 失败 / 1 跳过**（原有 Windows 符号链接用例）。跳过项之外没有弱化断言。
- **P1 先复现再修**：`test/support/fake-loop.ts` 补上 0.3.0-rc.1 的 claim 语义（`step/start` 结算、
  `turn/end` 前 `returnClaims()`、`cancel(keepInbox:false)` 置 `claimDiscarded`、`inbox.remove`），
  由此三条用例先红（`a retraction that failed before its step leaves no sentinel queued` 报
  `actual: ['redo-retract']`；后面两条连带失败），修复后全绿。
- **真实 loop 接线**（`test/real-loop.test.ts`，生产 `ReactLoopAgent` + 真实 Session/Inbox/commands，
  只有模型 adapter 是替身）：成功撤回写在 loop 自己的 turn 2 里、`surfaceOp` 覆盖 target→surface 尾、
  `turn/end` 是 `aborted/hook/dsh-redo/retract`、**adapter 调用次数保持 1（零模型请求）**；
  同一份日志过 `assertReleasedV4Relationships`；**装配失败时哨兵不残留**且恢复后的下一条 prompt 只消费
  用户那条消息（`['user','user']`，adapter 调用 2 次）。
- `nodes.size` 修好后**先红后绿**：补装 `@deepseek-ai/dsh-client-store` 与 `dsh-client-ui-primitives` 让
  `ObservableSnapshot` 不再因 `skipLibCheck` 退化成 `any`，`tsc` 立刻报
  `src/client/index.tsx: Property 'size' does not exist on type 'ChatNodeStore'`；改成一次 `nodes.values()`
  取数组按 length 判空后通过，DOM 替身也从 `Map` 换成只有 `values()` 的精确 face。
- exec-host：`test/wiring.test.ts` 用本地同名文件做陷阱，断言 `processPath` 调用次数为 **0**、
  索引落成 `unrestorable: [{path:'/srv/app/shared.txt', reason:'exec-host'}]`、`restoreSnapshot` 只报 skip
  且本地文件字节未变。
- 三态文件证据：`test/intervals.test.ts` 覆盖 `changed` / `none`（没跑过 tool）/ `unknown`（跑了 tool 无卡片、
  分页缺 `turn/start`、target 不在窗口）/ 被更早撤回的轮不参与；`test/client-hidden-rows.test.mjs` 断言
  `unknown` 仍给四键并显示 `restore.maybe`、`none` 仍一键直发。
- **P5 user-actions 迁移（2026-12-13 已实施；2026-12-14 N5 已由 turnTail/input.dock 取代）**：整行 `conversation.chat.node` `user` cell 覆盖已删除，改为在
  `conversation.chat.user-actions` 追加 `id: 'redo-actions'` 一格；隐藏协调器移到
  `conversation.composer.dock`。DOM 测试同时渲染两个座位（`RedoUserActions` + `RedoVisibility`），
  并断言：流里**不再有** `action.copy`（只剩两个动作，复制/时间是官方的）；撤回后整轮隐藏仍生效；
  一个座位卸载不会撤掉另一个座位的标记（`MARKED_FLOWS` 引用计数）；一条 flow 只起**一个** observer
  （`live observers=1`，StrictMode 双调用下 `full-flow queries: mount=2` 之后为 0）。
- **未验证（历史口径，2026-12-14 已补两版 GUI 真机）**：当时的新版 GUI 真机、`agent/disposed` 与新 claim 语义的交叉路径、
  真实 GUI 里与官方复制/第三方 user-actions 的**实际并排渲染**；N5 之后官方 user row 不再承载本插件动作，
  第三方内容保留由 DOM 结构保证，仍无专门的第三方插件并排真机样本。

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

## 决策记录

- 项目决策只写入 `docs/adr/`，由 `decision-notes` 维护；被取代的决定保留旧文并在新旧记录之间互链。
- `.agents/notes/archived/` 是冻结历史，不迁移、不改写；旧状态目录不再接收新笔记。

## Agent skills

### Issue tracker

Issues and specs live in this repository's GitHub Issues and use the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the five canonical triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: root `GLOSSARY.md` plus `docs/adr/`. See `docs/agents/domain.md`.
