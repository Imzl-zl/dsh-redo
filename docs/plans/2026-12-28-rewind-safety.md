# 会话与文件撤回安全计划（2026-12-28）

状态：**P0–P3 已实施并通过根图验证；P4 已核对宿主接口并关闭（不做）；P5 已实施索引级路径预览（提交时仍由 Host 复核磁盘）；P6 七目标自动化与 npx 启动冒烟已通过，`0.4.0-rc.1` 真实浏览器核心交互已通过（其余六版本浏览器交互未跑）；P7 发布收口已完成（`0.11.0` 已发布）。**

本文件是当前计划；已完成的历史方案在 `docs/plans/archive/`，历史验证记录在 `docs/plans/verify-*.md`，不修改其结论。当前设计见 [docs/design.md](../design.md)，相关决定见 [ADR 0005](../adr/0005-local-restore-safety-and-operation-ownership.md) 与 [ADR 0007](../adr/0007-trusted-after-state-and-conflict-restore.md)。

## 一、P0：当前工作树审计结论

### 已存在、未提交的工作（上一轮 DSH 多版本兼容收口）

- 兼容目标：`engines.dsh = ">=0.3.0-rc.3"`；根图为 `0.4.0-rc.1`（Cordis `4.3.0`、companion `1.3.0`、React `19.3.1`）；`scripts/dsh-targets.mjs` 钉住七个目标图（`0.3.0-rc.3` / `rc.4` / `rc.5`、`0.4.0-alpha.1` / `alpha.2` / `alpha.3` / `rc.1`）。
- 客户端 Remote 关联服务键走 `ctx.get()`：`remote:<ns>` 优先、`remote.<ns>` 回退（Cordis 4.2.1）。
- 宿主 `workspaceFiles.readBytes` 第二参数按 Typert `parameters[1].wire` 适配 `string` / `{ path }` 两种描述；`remote.<ns>` 回退保留。
- 工具观测已迁到 `tools/execute`（`{ prepend: true }`）+ `fs/*-intent`；`readOnlyTools` 显式名单；`ToolExecution.host` 直接读取。
- 上一轮修正：`restore.ts` 改用同一句柄 `targetDigest` + `writeAll`（短写、truncate、sync）；`applyToTarget` 统一写入/删除/独占创建；取消返回已完成的计数；`protocol.ts` 归位命令语法；`mergeSnapshots` 移入 `index-format.ts`；计划归档与历史入口 stub 已建立。
- 上一轮验证：七个目标图各通过 typecheck、361 项测试（360 通过 / 1 Windows symlink 跳过）、build、contract、build artifact check；五个新宿主版本各自隔离安装同一 tarball 并 `verify-tarball` 通过。未做这五版的 Web GUI 交互。

### 审计发现的根因（本轮要解决）

1. **只有 before，没有 after。** `SnapshotEntry` 只记录 Turn 之前的状态；`restore.ts` 的 `overwrite: true` 只要目标仍是规划时的同一个文件（`dev + ino`）就写回 before。`A → B` 后用户改成 `C`，撤回会把 `C` 覆盖回 `A`（高优先级数据丢失）。
2. **不能简单把 `overwrite` 改成 `false`。** 现有 `!overwrite` 分支比较的是 `current !== entry.side.digest`（current 对 before）：AI 正常把 `A` 改成 `B` 后 current 是 `B`，不等于 `A`，会把正常恢复也拒绝。
3. **上游能证明 after，但必须正确归属。** 七个目标版本的 `dsh-fs` / `dsh-tools` / `dsh-tool-fs` / `dsh-tool-str-replace-editor` 源码一致：
   - `fs/observed(target, observation, actor)` 存在且为同步 emit；读工具与写工具都会发（`read.ts`、`read-image.ts`、`str_replace_editor` 的 view），不能单独当作写入成功证明；
   - `FsVersion` 是**不透明**令牌（`dsh-fs/src/types.ts` 明确 "MUST NOT interpret this token"），只能相等比较；
   - 写入成功后的 `fs/observed` 以工具体收到的 `exec` 为 `actor`；`tools/execute` 拿到的是同一个执行对象（`pipeline.ts` 的 `mutableExec`），可以按对象身份归属到具体执行；
   - `mutationResult` 在写入成功后发出 `{ kind: 'present', version }`；`apply_patch` 的 add/update/delete/move 逐个目标发；删除发 `{ kind: 'absent' }`；
   - `fs.stat(target)` 返回同一 provider 的 `version`，可与 observation 的 version 做相等比较；
   - 在 `turn/end` 读当前文件可能读到用户之后的修改，不能作为 after。
