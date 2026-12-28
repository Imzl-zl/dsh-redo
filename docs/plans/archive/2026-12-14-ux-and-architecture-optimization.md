# dsh-redo：交互位置回归、文件快照状态闭环与模块化架构优化方案

> 历史归档。以下版本、任务与授权只适用于当时的工作。当前计划见 [2026-12-28-rewind-safety.md](../2026-12-28-rewind-safety.md)。

状态：**U0–U6 已全部落地并通过双依赖图（`0.3.0-rc.2` + 隔离 `0.2.2-rc.5`）及隔离 `0.3.0-rc.2` Web GUI 实机验证**。基线提交：`ad7f7707fc06be8315721edf61c9947bf7c25231`（插件 `0.7.1` → `0.8.0`，`engines.dsh = "0.2.2-rc.5 || 0.3.0-rc.1 || 0.3.0-rc.2"`）。

本方案源于 `0.7.1` 真实使用中暴露出的两类直接痛点，并顺带清偿前轮遗留的结构债（[双宿主计划 S15](<2026-12-13-single-plugin-dual-host.md>)）：

1. **按钮位置违背直觉**：`0.7.0` 为兼容没有 `user-actions` 槽的 `0.2.2-rc.5`，把按钮统一放到了整轮最底部的 `conversation.chat.turnTail`。在长回复或模型报错轮次中，按钮远离右侧用户气泡、落在反侧最底端，用户极难找到。
2. **只读/未改文件轮次诱导点「撤回并还原文件」并报错**：客户端确认面板完全忽略了 C2 索引证据的 `no-snapshot` / `partial` 态；同时 Host 把未发 `fs/observed` 的内置只读搜索工具（`glob`/`grep`）、失败的 `read` 以及被权限拒绝的工具全部记作 `opaqueTools`，导致“只读/搜索文件”甚至“`grep` + `edit`”的正常编辑轮都被严格预检拒绝，且向中文界面直接抛出一大段英文原文。

> **与历史方案的关系**：本方案在[单一插件双宿主计划](<2026-12-13-single-plugin-dual-host.md>)的所有安全不变量（S01–S14、append-only 日志、零运行时宿主依赖、单一 tarball、严格句柄/身份校验、单写者锁、C2 同源解码）之上演进，**明确修订其中两条设计取舍**（详见[决策提案](<../../../.agents/notes/proposed/2026-12-14-capability-slot-and-confirm-policy.md>)）：
> 1. 放开“两版宿主必须落在同一个视觉位置”的限制：改为**基于宿主官方 `slots.inject` 声明生命周期的能力驱动选位**——宿主声明了 `conversation.chat.user-actions`（`0.3.0-rc.1`）时按钮直接落在用户消息下方图标行，未声明（`0.2.2-rc.5` 或第三方自绘 `user` 节点）时自动退回 `conversation.chat.turnTail`。仍为**一个安装包、零版本探测、零 `try/catch` 垫片、零重复按钮**。
> 2. 修正“所有无 `fs` 活动执行一律不透明”的过宽口径：执行绑定从 `tools/pre-execute` 移到 `tools/execute`（`{ prepend: true }`），排除未执行即被拒绝的调用；并引入显式可配置、可置空关闭的 `config.readOnlyTools`（默认仅含 DSH 4 个已源码核实的只读文件工具 `read` / `read_image` / `glob` / `grep`）。

---

## 1. 根因台账（全部经源码核实）

