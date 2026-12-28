# dsh-redo：单一插件双宿主兼容与剩余语义安全优化

> 历史归档。以下版本、任务与授权只适用于当时的工作。当前计划见 [2026-12-28-rewind-safety.md](../2026-12-28-rewind-safety.md)。

状态：**N0–N5 已完成；N6 的自动化与双宿主真机已通过，像素/Lexical/Node24/POSIX 未覆盖；N7 文档已同步**。本计划是后续实施的唯一主入口；[首轮适配](<2026-12-13-dsh-0.3-adaptation.md>)与 [W0–W6 hardening](<2026-12-13-dsh-0.3-hardening.md>)保留为历史背景和回归来源。工作树已经有实现，不从 HEAD 重做，不把历史 233 项绿测当作下面所有边界已通过。

## 实施进度（2026-12-13 实施轮）

| 项 | 状态 | 证据（工作树，未提交） |
|---|---|---|
| S08 严格 index/副本解码 | **已实施** | `src/index-format.ts` 为唯一解析/路径/reducer；`readCopy` 校验常规文件+size+SHA-256；`bad-copy` 独立 skip；sweep 遇到不可读索引跳过对象回收；`test/index-format.test.ts` + `test/snapshot.test.ts` 新增用例；变异检验（关掉 digest/size 校验与 opaque 规则）使 6 项转红后恢复绿 |
| S09 覆盖事实进同一 index | **已实施** | `coverage` 四元组写入每轮 index；执行绑定在 `tools/pre-execute`；`test/wiring.test.ts` 新增“混合 shell 轮 unknown”“只读 fs 工具不算不透明”用例 |
| S10 发布/降级/回收同一串行边界 | **已实施** | `close()` 同步入队（`turn/end` 即登记）、`markTurnUnobserved` 队列内重读、sealing 计数 lateWrites；用例“a late write during the index write still downgrades the record”先红后绿 |
| S03 恢复 payload 显式阶段 | **已实施** | `OperationFailure.committed`；纯文本 retry-restore 失败仍回填、读图失败不假装已撤回；`test/client-attachments.test.mjs` 两条新用例 |
| S04 采用 CAS | **已实施（客户端）** | `generation + phase + draftRev + attachmentIds` 参与自动采用；草稿只建一次；`setDraft` 后回读；新增“moved draft 拒绝自动采用”用例 |
| S05 会话级状态机 | **已实施** | 未处理 recovery 阻断新动作、块级 busy 占位、反馈显式关闭无 TTL；DOM 用例两条 |
| S06 重生成移交 Host | **已实施** | `/redo <seq> retry\|retry-files`：Host 从日志读回原消息、铸新 id、pre-step 只登记并 `next()`、request 写替换后**不 cancel**，loop 正常接纳并发一次模型请求；Client 删掉 `prompt(queue)`/base64/`redo:` 请求 id；`test/restore-flow.test.ts`（三条命令级）、`test/real-loop.test.ts`（一次 adapter 调用、换行覆盖 target、turn 以 completed 结束）、`test/client-attachments.test.mjs`（七条改为命令路径 + `RETRY_NOT_ADMITTED` 回填）；变异（retry 分支改回 cancel）使四条转红 |
| S12 进程 writer 所有权 | **已实施** | `src/writer-lock.ts`：store 根 `writer.lock` 独占创建；held/unavailable 一律 reader（不 capture/不发 index/不 sweep/文件恢复拒绝并点名持有者）；释放比较 token 且先 `whenAllRecorded()`；崩溃锁只由 `scripts/store-writer.mjs status\|unlock --token` 人工移除（活 pid/异机/不可读均拒绝）。`test/writer-lock.test.ts` 七条；变异（放过活 pid、去掉 reader 门）分别转红 |
| S13 reader 配对/单发现 observer | **已实施** | `MARKED_FLOWS` 记录每 flow 的 claim token 集合，释放只摘自己注册的 reader；发现 observer 每 conversation wrapper 一只、与 revision 无关；flow 搜索限定 wrapper，不扫 document；`test/client-hidden-rows.test.mjs` 两条（不同 reader 的两个 claim、单 observer + 迟到 flow + 零 document 扫描，按 MutationObserver 构造计数）；变异（任意已注册即视为自己 / 每 claim 一只 observer）分别转红 |
| S01 表/pin/CI/产物 | **已完成** | `scripts/dsh-targets.mjs` 是唯一目标表：`engines.dsh` 必须恰好等于 verified 集合（单精确或 `a \|\| b`），devDeps 钉 root 图，candidate 不能靠改 manifest 声明；`pin-dsh-deps.mjs --target` 读表（含 `omit`：`0.2.2-rc.5` 从未发布 `dsh-session-store`）；CI matrix 由表生成；`verify-tarball.mjs pack/record/check` 校验同一 SHA；`test/targets.test.ts` 覆盖未声明精确版本/范围的拒绝。**2026-12-14 已完成双环境真实安装与交互验证**：最终 tarball `3752a965…bbc8fe` 在全新 rc.5 profile **不加豁免**安装成功，rc.1 装同一文件，两边 SHA 校验一致；`0.2.2-rc.5` 已改为 `verified`，`engines.dsh` 收口为 `0.2.2-rc.5 \|\| 0.3.0-rc.1` |
| N5 公共座位迁移 | **已完成** | 动作从 `conversation.chat.user-actions` 迁到两版共有的 `conversation.chat.turnTail`；确认/恢复/隐藏协调器从 `conversation.composer.dock` 迁到 `conversation.input.dock`。turnTail 按 `owner.turn.turn` 从 Chat location index 取本轮直接用户消息（排除 goal/steering/context/synthetic/hidden），0 条渲染 null、多条逐条列出，**不用 `owner.seq` 当 target**。双宿主真机均渲染出动作与摘要；DOM/回归覆盖 1/多条、goal、失败轮、owner.seq、官方复制与第三方内容保留 |
| S14 真实激活 | **Host 一半 + 客户端两版真机已完成** | `test/activation.test.ts` 用真实 `@deepseek-ai/cordis`（`reflect.provide` + `ctx.plugin` + 真实 `ctx.emit`）：fiber 到 ACTIVE/DISPOSED、启动行按 owner 分发、锁按 pid 写入并在 dispose 释放、第二实例降级 reader；变异（加不存在的 inject、去掉锁释放）分别转红。**2026-12-14** 在 `0.2.2-rc.5` 与 `0.3.0-rc.1` 的真实 GUI 中验证了发行 Slots/Renderer/SessionInput 组合：turnTail 动作、input.dock 面板、C2 证据、撤回+恢复与重新生成都实际渲染并工作。像素/Lexical/输入法、Node24/POSIX 仍未覆盖 |
| S15/S16 | **S16 本轮文档已同步；S15 仅做了本轮改动所需的局部结构整理** | Node 24、POSIX、像素/Lexical、性能计数仍需另一套环境；主计划、验证记录、AGENTS、CHANGELOG、design 已按最终 tarball 与两版证据回写 |
| S07 末级身份/句柄写入 | **已实施** | `TargetIdentity` 带末级 `dev+ino`；存在的文件“不截断打开 → 同句柄 fstat 复核 → 同句柄读现内容判冲突 → truncate+写”，计划中 `absent` 用 `wx` 独占创建；同名同内容的新文件也判 conflict；`test/snapshot.test.ts` 三条新用例 + 变异检验（去掉身份比对、`wx`→`w`）转红 |
| S02 C2 接线 | **已实施** | Host 推 `__DSH_REDO_BOOT__`（owner-only，`src/boot.ts`，`test/boot.test.ts` 四条，变异放过 owner 门转红）；客户端 `index-source.ts`（读 boot、宿主分隔符拼地址、`scopeOf` 每查询一次 + `readBytes` 取页、`not-found`→missing、其余→denied，`test/index-source.test.ts` 七条）与 `index-evidence.ts`（预算 128/1 MiB/8 MiB/4 并发/8 s、页 offset 一致性、四态证据，`test/index-evidence.test.ts` 十三条）；面板一行 + “一次确认一次 query”的 abort（重开/取消/执行即中止、迟到答案丢弃）；`test/index-c2.test.ts` 用 Host 真实写入验证两半相接（swept 无可恢复项答 unknown 并点名 retention）；`test/activation.test.ts` 用真实 cordis 验证启动行经 `ctx.emit` 分发 |
| S11 按本次 turn 结算 | **已实施（除 request 钩子的 signal 通道）** | 结算点改为本操作 `turn/end`/dispose，之后只有有界 macrotask；`applyRestorePlan` 取消返回 `stopped:'cancelled'` 的 partial report；`test/restore-flow.test.ts` 与 `test/snapshot.test.ts` 新用例先红后绿；`agent/request` 无 signal 通道已披露 |