4. **多轮合并没有连续性检查。** 只要早轮有 before、后轮有 after 就拼在一起，会漏掉中间的手工修改或其他会话造成的断点。
5. **旧索引语义缺失。** 没有 after 的旧索引在旧模型下仍然可以覆盖当前工作区。
6. **客户端证据只看 before。** C2 的 `candidates` 统计所有非 masked 条目，会把没有可信 after 的旧索引显示成"可还原 N 个文件"。

### 本轮未改动、确认保留的约束

- append-only 会话日志、surface replace、Host 驱动 `/redo`、真实消息重生成、Agent 生命周期钩子与操作所有权不变。
- 插件不自行开 turn；不直接修改已落盘用户消息；不截断日志。
- 文件快照的单写者锁、内容寻址副本、范围完整性证明（coverage）、保留回收、父目录与末级 `dev + ino` 身份、硬链接拒绝、独占创建、副本 SHA-256 + size 校验、命令与宿主取消信号全部保留。
- 严格恢复（`files` / `retry-files`）与宽松恢复（`restore`）的区分保留。
- `agent/request` 有 `signal`、`CommandInvocation` 有独立 `signal`（上一轮已接线，`AbortSignal.any([signal, operation.commandSignal])`）。

## 二、P1（已实施）：建立可信的文件修改后状态

### 数据模型（`src/index-format.ts`）

- `SnapshotEntry` 新增可选 `after?: AfterSide`（旧索引没有该字段，仍可解析）。
- `AfterSide = { kind: 'absent' } | { kind: 'file'; digest; size; binary } | { kind: 'unknown'; reason }`。
- `AfterUnknownReason = 'legacy' | 'unverified' | 'changed' | 'failed' | 'large' | 'chain-broken'`。
- `parseAfterSide` / `parseStoredSnapshot` 严格校验（digest 必须是 64 位小写 SHA-256、size 有界、reason 必须在已知集合），off-format 整条索引拒绝。
- `trustedAfter(entry)` 是"是否有可信 after"的唯一判定。

### 采集链路

- `TurnCapture`（`src/record.ts`）新增 `recordAfter(path, after)`：同 Turn 内最后一次写入胜出；**可信值不会被后来的 unknown 覆盖**（并发或迟到的执行看到版本已变时记为 `changed`，但不擦掉已证明的结果）；封存后到达的 after 计入迟到写入并触发降级。`build()` 把 after 写进条目。
- `TurnExecutionTracker`（`src/tool-tracker.ts`）：
  - `tools/execute` 绑定执行记录时增加 `mutated`（本执行解析过 mutation intent 的本地目标）与 `observed`（这些目标的 `fs/observed`）；
  - `fs/observed` 只接受 **actor 是已知执行** 且 **目标在该执行的 mutated 集合里** 的观察；读工具的观察、其他执行的观察都被忽略；
  - 工具体返回后（`next()` 之后、把结果交回 loop 之前）对每个 mutated 目标结算 after：结果不是成功 → `unknown/failed`；没有 observation → `unknown/unverified`；否则调用 Host 的 `afterFor`；
  - 非本地执行宿主不进入 mutated（已记 `unrestorable: exec-host`）。
