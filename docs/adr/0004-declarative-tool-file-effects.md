# 由工具声明文件影响，不再枚举只读名称

状态：**不实施（关闭）**。2026-12-28 核对当前 DSH 宿主源码（支持目标 `0.3.0-rc.3`–`0.4.0-rc.1`，根图 `0.4.0-rc.1`）：宿主没有公开的工具文件影响接口，插件侧也没有能安全替代的观测；按"宿主没有就不做"的原则关闭本提案，不再作为待办。当前生效策略就是 [0003](0003-tool-observation-and-read-only-policy.md) 的显式只读名单、运行期文件观测与 fail-closed。

## 关闭依据（2026-12-28）

- 宿主 `ToolDefinition`（`packages/core/tools/src/contracts.ts`）只有 schema、`output`、`execute`、`projectContent`、`finalizeContent`、`timeoutMs`、`guidance`、`host`、`origin`、`resolveHost`、`isConcurrencySafe`、`presentCall`、`presentResult`；`ToolExecution` 也不携带文件影响信息。没有字段可读取。
- MCP 桥（`packages/mcp/mcp-client/src/tools.ts` 的 `createMcpToolDefinition`）只把 name、description、inputSchema、outputSchema、taskRequired、call 带入 `ToolDefinition`；MCP 的 `annotations` / `readOnlyHint` 在宿主适配时被丢弃，插件即使想按策略信任也读不到。
- `fs` 与 `sandbox` 没有文件变更事件；唯一的写入信号是 `fs/*-intent` / `fs/observed`，本插件已全部使用（见 0007）。
- 宿主 `workspaceChanges` 服务（`@deepseek-ai/dsh-workspace-changes`）只提供回合级变化摘要：依赖 git 快照（非 git 目录或 git 超时退化为仅文件工具捕获）、排除 ignored 路径与嵌套仓库、列表有上限（`maxFiles`）、摘要只存活到 Session 释放，且只暴露摘要和文本 diff，不提供原始字节。它不能证明"没有改动"，也不能还原 shell 等不透明工具改过的文件，因此不用于任何安全判定或恢复。

结论：不存在既安全又优雅的插件侧替代。其余工具继续 fail-closed，用户需要的误报豁免通过显式 `config.readOnlyTools` 配置。若未来宿主发布公开的工具文件影响契约，可重新评估，但那不是本仓库的待办。

## 问题

工具生态无法靠名称总表覆盖：插件、MCP 服务器和动态加载工具不断变化。把未知工具全部提醒虽然不会漏报，却会让只读工具频繁触发无法还原文件的提示；把工具名硬编码进 dsh-redo 又不能扩展到整个生态。

## 决定

由 DSH 在公开的 `ToolDefinition` 上提供可选的工作区文件影响声明，语义只需要两种可靠结果：明确不改工作区文件，或无法证明（未声明、显式不透明）。工具作者在注册时声明一次，宿主在 `tools/execute` 派发边界把声明随执行数据暴露给监听者，dsh-redo 直接读取宿主字段，不维护第二套插件私有协议或注册表。

等宿主契约落地后，dsh-redo 按以下规则读取：

- 只有宿主公开类型允许的精确值才能证明工具不改工作区文件；`opaque`、未知值、格式错误、读取异常和未声明都进入现有 `opaqueTools`，不能回落到名称名单。
- 真正经过 DSH 文件接口的改动继续由 `fs/*-intent` / `fs/observed` 捕获和快照证明。声明只决定没有观测活动时是否记录为风险，不关闭捕获、预检或快照。
- `config.readOnlyTools` 保留为尚未声明工具的逃生口，设 `[]` 仍可完全关闭按名豁免。ToolSearch 的三个临时入口名已从默认名单移除（所有支持宿主版本中不存在这些内置工具；需要时由用户显式配置）。
- MCP 的 `readOnlyHint` 只作为服务器自报提示，不参与判定；若以后允许信任，必须是用户明确选择的策略。
- 旧索引与旧会话保持原格式可读，声明只影响新的 `TurnCoverage` 记录，不要求索引升级。

## 备选

1. 继续维护 `readOnlyTools` 名称表。
   - 最强理由：当前唯一可用，且显式名单容易审计。
   - 落选原因：无法覆盖不断增长的工具生态，只能作为逃生口；通用策略仍需宿主契约。
2. 根据名称、描述、并发标记或执行宿主猜测只读。
   - 最强理由：不需要工具作者配合。
   - 落选原因：这些信息不构成不会写文件的证明，猜错会漏报。
3. 默认信任 MCP `readOnlyHint`。
   - 最强理由：协议已有声明，接入成本低。
   - 落选原因：提示由远端服务器提供，可能是错的或恶意的，不能作为安全证明。
4. 所有未声明工具一律提醒，不做任何豁免。
   - 最强理由：安全基线最简单，不需要新契约。
   - 落选原因：只读搜索和查询工具会产生持续误报，并阻止可证明的编辑轮恢复；在工具作者无法声明时仍应作为降级行为保留。
5. 由 dsh-redo 私自发一个 Symbol，让其他工具作者安装并包装 dsh-redo 的声明助手。
   - 最强理由：不改宿主源码即可先做出声明读取。
   - 落选原因：dsh-redo 只是普通插件，没有资格要求整个工具生态依赖它、主动接入它；插件自报也不是宿主事实，会形成与宿主类型分离的第二套契约。声明源必须来自宿主公开的工具定义，等 DSH 上游提供后再按宿主类型读取。

## 后果

- 若宿主实施：工具作者在宿主定义上声明一次，dsh-redo 无需枚举市场工具；默认未知仍提醒，未声明工具不会被漏掉。
- 代价：声明错误的工具仍可能产生错误结论，因此只能由拥有执行代码的工具作者作出，且运行期文件捕获继续保留；未声明工具与宿主内置 ToolSearch 迁移前仍需名称兜底。
- 当前状态：不实施并关闭。本仓库已撤回插件自报 Symbol 契约；`config.readOnlyTools`、运行期捕获与 fail-closed 是最终策略，不再等待上游字段。