上一轮的语义收紧（旧 index 不再被猜成完整、无 `fs` 活动的执行算不透明、`bad-copy`、不可读索引跳过对象回收）已在 CHANGELOG 与 AGENTS.md 记录；它们不是可回退的实现细节，改动必须带具体证据重新定契约。


## 1. 已确定的产品与维护政策

### 1.1 一个插件、一个版本、一个安装包

用户明确要求：**同一个 dsh-redo 发布版本、同一个 tarball，同时支持最新和上一在用宿主系列**。不拆仓库、不提供 legacy 包/dist-tag、不要求用户选发行线、不维护两套业务核心、不写宿主版本判断或 try/catch 探测分支。

本阶段的精确双目标是：

| 目标 | DSH | Cordis | React / React DOM | 当前证据 |
|---|---|---|---|---|
| 当前系列代表 | `0.3.0-rc.1` | `4.2.0` | `19.3.1` | 2026-12-14 隔离 profile 真机：加载、turnTail、input.dock、C2、撤回+恢复、重新生成全部通过 |
| 上一在用系列代表 | `0.2.2-rc.5` | `4.1.0` | `18.3.1` | 2026-12-14 隔离 profile 真机：同一 tarball 完成同样的闭环；React 18 图来自该 tag 的锁文件，并由实际页面运行确认 |

“上一版”在这里指上一在用发布系列的代表，不是把两个相邻 RC 当作全部支持窗口。当前不宣称整个 `0.2.x` 或未来 RC 都兼容。两目标通过后，`engines.dsh` **已收口**为精确集合 `0.2.2-rc.5 || 0.3.0-rc.1`；最终 tarball 的 SHA 与两版安装/加载证据见[验证记录](<../verify-2026-12-14-dual-host.md>)。

以后维持最新与上一在用系列的有限窗口：新版本先验证共同 API、再纳入显式集合；同一系列的兼容补丁不复制源码。仍为 `0.x/RC` 时不自动放行未经验证的 prerelease。退出旧系列必须提前说明及保留最后兼容安装版本，不能突然把仍承诺支持的旧用户排除。稳定 API/版本求值契约建立后，才讨论有上下界的范围。

### 1.2 选择共同公开挂点，统一 UI

旧 `0.2.2-rc.5` 的完整 SlotMap **没有** `conversation.chat.user-actions`，所以“现有新槽注册不变，直接扩大 engines”不可行。架构不能让旧宿主拥有不存在的扩展点。

为满足单一产物且不做运行时双路径，**两版统一通过 `conversation.chat.turnTail` list 追加两个动作**。这是本轮明确替代旧计划中“必须把 redo 按钮放在新版 user-actions”的布局决定：