- `afterFor`（`src/index.ts`）：
  1. `fs/observed` 为 absent → `ctx.fs.stat(target)` 确认不存在 → `absent`，否则 `changed`；
  2. present → `ctx.fs.stat(target).version` 必须等于 observation 的 version（不透明令牌只做相等比较）；
  3. `digestFile`（`src/snapshot.ts`）用单句柄读取、前后 `fstat` 一致、大小不超过 `maxFileBytes`、边读边算 SHA-256，并探测二进制；
  4. 读完再 `stat` 一次确认 version 仍等于 observation；任何不一致 → `changed` / `large`；
  5. 成功 → `{ kind: 'file', digest, size, binary }`。
- after 结算发生在工具体返回之后、结果交回 loop 之前，后续 step 不会插进来先写文件；结算失败只记录告警并落 `unknown`，不会把成功的工具调用改成错误结果。

### 验证（真实工具）

- `test/real-loop.test.ts` 现在挂载上游真正的 `@deepseek-ai/dsh-tool-fs` 插件（`edit` / `write` / `apply_patch`），通过真实 `fs/*-intent → provider 写 → fs/observed → 工具结果` 生命周期：
  - 真实 `edit`：A→B，用户改成 C → 严格撤回拒绝、文件保持 C、对话不写 replacement；宽松恢复同样跳过；
  - 真实 `edit`：用户已手动改回 A → 报告 `already`，不重复写盘，对话仍被撤回；
  - 真实 `write`：新建文件被用户改动 → 不删除；未被改动 → 删除；
  - 真实 `apply_patch`：删除文件 → 恢复原字节；被用户以新内容重建 → 不覆盖；
  - 自定义工具写盘但从不发 `fs/observed` → `unknown/unverified`，严格恢复拒绝；
  - 发出写入前旧 version 的观察 → `unknown/changed`，严格恢复拒绝。
- 为测试新增 devDependency `@deepseek-ai/dsh-tool-fs@0.4.0-rc.1`（仅测试用，`src/` 对 `@deepseek-ai/*` 仍是 `import type`，产物零宿主运行时依赖，`check-build` 通过）。

## 三、P2（已实施）：安全恢复与冲突决策

### 统一规则（`decideRestore`，`src/restore.ts` 一处）

| before | after | current | 结果 |
|---|---|---|---|
| A | B | B | `restore`（写回 A） |
| A | B | A | `already`（不写） |
| A | B | C / 不存在 | `conflict` |
| 不存在 | B | B | `restore`（删除） |
| 不存在 | B | 不存在 | `already` |
| 不存在 | B | C | `conflict` |
| A | 不存在 | 不存在 | `restore`（重建 A） |
| A | 不存在 | A | `already` |
| A | 不存在 | C | `conflict` |
| 任意 | 缺失 / `unknown` | 任意 | `unverified`（不覆盖） |

### 实现

- `RestoreOptions.overwrite` 删除；`planRestore` 先 `inspectPath`（完整父链 + 末级身份 + 当前摘要），再调用 `decideRestore`，`already` 路径不进入 `ready`，`unverified`/`conflict` 进入 `skipped`。
- `applyRestorePlan` 在每次写入/删除前仍复核父链身份、末级 `dev + ino`、当前摘要（规划时的 `identity.target.digest`）；变化即 `conflict`；`writeAll` 完整写入 + truncate + sync；独占创建保持；取消返回已完成计数。
- `RestoreReport` 新增 `already`；`RestorePlan` 新增 `already`。Host 摘要保持 `restored / removed / skipped` 计数格式（客户端 `parseRestoreSummary` 不变），`already` 与跳过原因追加在 detail 中。
- `strictRefusal`：`integrity !== complete` 或 `skipped.length > 0` → 命令层拒绝，零文件写入、零 replacement、零新 turn；`already` 不算失败。
- 宽松恢复同一规则，只应用 `ready`，并报告 `restored / removed / already / skipped`。
- 多轮合并（`mergeSnapshots`）：最早 before + 最后可信 after，只有链连续才可信；断链 / 旧索引 / 上一轮 unknown 都记为 `unknown`（`chain-broken` / `legacy` / 原原因）。
- 旧索引：`readCopy` 与解析保持可用（可预览、可提取原始副本），但 `trustedAfter` 为 undefined → `unverified`，不自动覆盖。
- 客户端（`src/client/index-evidence.ts` / `confirm-policy.ts` / `locales.ts`）：
  - `candidates` 只统计"非 masked 且有可信 after"的条目；
  - 全部不可信 → `no-snapshot` / 新原因 `unverified` → 面板 `unrestorable`，不提供文件按钮，新增 `confirm.snapshotsUnverified` 中英文案；
  - 部分可信 → `partial`，只允许宽松恢复，计数为真正可还原的路径数。