| ID | 现象 / 缺陷 | 源码事实 | 根因性质 |
|---|---|---|---|
| **U-01** | `撤回` / `重新生成` 远离用户气泡，在长回复和报错轮最左下角难找 | `0.3.0-rc.1` 在 [MessageItem.tsx](<D:/sudy/github/deepseek-harness/packages/client/ui-chat/src/client/chat/MessageItem.tsx#L374-L386>) 提供 `conversation.chat.user-actions`（紧跟时间与复制图标后）；`0.2.2-rc.5` 无此槽，但两版的 [registry.ts](<D:/sudy/github/deepseek-harness/packages/client/ui-renderer/src/client/registry.ts#L228-L290>) 都有相同语义的 `slots.inject(key, cb)` | 架构取舍过紧：为追求视觉位置一致牺牲了主力宿主的首要入口 |
| **U-02** | 确认面板分散在 `RedoInlinePanel`（turnTail）与 `RedoOperationPanel`（input.dock）两处，且 `user-actions` 位于 28px 固定高图标行内无法内嵌块级确认卡 | [MessageIconActions.module.css](<D:/sudy/github/deepseek-harness/packages/client/ui-chat/src/client/chat/MessageIconActions.module.css#L5-L10>) 固定 `height: calc(28px + ...)`；[ConversationContent.tsx](<D:/sudy/github/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx#L190-L213>) 的 `.composerSeat` 粘底固定在视口底部，`conversation.input.dock` 在任意滚动位置都立即可见 | 展示职责分裂：需要一个统一的粘底确认/处理/恢复/反馈面 |
| **U-03** | 只读/搜索文件的轮次仍弹出红色「撤回并还原文件」和「仅还原文件」，点击必然报错 | [intervals.ts](<../../../src/client/intervals.ts#L334-L374>) 见任意 `tool/*` 即返回 `'unknown'`；[client/index.tsx](<../../../src/client/index.tsx#L1128-L1148>) 写死 `hasFileActions = fileChoice !== 'none'`，完全忽略 `evidence.state === 'no-snapshot'`、`partial` 以及 `swept`/`corrupt` | 缺少单一决策真值源：窗口粗证据与 C2 精确证据在 JSX 三元式里脱节 |
| **U-04** | 纯文本无工具轮打开确认时仍空跑一次 C2 RPC；有工具轮在 C2 返回前瞬闪「可能改动了文件」和红色文件按钮 | [client/index.tsx](<../../../src/client/index.tsx#L2260-L2305>) 无条件调用 `startEvidence`，`evidence === undefined` 时落入 `hasFileActions = true` | 状态机缺 `checking` 态与 `none` 短路 |
| **U-05** | 被拒绝/取消/guard 拦截的工具仍污染 `opaqueTools`；且前置权限监听器若短路返回 `{ kind: 'allow' }` 会跳过 `owners` 绑定导致漏捕获写入 | [src/index.ts](<../../../src/index.ts#L942-L967>) 在 `tools/pre-execute` 且未设 `{ prepend: true }` 时绑定执行记录；实际进入工具体前的公共事件是两版都有的 `tools/execute`（[events.ts](<D:/sudy/github/deepseek-harness/packages/core/tools/src/events.ts#L29>)） | 挂点选错阶段 + 缺少 `prepend` |
| **U-06** | `glob` / `grep`（`tool-fs-search`）以及报错提前退出的 `read` / `read_image` 不发 `fs/observed`，导致“只读/搜索轮”和“`grep` + `edit` 真实改文件轮”全被判为不透明、严格还原全部拒收 | [glob.ts](<D:/sudy/github/deepseek-harness/packages/fs/tool-fs-search/src/glob.ts#L1-L10>) 与 [grep.ts](<D:/sudy/github/deepseek-harness/packages/fs/tool-fs-search/src/grep.ts#L1-L12>) 固定只读 argv 调 ripgrep；[read.ts](<D:/sudy/github/deepseek-harness/packages/fs/tool-fs/src/read.ts#L161-L182>) 仅成功末尾发 `fs/observed` | 覆盖规则未区分已确认只读文件工具与通用不透明工具 |
| **U-07** | Host 拒绝文案是长英文原文，中文界面下用户难以快速看懂报错原因 | [src/index.ts](<../../../src/index.ts#L1012-L1057>) 直接返回英文 `redo: cannot prove a complete file snapshot range...`，客户端 [formatFailure](<../../../src/client/index.tsx#L1035-L1045>) 透传原文 | 缺协议级拒绝原因解析与本地化映射 |
| **U-08** | 两个主入口臃肿：`src/index.ts`（1836 行）与 `src/client/index.tsx`（2494 行）各混杂 4–5 类职责 | 历次 hardening 叠加在同一文件内，工具追踪、DOM 隐藏、Feed 订阅、确认策略、UI 组件全部耦合 | 模块边界未按真实职责切分（原 S15 未完成部分） |

---

## 2. 架构设计

设计原则：**每项事实一个归属、边界只因真实压力而建、不引入猜测或版本分支、不破坏已有全部安全不变量。**

### 2.1 模块拆分蓝图（真实职责驱动，不造通用框架）

#### Host 侧（`src/`）

| 模块 | 职责（单一事实源） | 变更性质 |
|---|---|---|
| `src/config.ts` | `Config`、`ResolvedConfig`、`DEFAULT_READ_ONLY_TOOLS`、`resolveConfig`（校验 `keepTurns`、`keepDays`、`maxFileBytes`、`readOnlyTools`） | **新增**（从 `src/index.ts` 抽出 + 增加 `readOnlyTools`） |
| `src/tool-tracker.ts` | `TurnExecutionTracker`：管理每会话 `openTurn` / `closedTurn` / `observedTurns` / `selfWrittenTurns` / `executionsByTurn` / `owners`；监听 `tools/execute`（`prepend: true`）、`fs/*-intent`（`prepend: true`）、`fs/observed`；应用 `readOnlyTools` 策略；在 `turn/end` 组装 `TurnCoverage` 并通知捕获/降级 | **新增**（从 `src/index.ts` 抽出并修 U-05 / U-06） |
| `src/rewind.ts` | `parseRedoCommand`、`refusalOf`、`rewind`、`retryMessageFor`、`isOnSurface`、`Operation` 生命周期与 `settleOnOwnTurn` / `staleReason` / `strictRefusal` / `describeSkips` | **新增**（从 `src/index.ts` 抽出） |
| `src/protocol.ts` | 既有常量与 `formatRestoreSummary` / `parseRestoreSummary` + **新增** `parseHostRefusal(text)` 结构化拒绝分类（供客户端本地化） | **扩展** |
| `src/index.ts` | 薄组合根：`name`、`inject`、`Config`、`apply(ctx, config)`（写者锁、`webserver/index-inject`、接线 `TurnExecutionTracker`、注册 `/redo` 命令、`agent/pre-step` / `agent/request` / `agent/disposed` / `session/event`）；继续再导出 `resolveConfig`、`Config` 以兼容现有测试 | **瘦身重构**（目标 ~350–450 行） |
| `src/boot.ts` / `index-format.ts` / `record.ts` / `restore.ts` / `snapshot.ts` / `writer-lock.ts` | 保持职责与硬不变量不变 | **不动** |

#### Client 侧（`src/client/`）

| 模块 | 职责（单一事实源） | 变更性质 |
|---|---|---|
| `src/client/confirm-policy.ts` | **纯模块**（零 React/DOM 依赖）：`resolveConfirmPolicy(pending, evidence)` 唯一确认决策真值表 + `localizeFailure(failure, t)`（消费 `parseHostRefusal` 映射中英文） | **新增**（彻底解决 U-03 / U-04 / U-07） |
| `src/client/chat-targets.ts` | **纯模块**：`turnTargets(snapshot, turn)`、`targetByMessageId(snapshot, messageId)`（带 `WeakMap<ChatSnapshot, ReadonlyMap<string, RedoTarget>>` O(1) 索引缓存）、`sameTarget`、`sameTargets`、`redoLayout`、`excerptText`、`draftFile` | **新增**（从 `index.tsx` 抽出 + O(1) 气泡定位） |
| `src/client/seat-arbitration.ts` | **极小纯状态模块**（~40 行）：`SeatPresence`（`subscribe` / `isActive` / `activate`），由 `ctx.slots.inject('conversation.chat.user-actions', ...)` 驱动，协调 `RedoUserActions` 与 `RedoTurnTail` 互斥 | **新增**（解决 U-01） |
| `src/client/visibility.ts` | DOM 行级隐藏与每 wrapper 单发现 observer（`TURN_MARKS` / `MARKED_FLOWS` / `DISCOVERIES` / `RedoVisibility`） | **新增**（从 `index.tsx` 抽出） |
| `src/client/feeds.ts` | 每会话 `BindingWatch`、`runningSource`、`rangeFeed`、`shadowedCommandKeys`、`hiddenTurns`、`windowEvents`、`warnUnassembled` | **新增**（从 `index.tsx` 抽出） |
| `src/client/styles.ts` | 插件样式表（`RedoUserActions` 28×28 原生图标按钮、`data-action-ongoing` 悬停保持、fallback `turnTail`、统一粘底 `RedoOperationPanel`） | **新增**（从 `index.tsx` 抽出并补齐 `user-actions` 样式） |
| `src/client/components.tsx` | `RedoUserActions`（主入口）、`RedoTurnTail`（fallback，当 `userActionsActive` 为真时返回 `null`）、`RedoOperationPanel`（唯一确认/处理/恢复/反馈面，含目标消息单行摘要）、`RedoFeedbackView`；删除重复的 `RedoInlinePanel` | **新增**（重构 UI 层） |
| `src/client/index.tsx` | 薄客户端组合根：`inject`、`description`、`apply(ctx)`（字典、样式、可选 `remote.workspaceFiles` fiber、操作执行与草稿 CAS、三处 `slots.inject` 接线）；导出 `RedoKey`、`RedoUserActions`、`RedoTurnTail`、`RedoOperationPanel`、`RedoVisibility` | **瘦身重构**（目标 ~450–550 行） |
| `src/client/command-cards.ts` / `command-run.ts` / `index-evidence.ts` / `index-source.ts` / `intervals.ts` / `operations.ts` | 保持职责不变（`locales.ts` 补充新文案键，`operations.ts` 保持现有状态机并按需精简不再使用的 `activeMessageId` 锚定分支） | **微调/不动** |

---

### 2.2 关键设计一：能力驱动双槽位选位（U-01 / U-02）

#### 机制

两版宿主（`0.2.2-rc.5` 与 `0.3.0-rc.1`）的 `SlotRegistry.inject(key, callback)`（[registry.ts](<D:/sudy/github/deepseek-harness/packages/client/ui-renderer/src/client/registry.ts#L228-L290>)）实现完全一致：
- 若目标槽已声明，`callback` 同步执行并返回 disposer；
- 若目标槽后来被声明，`callback` 在声明提交后立即执行；
- 若目标槽声明坍塌（例如替换或卸载了 `user` 渲染器）或本插件卸载，disposer 自动执行；
- 若目标槽**从未声明**（`0.2.2-rc.5` 上 `conversation.chat.user-actions` 不存在），仅静默等待，不抛错、不阻断 fiber、不需版本探测或 `try/catch`。

因此，选位逻辑完全由宿主声明生命周期驱动：

```mermaid
flowchart LR
  A["ctx.slots.inject('conversation.chat.user-actions')"] -->|"0.3.0-rc.1 已声明"| B["注册 RedoUserActions<br/>seatPresence.activate() → true"]
  A -->|"0.2.2-rc.5 或无此槽"| C["不触发回调<br/>seatPresence 保持 false"]
  B --> D["RedoTurnTail 订阅 seatPresence<br/>返回 null（零重复按钮）"]
  C --> E["RedoTurnTail 渲染兜底动作行"]
```

#### 双宿主 TypeScript 类型边界（零 `any`、零双重 `unknown`）

- `0.2.2-rc.5` 的 `@deepseek-ai/dsh-client-ui-chat` 不合并 `'conversation.chat.user-actions'` 到 `SlotMap`；`0.3.0-rc.1` 的 `ui-chat` 合并为 `{ kind: 'list'; scope: 'session'; owner: UserActionOwnerProps }`，其中 `UserActionOwnerProps = { messageId: MessageId }`（`MessageId` 在两版 `@deepseek-ai/dsh-llm/types` 中都存在）。
- 为避免修改全局 `SlotMap` 在两版间产生声明合并冲突（TS 要求同名接口属性类型严格全等），在 `src/client/seat-arbitration.ts` 中只定义一个窄的本地注册接口 `OptionalUserActionsSlots`（仅暴露 `inject('conversation.chat.user-actions', ...)` 与 `register({ name: 'conversation.chat.user-actions', id, locale, inject }, component)`），组件 props 由公共 `PropsRuntime<'conversation.chat.turnTail'>` 派生会话标准 props（`t`、`useChat`、`useInput`、`sessionId`）再并上 `{ readonly messageId: MessageId }` 与 `InjectFace<RedoActionInjected>`。
- 实施时必须在 **`0.3.0-rc.1` 和 `0.2.2-rc.5` 两套类型图**上都跑通 `npm run typecheck`。

#### `RedoUserActions` 视觉与交互规格（对齐 DSH 原生）

1. **落位**：直接渲染在官方 `MessageIconActions` 的 `{extraActions}` 位置，即用户气泡下方 `18:27 [复制]` 紧右侧（[MessageIconActions.tsx](<D:/sudy/github/deepseek-harness/packages/client/ui-chat/src/client/chat/MessageIconActions.tsx#L58-L66>)；`SlotOutlet` 包装层自带 `display: contents`，直接参与父级 `.actions` 的 `display: flex; gap: 8px` 布局）。
2. **按钮内容与顺序**：两个原生尺寸图标按钮（`width/height: calc(28px + var(--dsh-content-font-delta, 0px))`，SVG `15px + delta`，悬停态复用 `--dsw-alias-interactive-bg-hover` / `--dsw-alias-label-secondary`）：
   - `↻`（`aria-label="重新生成"`，`title` 随状态显示提示）
   - `↶`（`aria-label="撤回"`，`title` 随状态显示提示）
   - 两个都放用户消息下方，原因是**模型报错/无回复轮次没有 `assistant-actions` 槽**（如截图中的 HTTP 500 轮），放这里保证正常轮和失败轮都能原地撤回与重试。
3. **不可用状态与悬停提示**：遵循 DSH 原生做法（[MessageIconActions.tsx](<D:/sudy/github/deepseek-harness/packages/client/ui-chat/src/client/chat/MessageIconActions.tsx#L68-L77>)），使用 `aria-disabled` + `data-unavailable` + `onClick` 守卫（或同时保留现有测试契约——实施前核对 `test/client-hidden-rows.test.mjs` 的断言），确保悬停仍可看到 `title` 说明原因（如“正在生成，请先停止”“暂不支持带文件附件的消息”）。
4. **悬停隐藏行保持可见**：官方对历史用户行在 `@media (hover: hover)` 下默认 `opacity: 0`（[MessageIconActions.module.css](<D:/sudy/github/deepseek-harness/packages/client/ui-chat/src/client/chat/MessageIconActions.module.css#L42-L67>)）。当某条消息处于 `expanded`（确认打开）或 `busy`（正在执行）时，给按钮打 `data-action-ongoing="true"`，并补一条 CSS 规则让包含 `[data-action-ongoing]` 的用户行 `.actions` 保持 `opacity: 1`，用户确认时按钮不会突然消失。
5. **O(1) 节点查找与零无关重渲染**：`targetByMessageId(snapshot, messageId)` 通过 `WeakMap<ChatSnapshot, ReadonlyMap<string, RedoTarget>>` 对同一不可变 `ChatSnapshot` 只建表一次，每个 `RedoUserActions` 实例 O(1) 读取，配合 `sameTarget` 比较函数，助手流式输出期间用户气泡 **0 次重渲染**。

#### 统一确认面（`RedoOperationPanel` in `conversation.input.dock`）

- 删除 `0.7.1` 引入的第二套面板 `RedoInlinePanel`，确认、运行中占位、撤回恢复与错误/结果反馈全部归口到 `conversation.input.dock` 中的 `RedoOperationPanel`：
  - `ConversationContent.tsx` 的 `.composerSeat` 粘底在视口底部，无论用户在多长对话的哪一屏点击气泡下的「撤回」，确认卡**必然立即可见**，绝不会被两屏长的助手回复挤出视口；
  - 确认卡顶部带**单行引用摘要**（`excerptText(pending.text, ...)`，截断至 120 字符并附 `title`），明确标出当前操作的是哪条消息；
  - 撤回完成后原文自动回填至下方 8px 处的输入框并聚焦末尾光标，视线从消息 → 确认卡 → 输入框是一条自然动线；
  - 打开确认时 `panel.current?.focus({ preventScroll: true })`，按 `Escape` 取消并中止 C2 查询，**不滚屏**。

---

### 2.3 关键设计二：Host 工具观测与覆盖规则（U-05 / U-06）

#### 1) 挂点从 `tools/pre-execute` 迁至 `tools/execute`（`{ prepend: true }`）

在 DSH 管道（[pipeline.ts](<D:/sudy/github/deepseek-harness/packages/core/tools/src/pipeline.ts#L305-L407>)）中：
- `tools/pre-execute` → 审批 → `checkGuards` → 取消复核 → **`tools/execute`** → `tool.execute()`。
- 只有真正获准执行的调用才会到达 `tools/execute`，且传入的 `exec` 是同一对象身份（`WeakMap<object, ExecutionRecord>` 与 `fs/*-intent` / `fs/observed` 的 `actor` 严格匹配）。
- 改为 `ctx.on('tools/execute', async (exec, next) => { ... return next() }, { prepend: true })`：
  - 被用户拒绝、被权限/guard 拦截、或在审批期间取消的工具调用**不再进入 `executionsByTurn`**，不再污染 `coverage.opaqueTools`；
  - `{ prepend: true }` 确保在超时/重试包装器之前完成绑定，不会因前置 `pre-execute` 短路而丢失文件写入捕获。

#### 2) 显式、可配置的只读工具白名单 `config.readOnlyTools`

```ts
export const DEFAULT_READ_ONLY_TOOLS: readonly string[] = [
  'read',
  'read_image',
  'glob',
  'grep',
]
```

- **归属规则**：在 `TurnExecutionTracker` 创建 `ExecutionRecord` 时：
  - 若 `readOnlyTools.has(record.name)`，初始 `visible = true`（表示该工具不会绕过 `ctx.fs` 写入磁盘，因此即便未发出 `fs/observed`——例如 `glob`/`grep` 走只读 ripgrep，或 `read`/`read_image` 因目录/二进制/参数错误提前失败——也不记入 `opaqueTools`）。
  - **其余一切工具保持 fail-closed**：`bash` / `pwsh` / `run_code` / `subagent` / MCP / 网络 / 未知第三方工具仍必须通过 `fs/*-intent` 或 `fs/observed` 证明，否则记入 `opaqueTools`；`str_replace_editor` 因兼具读写命令，**不进**默认白名单（其 `view` 已自行发 `fs/observed`，写命令发 `fs/*-intent`）。
- **显式可关**：用户可在 `cordis.patch.yml` 的 `redo` 配置中显式设 `readOnlyTools: []` 彻底关闭按名豁免（退回纯事件观测），或按需增减自家已知只读工具。`resolveConfig` 校验每项为非空字符串、去重、数量上限 128，非法值直接抛 `TypeError`。
- **实际收益**：
  - “只读/搜索文件”轮次：`entries: []` + `opaqueTools: []` → `integrity: 'complete'` → C2 判定 `no-snapshot (plain)` → UI 干净收起文件按钮，零误导、零报错。
  - “`glob`/`grep` 查文件 + `edit`/`write` 改文件”轮次：`entries: [...]` + `opaqueTools: []` → `integrity: 'complete'` → C2 判定 `available` → 严格「撤回并还原文件」正常通过！

---

### 2.4 关键设计三：客户端唯一确认决策表（U-03 / U-04）

在 `src/client/confirm-policy.ts` 中定义唯一纯函数：

```ts
export type ConfirmFileMode =
  | 'none'          // 事件窗口已证明无任何工具运行（跳过 C2 查询）
  | 'checking'      // C2 查询进行中
  | 'available'     // 完整范围且有本地前态快照（candidates > 0）
  | 'clean'         // C2 读完索引并证明 0 文件改动（no-snapshot / plain）
  | 'partial'       // 有已捕获文件（candidates > 0）但范围不完整（仅允许宽松“仅还原已捕获文件”）
  | 'unrestorable'  // 已确认无可用快照（tools-without-capture / swept / corrupt，且 candidates === 0）
  | 'unknown'       // C2 不可用或读失败（无 boot / 非 owner / ACL / 超预算 / 缺索引）

export interface ConfirmPolicy {
  readonly mode: ConfirmFileMode
  /** 是否显示严格联动按钮（撤回并还原文件 / 重新生成并还原文件） */
  readonly allowStrictRestore: boolean
  /** 是否显示宽松“仅还原文件”按钮 */
  readonly allowLooseRestore: boolean
  /** 面板中显示的唯一文件状态提示键与参数 */
  readonly note: { readonly key: RedoKey; readonly params?: Record<string, unknown> } | undefined
}
```

#### 完整真值表（7 态全覆盖，无死胡同按钮）

| # | 输入：`fileChanges` | 输入：`evidence` | 输出 `mode` | `allowStrictRestore` | `allowLooseRestore` | 面板展示按钮与提示 |
|---|---|---|---|---|---|---|
| 1 | `'none'` | 任意（**不发起 C2**） | `'none'` | `false` | `false` | 紧凑单行：`撤回`（或 `重新生成`）+ `取消`；无文件提示 |
| 2 | `'changed' \| 'unknown'` | `undefined`（查询中） | `'checking'` | `false` | `false` | 提示 `正在检查文件快照…`；对话动作（`撤回`/`重新生成`）与 `取消` 立刻可用，**不闪现红色文件按钮** |
| 3 | 非 `'none'` | `state: 'available'` | `'available'` | `true` | `true` | 提示 `可还原 {count} 个文件（提交时仍会校验，不含终端改动）`；按钮：`撤回并还原文件` + `仅撤回对话` + `仅还原文件` + `取消` |
| 4 | 非 `'none'` | `state: 'no-snapshot'`, `reason: 'plain'` | `'clean'` | `false` | `false` | 紧凑单行：`撤回`（或 `重新生成`）+ `取消`；可选轻提示 `未改动文件`（零文件按钮） |
| 5 | 非 `'none'` | `state: 'no-snapshot'`, `reason: 'tools-without-capture'` | `'unrestorable'` | `false` | `false` | 提示 `无可用文件快照（终端或未跟踪工具的改动无法自动还原）`；按钮：**仅 `撤回`（或 `重新生成`）+ `取消`** |
| 6 | 非 `'none'` | `state: 'partial'` | `'partial'` | `false` | `true` | 提示 `仅有 {count} 个文件的部分快照（范围不完整），无法联动撤回`；按钮：**`仅撤回对话` + `仅还原已捕获文件` + `取消`**（不给必然失败的严格联动按钮） |
| 7a | 非 `'none'` | `state: 'unknown'`, `integrity.kind === 'swept'` | `'unrestorable'` | `false` | `false` | 提示 `早期文件快照已过期清理，无法自动还原`；按钮：**仅 `撤回` + `取消`** |
| 7b | 非 `'none'` | `state: 'unknown'`, `integrity.kind === 'corrupt'` | `'unrestorable'` | `false` | `false` | 提示 `文件快照索引异常，无法自动还原`；按钮：**仅 `撤回` + `取消`** |
| 7c | 非 `'none'` | `state: 'unknown'`（其他读失败/无 boot/ACL/预算） | `'unknown'` | `true` | `true` | 提示 `快照待提交时校验（不含终端改动）`；保留 3 个操作按钮 + `取消` |

**不变量**：
- 当 `action.fileChanges === 'none'` 时，`openAction` **不调用 `startEvidence`**（零磁盘/Remote 读开销）。
- 一键免确认 `重新生成` 仍只对 `laterTurns === 0 && fileChanges === 'none'` 触发（无需等待异步 C2）。
- 即使 `mode === 'available'`，执行仍走 Host 唯一严格 `planRange` + `strictRefusal`；C2 仍是索引证据而非授权。

---

### 2.5 关键设计四：Host 拒绝原因结构化本地化（U-07）

Host 的 `CommandResult.text` 保持可读英文（不破坏现有 Host 测试、CLI 输出与日志检索），在两端共享的 `src/protocol.ts` 中新增纯解析函数 `parseHostRefusal(text: string): HostRefusal | undefined`，精确匹配本插件发出的拒绝格式：

- `incomplete-range`：`cannot prove a complete file snapshot range for turn <N> (<detail>)`（并进一步提取 `opaque-tool` 的工具名、`late-writes`、`unobserved`、`self-restored`、`pre-coverage`）
- `no-snapshots`：`turn <N> has no file snapshots`
- `swept`：`the file snapshots for turn <N> were reclaimed by retention`
- `corrupt`：`the file snapshots for turn <N> are unreadable`
- `partial-skip`：`cannot restore <X> of <Y> files (<detail>)`
- `store-readonly`：`the snapshot store is owned by another Host process` / `cannot be made exclusive` / `file snapshots are unavailable`
- `busy-or-raced`：`another redo operation is already running` / `still answering` / `already queued` / `queued steering` / `a new message was sent first` / `another turn started`
- `retry-not-admitted`：复用现有 `RETRY_NOT_ADMITTED`

客户端 `localizeFailure(failure, t)` 优先通过 `parseHostRefusal(failure.message)` 渲染简洁的中文/英文文案（由 `locales.ts` 的 `zh` / `en` 类型锁死）；未匹配的未知错误原样透传 `failure.message`，绝不吞掉诊断信息。

---

## 3. 分波实施与验证计划（U0–U6）

每波都遵循**先写红测 → 确认因正确原因失败 → 实施根因改动 → 转绿 → 变异核验**；普通仓库内修改与窄测试无需停顿确认，高成本动作（首次安装隔离旧图依赖、真机 GUI、发版）遵循第 4 节授权边界。

| Wave | 范围与目标文件 | 红先回归与验收门槛 |
|---|---|---|
| **U0** | 基线体检（只读运行） | 跑 `npm run typecheck`、`npm test`、`npm run build`、`node scripts/check-contract.mjs`、`node scripts/check-build.mjs`，记录当前测试数、入口行数与操作计数基线 |
| **U1** | Host 工具追踪重构：`src/config.ts`、`src/tool-tracker.ts`、`src/index.ts` | 新增/更新 `test/wiring.test.ts`、`test/real-loop.test.ts`、`test/retention.test.ts`：<br>1. `tools/pre-execute` 被拒/取消的工具不进 `opaqueTools`；<br>2. 前置 `tools/pre-execute` 短路放行时 `tools/execute (prepend)` 仍捕获文件写入；<br>3. `glob`/`grep` 单独跑或与 `edit` 混跑得 `integrity: 'complete'` 且严格恢复成功；<br>4. 报错的 `read`/`read_image` 不污染 `opaqueTools`；<br>5. `bash`/未知工具仍进 `opaqueTools` 并被严格模式拒绝；<br>6. `config.readOnlyTools: []` 关闭豁免（`glob` 重新变不透明）+ 非法配置抛 `TypeError` |
| **U2** | 唯一确认决策表与错误本地化：`src/client/confirm-policy.ts`、`src/protocol.ts`、`src/client/locales.ts` | 新增 `test/confirm-policy.test.ts`（覆盖全部 7+2 态真值表与中英拒绝映射）；`test/client-hidden-rows.test.mjs` 验证 `no-snapshot (plain / tools-without-capture)`、`partial`、`swept`、`corrupt`、`checking` 的实际渲染按钮与文案，以及 `fileChanges === 'none'` 时 **0 次** C2 `readBytes` 调用 |
| **U3** | 能力驱动 `user-actions` 主入口 + `turnTail` 自动兜底 + 统一 `input.dock` 面板：`src/client/seat-arbitration.ts`、`src/client/chat-targets.ts`、`src/client/components.tsx`、`src/client/styles.ts`、`src/client/index.tsx` | 更新并扩充 `test/client-hidden-rows.test.mjs`、`test/client-attachments.test.mjs`：<br>1. 声明 `user-actions` 时：每条持久用户消息下方渲染 `重新生成`/`撤回` 图标按钮（含失败轮/无助手回复轮），`turnTail` 返回 `null`（0 重复按钮），官方复制/时间/`user.before`/第三方 `user-actions` 共存；<br>2. 未声明 `user-actions` 时（`0.2.2-rc.5`）：`turnTail` 自动接管（单条/多条/goal/失败轮）；<br>3. `user-actions` 声明动态卸载与重新声明时，两槽干净交接无泄漏；<br>4. 确认卡统一在 `input.dock` 展示单行消息摘要、Escape 取消不滚屏、按钮携带 `data-action-ongoing` 保持悬停行可见；<br>5. 助手无关流式更新导致 `RedoUserActions` **0 次重渲染** |
| **U4** | 剩余模块收口拆分（S15）：`src/rewind.ts`、`src/client/visibility.ts`、`src/client/feeds.ts` | 全部现有 24+ 测试文件绿；核对无孤儿代码、无循环依赖、无新增 `any`/双重 `unknown`；`node scripts/check-build.mjs` 确认零 `@deepseek-ai/*` 运行时依赖、React 外置、C2 标志齐全 |
| **U5** | 双宿主类型与产物校验 | 根目标（`0.3.0-rc.1`）全套命令退出 0；若获授权执行隔离目录 `0.2.2-rc.5` 图验证（绝不改根 `package-lock.json`），核实同一 tarball SHA 在两版类型图均通过 `typecheck` + `test` + `build` + `check-build` |
| **U6** | 文档与决策笔记同步 | 更新 `AGENTS.md`、`docs/design.md`、`CHANGELOG.md`；验证全部通过后再将决策笔记迁至 `implemented/` 并按 `.agents/notes/AGENTS.md` 处理被取代的旧提案（保留历史结论不改写）。**不自动 commit / tag / push / npm publish** |

---

## 4. 明确边界与授权约束

- **不变的硬约束**：
  - Session 日志只 append、插件绝不自己开 `turn/start`、replacement 仅在已打开 step 内追加、私密哨兵绝不落盘进模型；
  - 严格恢复仍由 Host 唯一 `planRestore` + `applyRestorePlan` 把关，保留父链与末级 `dev+ino` 校验、单写者进程锁与 C2 同源解码；
  - 绝不写宿主 semver 版本探测、绝不加 `try/catch` 槽位试探垫片、绝不劫持官方 keyed `user` 渲染器或占用 `user.before` chain；
  - 绝不向 `lib/*.js` 引入任何 `@deepseek-ai/*` 运行时依赖或内联 React。
- **不在本轮范围**：
  - 不做浮动 popover 定位引擎（粘底 `input.dock` 已覆盖任意滚动深度的可见性且零裁切风险）；
  - 不做 shell / `bash` / 非默认 `exec-host` 远端文件恢复；
  - 不改上游 `D:\sudy\github\deepseek-harness` 源码；
  - 不自动 `git commit` / `tag` / `push` / `npm publish`、不改生产 `desktop` profile 或真实会话。
- **需单独确认的高成本动作**：
  - 首次在隔离临时目录安装 `0.2.2-rc.5` 依赖图跑双目标验证，或启动双宿主隔离 Web GUI 做真机复测前，先说明精确目录、耗时与清理方式，获同意后再执行（测试模型禁止走官方额度）。