- 两版都在轮末提供同样的“重新生成 / 撤回”，旁边给用户消息摘要，清楚说明操作对象；不根据宿主版本切位置。
- 一轮恰有一条合法 durable user 消息时直接对应它；多条时逐条列出摘要与动作，或用明确的消息选择器；不可默认取最后一条。
- 从公开 chat location/node reader 取每条直接用户消息的 durable `messageId` 与 `seq`；**tail 的 `seq` 不是用户 target**，禁止拿它代替。Chat 已经把 `steering`/`context`/`turn-trigger` 分好类，事件窗口继续用于后续轮数与文件证据。
- 0 个目标、synthetic 缺 ID、未加载/已遮蔽目标不猜测；goal 轮不冒充用户消息。失败/无回答轮也要验证挂点是否存在。
- 官方 user renderer、气泡、时间、复制、user.before、官方/第三方 user-actions 全部保留；不恢复 keyed `user` cell 覆盖，不抢 chain seat。
- 确认、运行中状态、恢复 payload 与错误统一放在两版都有的 `conversation.input.dock` 块级座位，位于 composer card 上方且独立于 InputBar 的内部 `composer.dock` 声明。隐藏协调器也由这个存活面持有。
- 第三方接管整个 composer/整个 conversation、不渲染该公共座位时，不宣称兼容；给出明确支持边界，不能另建 renderer。

取舍：放弃新版专有“气泡下图标行里的 redo 按钮”位置，换取两版相同的操作位置、一个安装包和没有兼容分支的维护方式。自然块级确认与官方/第三方展示共存不退回。

共同类型入口也须遵守发行契约：旧 ui-slots没有`./client`export，新版根入口与`/client`类型同源；共享源码保留根入口的type import/augmentation，不顺手换成新版专有subpath。旧readAttachment的较宽Uint8Array统一显式复制为自有ArrayBuffer-backed字节，再构造File；这是两版同一字节边界，不是运行时版本分支。

### 1.3 插件自行完成 C2，不等待上游改 API

选定：**Host 用官方启动注入传实际快照根；Client 经官方会话授权的文件只读 Remote 读同一份索引；双方共享纯索引解码/完整性规则。**不猜 DSH_HOME、不写工作区 manifest、不新增 RPC/Remote namespace、不用 session projection 承载外部磁盘状态、不改 profile。

C2 的精确承诺是“本次查询得到的**索引能力证据**”，不是提前执行 Host `planRestore`：Client 不复制目录身份、写权限、hash 副本验证或 apply 算法。UI 文案必须说明执行时仍做完整严格预检；这种边界不等于“C2 全部未实施”。

### 1.4 先语义安全，后有证据的性能优化

保留一个严格恢复路径、一个操作拥有者、一个 index/store、一套纯索引规则、每 flow 一个行级观察器。模块只按真实职责拆，不以行数制造框架。性能验收用 I/O/订阅/DOM 操作计数和本轮基准，不用测试数、bundle 大小或历史 0.6.2 数据宣称倍数提升。

## 2. 基线与证据等级