## 四、P3–P7

### P3 多轮恢复与会话范围（已实施安全关键项；路径级影响说明归 P5）

- **可观察的原因归类**：中间链路不连续保留 `chain-broken`，`decideRestore` 的 `conflict` 明确说明"在捕获的轮次之外被修改"；`unverified` 表示没有可信 after。外部修改者只能观察到"不在捕获轮次内"，无法在不引入额外证据源时区分本人、其他会话或其他工具，所以不声称能区分，只区分"已证明不连续"与"无法证明"。Host 摘要与 `AFTER_REASON_TEXT` 文案同步更新。
- **应用前重新分类**：Host 在命令预检后保留合并快照与完整性，`agent/request` 写入前再跑 `planRestore`；新出现的 skip 直接拒绝整次撤回，零文件写入、零 replacement。预检到写入之间的文件修改不再导致"先还原一部分再放弃整次撤回"；apply 仍逐路径复核身份/摘要，残余竞态在报告中如实计数。
- **隐藏轮次、物理范围与确认面板一致**：客户端 C2 证据（`index-evidence.ts`）、Host 预检/应用与客户端隐藏轮次都从同一份会话窗口与同一索引格式推导范围；撤回轮索引现在是带完整 `side`/`after` 的链节，包含撤回轮的更宽区间不再因 `selfRestored` 被判为不可证明。
- **插件自身恢复写入纳入快照链**：严格恢复在撤回轮里逐路径"写前捕获、写后记录 after"，该轮索引有完整 `side`/`after`，不再是 `selfRestored` 整轮 unknown；之后撤回更早消息可穿过该轮合并（覆盖之前已被撤回轮涉及的文件）。旧索引里的 `selfRestored: true` 继续按不可证明拒绝。`lateWrites` 保持保守（迟到写入不属于已关闭轮，仍降级）。
- **重复恢复 / 仅恢复文件**：`decideRestore` 的 `already` 使重复调用不写盘；`restore` 模式在 maintenance 中执行、零会话事件，写入无法归属到某个 turn，因此后续严格撤回只会因当前内容不等于 after 而 `conflict` 或等于 before 而 `already`，不会误覆盖。
- **恢复凭证**：没有跨请求的"确认票据"。命令调用本身就是一次性的：`/redo <seq> files|restore|retry-files` 在 handler 内完成预检、排队唤醒、在 `agent/request` 复核所有权/目标/取消信号与磁盘后立即写入，operation 在 `finally` 释放且只结算一次。没有可重放的持久凭证，因此不需要额外的一次性/过期 token 机制。
- **同一 Turn 多条用户消息**：已核对宿主语义（`claim` 每轮只从 next-turn 取 1 条；同轮后续的用户输入归为 `steering`）以及客户端只把 `kind: 'user'` 节点作为目标（现有 `steering` 排除回归测试）；同轮内不存在第二个可点击的直接用户消息目标。重生成/撤回在 `agent/request` 复核目标仍在 surface 上。
- **确认后的范围变化 / 跨客户端**：客户端在提交前核对 `laterTurns` 与文件证据（变化则刷新确认）；Host 在排队前重查 target/idle/两种队列/所有权，并在 `agent/request` 重查 target、操作所有权、取消信号与磁盘。两边任一发现变化都拒绝，不写入。