- 工作目录 `D:\sudy\myproject\dsh-redo`；HEAD `0f03d7414551952f5cf80e34d060e7c83f7d0991`；[manifest](<../../../package.json>)仍为插件 `0.6.2`。
- 工作树含首轮/收口轮的 tracked/untracked 源码、测试、依赖/锁文件、CI、计划、proposed 笔记与记忆；逐项保护，禁止 reset/checkout 覆盖。
- 产品状态摘要在本次文档整理前为 `74A93E48318A941ED6B16CB47EE31C79D5E1E25740CDC84FD07934C23EAF32D7`（tracked 产品 diff + 四份已知 untracked 产品文件的摘要；只用于证明本次未改产品，不是运行时机制）。
- 指定上游只读 `D:\sudy\github\deepseek-harness`，HEAD `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87`；旧 tag HEAD `9c2670d3bce5275e0d1610272958121af87787bb`。上游已有 untracked `.scratch/`、`.serena/`，不清理、不修改、不生成新配置/cache、不安装全量依赖。
- 旧发行事实：[Desktop manifest](<D:/soft/DeepSeek Harness/resources/app.asar/dsh/package.json#L2-L13>)；ASAR 通过 read 工具查，不用本地 Node/壳去遍历 asar。当前 GUI 的端口/运行版不是自动化双目标的证据。
- 历史本机 Node `26.14.0`；前轮报告 233 项 / 232 通过 / 1 跳过、typecheck/build/契约脚本退出 0。**本次未重跑这些命令**，不改写为新增验证。
- [真实 loop 测试](<../../../test/real-loop.test.ts#L129-L151>)使用生产 Context/TestKit/commands/Agent，但 `apply(ctx as never)`绕过插件 inject；[wiring 测试](<../../../test/wiring.test.ts#L24-L79>)是 fakeCtx，不是真实 Cordis 激活。原文相反表述已纠正；真实 loop 证据仍有价值，但不等于完整插件加载。
- Registry 只读调查：两版 DSH、旧 agent-loop-testkit 存在；`dsh-session-store@0.2.2-rc.5`、`dsh-client-config@0.2.2-rc.5`不存在。旧环境必须按旧发行依赖图准备，不能把全部 devDeps 机械改成 rc.5。

下表中的“源码确认”是本次读到的缺口；**不是已经有修复前红测**。新会话仍须在当前工作树上先补回归、看到正确原因的失败，再修根因。原 R/C 编号保留，不用新编号掩盖原验收未满足。

## 3. 完整问题台账

| ID | 对应原项 | 当前缺口/证据 | 选定处置与验收 |
|---|---|---|---|
| S01 | 兼容契约 | [契约脚本](<../../../scripts/check-contract.mjs#L34-L75>)、[CI](<../../../.github/workflows/ci.yml>)只支持一个目标；旧版没有 user-actions | 一个产物、精确双目标、统一 turnTail/InputDock；双环境验证同一 tarball SHA；不得只扩大 manifest |
| S02 | C2 | **已接线**（`src/boot.ts` → `client/index-source.ts` → `index-evidence.ts` → 面板，见实施进度表）；前轮漏查官方 index-inject 与配置同步，以为只能猜路径/manifest/projection | 按 §4 接插件自有 bootstrap + 官方 readBytes + 共用 decoder；owner/non-owner、零事件、取消/分页/预算/重连验收 |
| S03 | R6/R10 | [resend](<../../../src/client/index.tsx#L1768-L1823>)用 `files` 有无代表“已永久撤回”：读图失败前也可能带 files，纯文本已撤回后 prompt 错误却不带；prompt 抛错落入外层 catch 丢恢复 payload | 以显式阶段/已提交事实关联 payload，不能以图片数量推断；纯文本/多图、返回 error/抛错、撤回前/后、接受后的模型失败全覆盖 |
| S04 | R6 | [自动采用](<../../../src/client/index.tsx#L962-L973>)只比较两次“是否为空”；[adopt](<../../../src/client/index.tsx#L1982-L2000>)不查当前代次/phase/draftRev，setDraft 无返回值，反复 createDrafts 可产生无主附件 | 按 token + binding + phase + draftRev + attachments 做自动采用 CAS；等待期间输入后删除/提交也不得恢复自动覆盖资格；focus 后再次复核；附件只创建一次、可重试/释放 |
| S05 | R6/R9 | [begin](<../../../src/client/operations.ts#L160-L168>)清 pending；[面板](<../../../src/client/index.tsx#L975-L975>)只有 busy 时返回 null。恢复未采用时仍可开新动作并覆盖旧 payload；反馈无清除入口 | 一个完整会话级状态机；运行中有自然占位与对象摘要；未处理恢复内容禁止静默替换；取消/收起/放弃/采用语义不同；反馈可明确关闭，无 TTL |
| S06 | R10/R1 | 读图后 Client running 检查仍不能阻止 RPC 往返期间 Host 开始新轮；客户端 `prompt(...,'queue')`可能被实际排队 | 重生成移入既有 `/redo` 的内部模式，由 Host 在最终同步检查后直接 followup 原 durable 内容；不新增命令、不改 composer，不再让 Client prompt 决定队列语义，见 §5 |
| S07 | R3 | [TargetIdentity](<../../../src/restore.ts#L77-L98>)只记录 file/absent；[verifyIdentity](<../../../src/restore.ts#L283-L296>)忽略目标原身份。预检后同名新普通文件会被覆盖/删除 | plan 记录末级 dev/ino（及必要的变化依据）；现有文件先不截断地打开、fstat 对比，再通过同一句柄写；absent 用独占创建；删除重新绑定检查；无关文件不变，残余父链 TOCTOU 明示 |
| S08 | R4/副本安全 | [parser](<../../../src/record.ts#L584-L625>)仅要求 digest 非空、path 为 string；[readCopy](<../../../src/snapshot.ts#L222-L227>)不验证 SHA/size；坏 digest 可越界拼路径，坏副本可被假成功写回 | 共用严格 decoder：64 位 lowercase SHA-256、整数/cap、Host 绝对路径、重复/身份字段合法；唯一 readCopy 校验大小与 hash、常规文件、路径不逃出 objects；不缓存字节掩盖缺失 |
| S09 | R4 | [publish](<../../../src/record.ts#L491-L503>)对非空 capture 丢 tools；[range](<../../../src/record.ts#L808-L819>)只在空 entries 时消费 unknown。local+shell 同轮、非空迟到写、未观测轮可假 complete | 在同一 index 中记录捕获覆盖/未知理由，所有记录都参与完整性；工具执行与实际 intent 的归属同源，未覆盖写法明确 unknown/partial；混合 tool/exec-host/半轮加载/迟到写先红后绿 |
| S10 | R4/R5 | [markTurnUnobserved](<../../../src/record.ts#L423-L437>)在写队列外读，缺失时直接返回，可能早于 close 发布而丢降级或用旧记录覆盖新记录；whenRecorded 未必涵盖等待 capture 的 closing；capture 无 sealing | 发布/降级/回收共用 store+session 队列，closing 从开始就登记；缺失期间的降级在同一 capture 生命周期保留并随 index 提交；关闭后不能继续无归属捕获；无保护空窗、无死锁 |
| S11 | R1/R2/异常报告 | [runRetraction](<../../../src/index.ts#L993-L1008>)等全局 whenIdle，可等待无关用户/goal 轮；apply 取消在路径间抛错会丢已完成报告，request 未把 signal/所有权逐路径传入 | 以本操作实际 turn/end 或 dispose 收口；对自己的 ID 定向清理；每个 destructive path 前复核 signal/token/target；取消/I/O 异常回完整 partial report，不写 replacement、不许诺回滚 |
| S12 | R5/跨进程 | 现有 storeLocks 只在进程内；两个 Host 共用 root 仍可回收另一进程活跃副本 | 增加单 store 的进程生命周期独占写所有权，第二 Host 明确禁用 snapshot mutation，见 §6；不引 proper-lockfile/heartbeat/TTL；不实现分布式并发写 |
| S13 | R7/R8 | [MARKED_FLOWS](<../../../src/client/index.tsx#L655-L714>)不记录每个 claim 的 reader，第二 reader 不真正加入，最终 cleanup 可能释放错 reader；[发现 observer](<../../../src/client/index.tsx#L765-L786>)每协调器一只且依赖 revision，仍扫 document | 每 claim 与实际 readers 配对释放；每 conversation root 共享一只发现 observer，每 flow 一只行级 observer；在本 wrapper 内增量发现，不 document/body 轮询；reader 更换/多实例/StrictMode/重建/迟到行归零 |
| S14 | W0/W5/W6 | 真实加载、真实 Slots/Renderer/SessionInput、Node 24/CI、POSIX、语言 fallback、像素/Lexical/真机均缺完整证据 | 按 §8 分层；先实装 fs 与 inject→fiber active；用发行 package 真实 UI registry/renderer/composer，model 仅离线 adapter；像素与真机单列授权，不以 jsdom冒充 |
| S15 | 性能/减耦合 | 两主入口与 record 大幅增长；每轮全 store sweep、序列化 I/O、重复 DOM发现/解码；旧脚本有 checkout 还原提示 | 按 §7拆真实职责、移除死路径/误导注释与双重 unknown；保留安全检查；基准后减少重复 I/O/observer成本；pin 使用隔离路径，根锁文件不来回覆盖 |
| S16 | 文档/证据 | 前轮曾有“全部修复”“wiring真实激活”“C2只能等上游”及no events/no queue绝对表述；本次已纠正入口与证据层级，但源码实施后还须同步真实状态 | 本次文档整理完成不等于产品验收通过；N7按本台账回写历史/现状/双目标真实证据，逐条可追溯，不迁implemented、不发布未通过产物 |

## 4. C2 的精确设计

### 4.1 唯一的根路径发现方式

Host 在现有 `storeConfig`之后注册官方 `'webserver/index-inject'`；向本插件命名空间添加 `{ kind:'global', name:'__DSH_REDO_BOOT__', value: ... }`。只使用该事件与数据类型的 type import。

拟新增的**插件自有启动数据**（不是上游新 API）：

```ts
interface RedoBootInfo {
  schema: 1
  snapshotRoot: string | null
  pathSeparator: '/' | '\\'
}
```

- `snapshotRoot`直接取现有 store 的实际 root；owner peer 才得到路径，non-owner/null service 得 null；不包含凭据、完整 profile 配置、内容、索引或另一份事实摘要。
- 使用官方 `kind:'global'`行的 JSON/`<`转义，不手拼内联 script、不篡改 `__DSH_BOOT__`。
- owner 页面本就能走文件 Remote；这不是插件间秘密隔离。boot 根不是执行授权，后面的每次文件读仍经过 Session ACL。
- 两版都有同形注入。新版配置同步只认带 metadata/toJSON 的顶层 volatile，Volatile 没有公开 set；旧版没有 client-config 包。**不为 C2伪造 schemastery/私有 symbol，也不同时保留第二发现路径。**
- 初次加载插件后要刷新页面才能取得该启动数据。断连/连接代次替换、plugin/root配置更换时，撤销本页 query 的可信结果，提示刷新获取新数据；不拿 `$host.home`拼 `.dsh`，不持有过期数据继续发文件请求。

### 4.2 同一 index，共同解码

抽出纯 index schema、相对地址构造和范围完整性 reducer，Host 文件读取与 Client 的 `workspaceFiles.readBytes(sessionId,path,options,signal)`共用。不是把 Node 的 `planRestore`复制到浏览器。

Client 只读指定 session 的 boundary 与真实 turn 范围内的 index，不 list DSH_HOME，不读目标工作文件或全部副本。每条 RPC 都携带当前 Session ID；权限失败返回 unknown，不换成 owner-only `/api/file`旁路。

只读结果区分：

| 索引证据态 | 含义/文案 |
|---|---|
| available | 全范围可证明完整且有本地前态候选、无索引中已知限制；“有 N 个文件快照，执行前仍将核验路径与副本” |
| partial | 有已知候选，但存在回收/缺口/损坏/掩码/exec-host/未覆盖修改；不可说“能完整恢复” |
| no-snapshot | 成功读完相关记录但没有本地可用前态；附“纯文本未改”或“跑过工具无捕获”等不同原因，后者不等于没改 |
| unknown | 根/权限/绑定/范围/未发布/读预算/分页一致性不足，无足够正向证据；保留尝试恢复入口 |

保留底层 integrity、限制理由和候选数量，不能把 available 当作 Host plan 的授权。执行仍调用唯一严格预检；副本缺失、hash损坏、父 junction、权限变化在 Host 拒绝。

### 4.3 每次打开确认，一次有界事务

- 开确认即显示对象、loading/unknown；只启动一个 query token + AbortController，不逐气泡查询、不循环 polling、不用 changes watcher/TTL/localStorage。
- targetTurn、throughTurn 从真实边界取得，不能用 `targetTurn + laterTurns`代替；后者只数可见轮。
- 默认预算：最多 128 个 index、每 index 1 MiB、总内容 8 MiB、并发最多 4、本次 query deadline 8 秒。它们是可调整的**读预算**，不是快照过期 TTL；Host 文件窗口上限更小时应正常处理，不能假定永远 2 MiB。
- 单行 JSON 用 byte window 读到 EOF，逐页核对 offset/version/bytes；超限/截断/页间变化返回 unknown。boundary 前后核对；改变则整次 query 作废，不无限自动重试。
- 每个 await 后比较 query token、pending action、binding、连接代次、root 与 range；cancel/reopen/导航/dispose 的迟到结果不得盖新确认。
- 仍由事件窗口给“改过文件”的正向证据，C2给“快照索引”的独立证据，二者不互相冒充。

## 5. 一个操作链：Host 控制重生成，Client 承接恢复

### 5.1 重生成不再靠 Client 的 queue prompt 兜底

在已有 `/redo` 内增加内部模式（拟定 `retry`、`retry-files`）；保留原有 plain、files、restore 参数。不注册新命令，不新增斜杠菜单项，不手写 RPC。

- Client 按 durable messageId取得对象并预读完整图片，保留本操作 payload；一次点击仍是一键，确认条件不增加无意义步骤。
- Host 用同一 agent token持有从预检到提交/结算的全过程，从自己的会话事件取得原文/完整 image refs，铸新消息 ID；不改原事件、不夹 prompt 标志、不 monkeypatch composer。
- 对话-only retry使用真实用户内容驱动一轮，在 loop已打开 step的同一 request钩子替换旧区间，然后正常接纳新用户消息；预期一次模型请求。
- retry-files先走现有严格预检/应用/撤回（零模型请求），等**本次**撤回 turn关闭，重验 token/target replacement/idle/两队列，再在没有 await 的最终同步检查→followup间提交原内容。若普通用户/goal先占位，拒绝重发并保留它们，不把 retry塞到后面。
- 文件严格恢复仍只有一处实现，不把 files标志放回 prompt requestId。
- 内部模式的 command卡隐藏/计数规则与普通 redo共用；官方命令执行会写 lifecycle卡，**零事件只适用于预检/能力查询以及 restore算法本身，不适用于 command transport**。
- command结果区分“未撤回拒绝”“已撤回未接纳新消息”“已接纳”；accepted不表示模型生成完成。未知网络结算不自动重发，给状态不确定反馈并保留 payload。

这解决 Client本地 running检查与 Host实际接纳之间的空窗，同时删除 Client base64/wire/手铸 branded prompt ID路径；不增加版本分支。新旧真实 loop均验证用户队列保留与 Adapter次数。

### 5.2 恢复采用的唯一入口

一个会话级操作对象带不可复制 token、对象 ID、原 binding/连接代次、确认范围、原文+全部已读图片、明确提交阶段、草稿快照与附件归属。不要再以 `files?.length`表示是否已撤回。

- 永久提交前：读图失败/取消不写草稿、不声称已撤回；永久提交后：error/throw/导航/座位卸载都保留全部原文/图片，直到明确采用/放弃。
- 自动采用资格为确认时的 binding、`phase==='plain'`、`draftRev`、draft与attachmentIds的 CAS；期间任何草稿编辑/提交、phase或代次改变都永久撤销本操作的自动覆盖资格，即使输入框后来再次为空。
- 采用顺序仍为 **focus → 重新核对 live草稿 → setDraft → 核对写入结果 → attachments**。setDraft为 void，不能据返回值假定接纳；无 live面或冻结时保留 payload，不能默默宣布成功。
- 附件只创建一次，拒绝时保存可重用 IDs和原 bytes，重试不重复上传；放弃/失败释放本操作自己创建但未采用的草稿附件，不清用户附件。
- 未处理的恢复 payload不可被下一次动作覆盖；给“先采用或放弃”的可见入口。运行期间、恢复待处理、反馈均有块级占位；Escape在提交前可取消读/query，提交后仅收起展示，不伪称回滚。
- 导航/rematerialize可再从存活面显示该 Session的 payload，但不自动写入新代草稿。强制刷新/进程崩溃下不增加持久恢复账本：优先采用宿主原生草稿持久化，仍未采用的 payload给离页提示并明确易失边界。

## 6. 文件与持久化安全的收口边界

### 6.1 同一 index表达覆盖，不凭有 entries就完整

修复 S08–S10时共同 decoder是格式权威。索引可以增加捕获覆盖/未观测/未覆盖修改的字段，但不是另建账本；所有 records（空/非空）都消费这些事实。旧缺字段仍读，不能补猜完整。纯文本无工具、全程观测才可证明未改；混合 file-tool/shell、exec-host、半轮加载、迟到写必须明确 partial/unknown。

tool actor在 pre-execute按实际 Session/turn绑定，不能因迟到时开了下一轮而把旧执行改算到新轮。拿不到归属即unknown，不能猜。restore自己的文件写入暂保留明确unknown边界；若要提升后续可恢复性，只能通过既有 TurnCapture捕获本次写前态并发布同一 index，不能建第二套恢复账本或跳过物理上仍有影响的已隐藏轮。

closing task在第一条 await之前登记到 store/session写队列；发布、迟到降级与回收在同一串行边界内读改写，不能先读旧记录再排写。capture sealing防止提交后新增项无索引；关闭失败释放保护并报错，不能把失败改成成功空记录。

### 6.2 进程生命周期写所有权

选定单 store单 writer的 fail-closed策略，不实现跨进程并发写：

- Host激活先用独占创建取得 root内的 writer lock，持有随机token/进程身份；取得前不捕获、不sweep、不restore写盘。
- 第二 Host仍可用对话动作，但snapshot mutation明确 unavailable，不让它删除活跃副本；只读查询不产生写锁。
- 已有进程内序列锁继续服务该 writer的多个 Session。释放须比较自己的 token且等待 open/closing写任务收敛；不能删别人的锁。
- 崩溃残留锁不自动按时间回收，不引 heartbeat/TTL/proper-lockfile。仅提供仓库维护脚本的显式 status/unlock（不是 DSH命令），核实owner退出、打印精确锁路径与token、人工确认后移除；PID复用/权限不明时拒绝。
- OS/网络文件系统不能提供可靠独占语义时snapshot mutation禁用；不默默降成竞争写。

这是对“跨进程未实施”的可实现收口：保证不同进程不会同时写该 store，不宣称支持分布式多 writer。

### 6.3 完整性、句柄与失败报告

- copy的digest必须是合法 SHA-256地址；readCopy验证真实size/hash并限制读取量。对象/索引/boundary写入用同目录临时文件→必要的 flush/sync→原子发布，失败清理自己的临时文件；旧 EEXIST不能掩盖坏对象。
- 预检末级 identity与父链绑定；现有文件不先truncate，用打开后的fstat比对后再写入/截断；新建用独占方式，shared新增父目录由本操作登记；所有句柄finally关闭。
- 删除仍须复核末级和父链；Node没有完整openat/unlinkat跨平台目录绑定，不能许诺对恶意并发父目录换点绝对安全。严格模式对已发现变化拒绝，不为绝对保证偷偷加 native addon/高成本安装。
- apply接收本次signal/所有权复验；取消与I/O失败返回已完成/未完成/失败的完整report，不仅throw一句文字。严格档不写replacement，但运行期失败可能已有部分文件改变，文案必须如实说，**不许诺多文件原子回滚**。
- 自己的对象/索引 durability可实现并验证；宿主会话日志fsync/文件+日志跨介质原子提交不由插件掌控，保留明确边界，不把whenIdle当fsync。
- unreadable surviving index不能被sweep静默当“零引用”删除全部副本：该次跳过对象回收并上报，待修复索引后再正常收集；不减少日常健康store清理频率。

## 7. 性能与结构优化

先保存当前工作树的窄场景操作计数，再改；历史HEAD `0.6.2`仅作辅助对照，不能覆盖当前实现。

- Host拆真实职责：操作协调/命令、loop接管、capture生命周期、索引I/O与纯格式、恢复预检/应用；各事实一个归属。Client拆会话feeds/公共turn动作/操作与恢复/可见性/C2读取，不建立通用框架、第二store或多套状态机。
- 去掉专有user-actions类型/注册、Client prompt/wire/base64、失效Map/死状态与误导注释；精确service faces与分离Host/Client TS program解决合并类型，不用双重unknown/any压诊断。
- 同一 index query只解码一次；可复用本操作的immutable结果，不能用永久cache/TTL冒充新事实。必要重复读以安全复验为准。
- 每 wrapper一只发现observer，每flow一只候选observer；与revision无关地retain，revision只refresh；新增/移除子树增量处理，不全document反复扫。
- store sweep先量I/O与锁持有时间；健康路径保留加载+每轮关闭清理，合并已排队且尚未执行的重复sweep请求时必须让每个调用者等同一结果并在锁内取最新保护集，不能改变保留规则或默默减少清理覆盖。
- 基准形状：1/100/1000轮、1/100/1000路径、共享/独立digest、多Session open/closing、8个UI协调器、100次无关流式publication、窄确认/长错误、C2最大预算。先小规模，压力测试属高成本时另确认。
- 目标：stable窗口无重复unwrap、无关文本增量0 full-flow扫描、每flow observer=1、每wrapper discovery=1、全部卸载资源=0；C2闭合一笔事务后0后台轮询；同 tarball的安全修复前后不增加模型调用。wall-clock/P50/P95/RSS记录环境和样本，不在未测前写百分比承诺。

## 8. 实施顺序、验证与退出条件

| Wave | 动作与范围 | 出口/失败处置 |
|---|---|---|
| N0 | 保护工作树；核实双发行API/依赖图；建立真实必需inject激活与旧/新test harness；确定共同TS/公共座位 | 两版的服务图与缺包原因清楚；历史233项标为基线；不能以apply直调认作加载完成 |
| N1 | S08–S10：纯格式/coverage、封口、发布/降级/回收序列、closing与损坏副本安全 | 实盘混合工具/非空unknown/迟到/损坏/并发先红后绿；两档报告与零预检写入成立 |
| N2 | S03–S06、S11：共用Host retry模式与单会话操作状态、恢复CAS、busy/反馈 | 纯文本/图片在永久提交前后error/throw不混淆，用户草稿与队列不损失；本次turn边界结算 |
| N3 | S07、S12：句柄末级身份与writer所有权/自己的durability | 普通文件替换/junction/absent删除无关字节不变；第二Host不写盘；取消回partial report；残差明示 |
| N4 | S02：官方bootstrap→session ACL readBytes→共用index证据 | 两版真实通道零session事件/模型/草稿；non-owner/读预算/断连/分页不误报；UI仍执行再预检 |
| N5 | S01、S13：统一turnTail/InputDock、配对reader/单observer、精确双目标/一个产物 | 无专有槽依赖/版本检测/多发行线；多消息明确选目标；官方/第三方共存；同tarball SHA双加载 |
| N6 | S14–S15：自动化接线、Node24/跨平台、操作计数与窄基准、最终diff独立复审 | 没跑的单列；禁止删弱正确断言；发现新的高风险边界回对应Wave，不写“只差真机” |
| N7 | S16：文档/证据归档/新状态；若获准再真机 | 本台账逐项有状态+命令+退出码+代码/测试链接；无自动发布/commit；proposed门槛未满足不迁移 |

每 Wave列具体修改范围、回归命令与退出码；保留本会话之前已有改动。多个成员只在职责拆清后的不重叠文件并行，Host主入口和Client主入口不同时重写；integrator审最终diff并等待必需成员。

### 8.1 自动化的层级

1. 修复前失败：当前工作树先补可复现回归，不用先实现再变异代替全部红先证据；例行功能测试不做无价值revert仪式。
2. 窄测试：已有 [redo](<../../../test/redo.test.ts>)、[restore-flow](<../../../test/restore-flow.test.ts>)、[snapshot](<../../../test/snapshot.test.ts>)、[retention](<../../../test/retention.test.ts>)、[client attachments](<../../../test/client-attachments.test.mjs>)、[hidden rows](<../../../test/client-hidden-rows.test.mjs>)保持正确断言强度。
3. 真实Host：安装/挂载发行TestKit实际fs、commands、Session/Agent graph，以 `ctx.plugin(插件模块)`证fiber active；缺fs时fiber应pending而不出现命令。模型只离线Adapter；成功撤回0、plain retry1、retry-files撤回阶段0/接纳后1。
4. 真实Client：发行Slots/Renderer、SessionBinding/EventSource、Conversation和SessionInput接线；实际turnTail目标选择与官方/第三方内容共存，不仅人工DOM。fixture/故障边界可控，但不mock自己的registry/recovery。
5. 冷读：完整生产日志关系检查，不随手过滤未知/错误事件后声称整份日志可读。每轮append位置与sourceEventSeqs全覆盖；普通stop/goal/迟到行不被错藏。
6. 精确双环境：每个临时目录用各自DSH/Cordis/React及类型图，旧版不装不存在的session-store/client-config；不要在根node_modules/package-lock来回换版本。默认root开发目标仍为当前版。
7. 一次build/pack，两个环境加载**同一个**最终包，SHA一致；React来自各自shell、不内联。metafile核对无宿主包运行时输入与React实现；[check-build](<../../../scripts/check-build.mjs>)黑名单不能独自证明不内联。
8. CI：一个权威目标表给manifest contract/pin/矩阵消费；Node24、Windows+Linux两版本关键job；低成本源码全测仍保留。正式范围变动须用宿主实际semver求值（includePrerelease:true）接受两目标、拒绝未声明RC，不能只匹配字符串。

基本验证（2026-12-14 已执行，全部退出 0；`npm test` 321 项 / 320 通过 / 1 跳过）：

```sh
npm run typecheck
node --test --test-timeout=60000 "test/*.test.ts" "test/*.test.mjs"
npm run build
node scripts/check-contract.mjs
node scripts/check-build.mjs
```

旧版/新版隔离矩阵脚本与pack后真实接线命令由N0/N5按实际exports入库，不虚构一个尚不存在的脚本说已经可运行。

### 8.2 单独授权的真机与高成本动作

本阶段默认先完成源码与自动化。首次双环境依赖准备/Node24下载/完整产物接线预计15–40分钟（网络与native包可能增加），实际先报告精确动作、目录、预计时间/费用、还原与清理方式再确认；窄测试和普通仓库内修改不反复问开始。

真机另外确认后才运行两版隔离DSH_HOME/profile：不能升级正在用的Desktop、复制生产凭据/会话、改生产profile或启动替代当前GUI的server；dev插件必须链接当前工作树lib。只用非官方额度，端口/网关/模型以当次事实为准。

真机验收：统一轮末动作/多消息选择、文件三档与unknown、原文/图片回填、Lexical末尾光标/输入法、等待期间草稿提交、冻结附件、goal多轮、刷新/pagination/重进/迟到行；窄列、中英文、中文fallback、长不可断错误、200%缩放、键盘/触屏。没有真机就报“像素/Lexical/真机未验证”，不能把jsdom当它们的证据。

**2026-12-14 已按用户授权执行的覆盖**：两版隔离宿主都用同一 tarball 验证了 turnTail 动作与消息摘要、input.dock
确认 + C2 证据、原文回填 + 焦点/末尾光标、刷新后整轮仍隐藏、`check-sessions` 0 refused、撤回轮零
`request/header`，以及普通 `retry` / 带文件 `retry-files` 的 Host 单命令。**未覆盖**：像素级视觉、200% 缩放、
读屏、触屏、Lexical 输入法、窄列/长错误、中文 fallback、Node 24、POSIX；这些仍是 N6 的未验证项。

## 9. 明确不做、保留降级与交付口径

先保留原R/C的硬不变量：

- Session只append，不改原user事件；turn/step由loop打开，replacement只在已打开step内、当前消息尚未落盘时追加，sourceEventSeqs完整覆盖，受保护头节点不改。
- 撤回的私有哨兵不落盘、不进模型；成功撤回直接数Adapter为0新增调用。所有破坏性模式在第一个await前同步取得同一token，释放compare-and-delete，只按本次ID清项，不clear用户/goal/steering队列。
- pre-step/request保持waterfall协作：用户批次继续next，拒绝/取消与startsRequestSeries等正式decision字段不被强制enter覆盖。Global/agent scope与prepend注册顺序须在两版真实接线覆盖普通短路、下游throw及明确不支持的后置prepend组合；不能只加prepend就宣称任意插件顺序安全。
- 字典走seat提供的t，保留中文/英文/fallback；整轮、goal、撤回轮、命令卡与迟到行仍从正式eventSource推导，用户自己的停止轮不误藏。

本轮不是增加所有平台能力：

- 不做shell或非默认exec-host远端恢复；同机显式host也不伪装默认本地。可以撤回对话/重生成，文件不能完整恢复要说明。
- 不做多文件原子回滚、文件+会话日志跨介质事务、恶意并发父目录换点的native openat保证；自己的数据sync不等于宿主日志fsync。
- 不建TTL/localStorage/新数据库/持久恢复payload/重复快照账本；强制刷新仍未采用的易失内容须明确，不宣称崩溃零丢失。
- C2非owner/未获得bootstrap/断连/权限/读预算不足保留unknown与尝试恢复，**不等于默认owner路径全部不实施**。
- 不保证替换记录永远在已加载窗口；事件证据不足时不能猜0后续轮或无改动。按公开分页接口加载必要证据，无法取得则明确unknown，不建立隐藏账本。
- 不自动commit/tag/push/npm publish/改dist-tag/版本豁免；不修改上游、不安装上游完整依赖。

交付逐项列 S01–S16及原R1–R10/C1–C2的处理状态；修复前/后命令、退出码与失败原因；一个产物的双目标SHA/实际激活与真实UI范围；净删除与结构代价；版本集合；权限/TOCTOU/持久性/跨进程降级；Node24/CI/语言/像素/Lexical/真机未验证项。**2026-12-14 的双目标证据已齐备**（同一最终 tarball 在两版隔离宿主安装、加载并完成交互闭环），“产品支持两个版本”的交付条件成立；[决策笔记](<../../../.agents/notes/proposed/2026-12-13-single-plugin-dual-host-and-index-query.md>)仍留在 `proposed/`，是否迁移到 `implemented/` 由用户决定。

## 10. 源码取舍的主要依据

- 新版专有槽：[新 SlotMap user-actions](<D:/sudy/github/deepseek-harness/packages/client/ui-chat/src/client/contract/slots.ts#L524-L529>)；旧共同槽：[旧 turnTail](<D:/soft/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/contract/slots.ts#L488-L498>)与[旧完整 SlotMap](<D:/soft/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/contract/slots.ts#L429-L508>)。
- 共同块级面：[新 InputDock渲染](<D:/sudy/github/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx#L190-L203>)；[旧 InputDock声明](<D:/soft/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/contract/slots.ts#L301-L315>)。
- 启动数据：[新 index-inject事件](<D:/sudy/github/deepseek-harness/packages/host/webserver/src/index.ts#L81-L90>)、[官方global行/转义](<D:/sudy/github/deepseek-harness/packages/host/webserver/src/injections.ts#L15-L56>)；[旧同形global行](<D:/soft/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-host-webserver/src/injections.ts#L15-L56>)。
- 文件RPC：[read/readBytes/stat](<D:/sudy/github/deepseek-harness/packages/api/workspace-files/src/index.ts#L279-L339>)；[Session资源lookup](<D:/sudy/github/deepseek-harness/packages/api/workspace-files/src/index.ts#L248-L256>)；[Gateway权限](<D:/sudy/github/deepseek-harness/packages/api/gateway/src/index.ts#L779-L803>)。
- 排除配置setter/伪造schema：[Volatile只有get](<D:/sudy/github/deepseek-harness/vendor/cosmokit/src/volatile.ts#L8-L16>)、[同步schema门槛](<D:/sudy/github/deepseek-harness/packages/client/modules/src/config-sync.ts#L129-L151>)、[non-owner只得默认值](<D:/sudy/github/deepseek-harness/packages/client/modules/src/config-sync.ts#L84-L101>)。
- 草稿CAS依据：[InputState phase/draftRev](<D:/sudy/github/deepseek-harness/packages/client/ui-conversation/src/client/contract/input.ts#L319-L338>)；[setDraft为void](<D:/sudy/github/deepseek-harness/packages/client/ui-conversation/src/client/contract/input.ts#L185-L197>)。