### P4 工具和命令影响识别（已关闭：不做）

2026-12-28 按"宿主有接口就复用、没有就评估优雅替代、确实没有就不做"核对宿主源码（支持目标 `0.3.0-rc.3`–`0.4.0-rc.1`），结论是**没有可复用的接口，也没有安全的插件侧替代**，因此关闭本项，不再等待上游（[0004](../adr/0004-declarative-tool-file-effects.md) 状态为不实施）：

- 宿主 `ToolDefinition` / `ToolExecution` 没有工作区文件影响字段；MCP 桥 `createMcpToolDefinition` 也不传递 `annotations` / `readOnlyHint`。
- `fs` 与 `sandbox` 没有文件变更事件；唯一写入信号 `fs/*-intent` / `fs/observed` 已被本插件全部使用。
- 宿主 `workspaceChanges` 只是回合级摘要：依赖 git 快照并在非 git/超时退化为文件工具捕获、排除 ignored 与嵌套仓库、列表有上限、只存活到 Session 释放、只有摘要与文本 diff、没有原始字节。它既不能证明"没有改动"，也不能还原 shell 等不透明工具改过的文件，**不能用于安全判定或恢复**。
- 最终策略：未知 Shell、MCP、自定义工具继续 fail-closed；已知文件工具只认真实 `fs` 写入证据与可信 after；`config.readOnlyTools` 显式名单为最终策略（默认仅 `read` / `read_image` / `glob` / `grep`，ToolSearch 三个临时入口名在所有支持宿主版本均不存在，已从默认名单移除；第三方工具需豁免时由用户显式配置）。不发明插件私有协议。
- 命令卡片隐藏、会话消息遮蔽与真实命令副作用继续区分：第三方命令与失败命令按既有逻辑处理，不因关闭 P4 改变。

### P5 文件级预览与用户确认（已实施：索引级路径预览，磁盘复核仍在 Host）

- **预览分类**：`IndexEvidence.paths` 从共享的 `mergeSnapshots` 结果与 `trustedAfter` 生成，只有四种索引级结论：`restore`（可信 after 且前态是文件）、`remove`（前态为 absent，还原即删除）、`unverified`（无可信 after）、`blocked`（masked 前态或 exec-host 不可恢复写入）。C2 的候选计数仍只统计前两类；`blocked`/`unverified` 不计入可还原候选。
- **面板展示**：确认面板在原有计数与工具名之外显示「路径预览（提交时复核）」汇总，并用原生 `<details>` 按组列出实际路径（每组最多显示 50 个，其余只报数量）；中英文文案齐全，路径过长可换行，展开区域限高滚动。
- **诚实边界**：浏览器只读取快照索引，不读取当前工作区文件、不复制 Host 的目录身份/权限/字节判定。当前内容等于 before 的 `already`（已是恢复后状态）和既非 before 也非可信 after 的 `conflict` 仍由 Host 的 `planRestore` 在提交时决定；面板文案明确说明「已恢复不重写、冲突路径跳过；严格撤回遇到冲突拒绝整次」。完整路径级执行结果明细不在本轮范围。
- **终端、MCP、远端与查询失败**：保留既有未捕获工具名称提示与“可能保留”说明；C2 查询失败仍为 `unknown`，不显示成没有文件改动；不持久化完整 Shell 命令及敏感参数。
- **一致性**：预览与 Host 使用同一索引格式、合并规则与 `trustedAfter`，不把无 after 的条目算作可还原；真正提交时仍由 Host 逐路径重新分类并零写入拒绝严格冲突。

### P6 七版本真实验证（七目标自动化/npx 冒烟通过；`0.4.0-rc.1` 真机浏览器核心交互通过）

- **七个隔离依赖图通过**（2026-12-28，提交 `2c10702`）：`0.3.0-rc.3` / `rc.4` / `rc.5`、`0.4.0-alpha.1` / `alpha.2` / `alpha.3`、`0.4.0-rc.1` 各自在全新临时目录按目标钉依赖、删除继承 lockfile 后 `npm install`，并通过 `typecheck`、**395 项测试（394 通过 / 1 项 Windows symlink 跳过）**、`build` 与 `check-build`。
- **同一 tarball 的 npx 宿主冒烟通过**：`dsh-redo-0.10.0.tgz`（SHA-256 `c0874d461f2f8dc9fdacb225bc8ae1cb82368d073437c4b91a76df32b3b268db`，90,071 bytes）在七个目标各自的独立 `DSH_HOME` 与独立 `npx --yes @deepseek-ai/dsh@<version>` 进程中安装到 `web` profile；`verify-tarball` marker 核对同一 digest、`--dump-config` 包含 `dsh-redo`；实际启动 Web 进程后 GET 返回 HTTP 200，HTML 含 `__DSH_REDO_BOOT__` 与 `dsh-redo`。未使用 `allow-version` 豁免；每个进程树已终止。
- **`0.4.0-rc.1` 真实浏览器交互通过**：同一隔离 tarball 和随机端口 npx Web 进程，经本地非官方 `magpie` 网关（`http://127.0.0.1:3425/v1`，实际请求使用 `token-sensenova/deepseek-flash`，推理 `max`；覆盖层另配置大肥鱼与福利站），在 Chrome 独立上下文完成：
  - 发送 → 模型回复 → 撤回（纯文本紧凑确认）→ 原文回填、焦点/光标末尾 → 刷新后仍隐藏；
  - 无文件轮“重新生成”不弹确认、新轮仅一个回答；
  - 新建文件 + 编辑文件：确认面板显示 C2 计数与 P5 路径预览（`删除 1` / `还原 1`，展开分别列出真实路径），严格“撤回并还原文件”分别删除新建文件、把 `AFTER-EDIT` 还原为 `BEFORE-EDIT`；
  - 手工冲突：索引预览仍显示 `还原 1`，提交时 Host 拒绝并给出零写入/对话未改动本地化告警，文件保持手工内容且不新开 turn；
  - Shell-only：索引 `opaqueTools: ["pwsh"]`、无条目；确认框列 `pwsh` 并说明无法自动还原，撤回后文件保留；
  - 只读轮：确认框“未改动文件”，无文件恢复按钮；
  - 最终刷新保持隐藏，`check-sessions.mjs` 冷读 135 事件 / 0 refused，页面自身控制台无 error/warn。
- **旧锁运维注意**：复用被强停过的隔离 `DSH_HOME` 前必须处理残留 `writer.lock`（先用 `scripts/store-writer.mjs status` 核对属主 pid 已死，再 `unlock --token … --yes`）。否则插件按设计降级 reader、无快照/恢复入口；本轮第一次尝试即观察到该降级，清锁重启后文件验证才在 writer 实例完成。
- **仍未完成（其他版本与组合）**：其余六个版本未逐版跑浏览器 GUI；本轮未覆盖混合工具（同轮文件 + Shell）、独立“仅还原文件”、`重新生成并恢复文件`、多轮文件合并链、图片附件、取消失败路径与草稿冲突保护。大肥鱼/福利站模型只在隔离覆盖层中配置，未实际切换请求。不能以安装/启动冒烟或单版本交互替代剩余矩阵。
- 详细证据见[验证记录](<verify-2026-12-28-p6.md>)。

### P7 最终文档和发布收口（已完成：`0.11.0` 已发布）

- 更新 README、memory、docs/design、CHANGELOG、ADR 与验证记录；清理过时计划入口与失效源码引用。
- 保留历史决策、历史验证与用户已有工作；本轮按用户明确授权完成 commit / tag / push / 发布。
- **2026-12-28 发布结果**：`0.11.0`，tag `v0.11.0` → 版本提交 `b79ed5d`；main CI run `52253596218` 与 tag 驱动 Release run `52253596397` 均成功；registry `/dsh-redo/0.11.0` 可见，`dist-tags.latest = 0.11.0`，shasum `abb0ea887a393ffff50d3914fe919850b4267bb0`。临时验证目录与脚本已清理。

## 五、验证证据（2026-12-28，根图 `0.4.0-rc.1`）

- `npm run typecheck`：通过。
- 全量测试（`node --test --test-timeout=60000 "test/*.test.ts" "test/*.test.mjs"`）：**395 项，394 通过，1 项 Windows symlink 跳过**（P3 新增 2 项：恢复轮可合并的更宽撤回、应用前重新分类零写入；P5 新增 4 项：路径预览分组、legacy 无预览、确认策略透传、原生 disclosure 渲染）。
- `npm run build`：通过；`node scripts/check-contract.mjs`：通过；`node scripts/check-build.mjs`：通过。
- 本轮新增回归：`test/restore-flow.test.ts` 覆盖"撤回轮自身写入被捕获且索引 complete"、"经过撤回轮再撤回更早消息"、"预检后被改的文件导致零写入拒绝"；`test/real-loop.test.ts` 上游真实工具链用例保持通过。
- P4 关闭核对：逐项检查宿主 `ToolDefinition` / `ToolExecution`、MCP 桥工具定义、`fs` / `sandbox` 事件与 `workspaceChanges` 服务；确认无公开文件影响接口、无安全替代。默认 `readOnlyTools` 缩为 `read` / `read_image` / `glob` / `grep`，ToolSearch 三个名称在全部支持宿主 tag 中均不存在，已从默认名单移除并更新配置默认值与接线回归测试。
- P5 实现核对：`src/client/index-evidence.ts` 生成 `paths`，`src/client/confirm-policy.ts` 透传到 `ConfirmPolicy.paths`，`src/client/components.tsx` 渲染分组 disclosure，`src/client/locales.ts` 补齐中英文案，`src/client/styles.ts` 增加路径预览样式。
- P6 已补跑：七个目标的全新隔离依赖图（均通过 typecheck、395 项测试、build、check-build）与七个独立 npx 宿主进程的 web profile 安装 / SHA 校验 / dump-config / Web 启动页面注入冒烟均通过；`0.4.0-rc.1` 另完成真实浏览器核心流程（发送/撤回/刷新/重新生成/新建与编辑文件恢复/手工冲突拒绝/Shell 提示/只读轮/冷读 0 refused），旧残留锁清理后重新验证（详见[P6 验证记录](<verify-2026-12-28-p6.md>)）。

## 六、已知限制与风险

- 预检到写入之间仍有 Node 没有 `openat` 造成的残差竞态（既有披露）。
- 仍不覆盖远端 exec-host、Shell、MCP、未知工具的副作用。
- after 证明依赖 `fs/observed` 与 `ctx.fs.stat` 的 version 相等；如果 provider 的 version 不稳定或读回期间文件持续变化，会保守降级为 `unknown` 并拒绝覆盖（这是期望的安全行为，不是缺陷）。
- `maxFileBytes` 上限（默认 2 MiB）以内的文件才做摘要；超过上限的 after 记为 `large`。
- 多轮断点只归因为"不在捕获轮次内的修改"（`chain-broken` / `conflict`）或"无法证明"（`unverified`）；不区分修改者是谁。
- 确认面板的路径预览只基于可读索引；当前磁盘状态（`already` / `conflict`）由 Host 在提交时判定并在结果中按计数/原因报告，不提供执行后的完整路径明细；终端、MCP 与远端改动仍可能保留。
