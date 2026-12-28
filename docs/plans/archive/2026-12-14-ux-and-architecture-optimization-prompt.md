# 新会话提示词：交互位置回归、文件快照状态闭环与模块化架构优化

> 历史归档。以下版本、任务与授权只适用于当时的工作。当前计划见 [2026-12-28-rewind-safety.md](../2026-12-28-rewind-safety.md)。

复制下方整个代码块作为新会话的第一条消息即可开始实施。完整架构、真值表与验收标准位于[优化方案文档](<2026-12-14-ux-and-architecture-optimization.md>)。

```text
工作目录：D:\sudy\myproject\dsh-redo

请按计划实际实施 dsh-redo 的「交互位置回归、文件快照状态闭环与模块化架构优化」（U0–U6），直接落代码与测试，不要只审查或重新出计划。

先读：
@AGENTS.md
@docs/plans/2026-12-14-ux-and-architecture-optimization.md
@docs/plans/2026-12-13-single-plugin-dual-host.md
@.agents/notes/AGENTS.md
@.agents/notes/proposed/2026-12-14-capability-slot-and-confirm-policy.md

基线与环境事实：
- 当前仓库基线 HEAD：ad7f7707fc06be8315721edf61c9947bf7c25231（v0.7.1，`engines.dsh = "0.2.2-rc.5 || 0.3.0-rc.1"`）。
- 上游 D:\sudy\github\deepseek-harness 只读引用，不修改、不切分支、不安装依赖。
- 保留全部既有安全不变量（append-only 日志、不开 turn、严格末级 dev+ino 句柄还原、单写者锁、C2 同源解码、零 @deepseek-ai/* 运行时依赖、单一安装包支持两版宿主）。

本轮明确实施的 5 项核心改造（严格按方案 U0–U6 推进，先红后绿）：
1. Host 工具观测与覆盖规则（src/config.ts、src/tool-tracker.ts）：
   - 将工具执行绑定从 `tools/pre-execute` 迁移到 `tools/execute`（`{ prepend: true }`），两版宿主已核实均有该事件；被权限/guard 拒绝或取消的调用不再进入 `opaqueTools`，前置 `pre-execute` 短路不再导致漏捕获写入。
   - 新增显式可配置的 `config.readOnlyTools`（默认 `['read', 'read_image', 'glob', 'grep']`，设 `[]` 可完全关闭按名豁免，`resolveConfig` 严格校验）；`bash`/`pwsh`/`run_code`/`str_replace_editor`/MCP/未知工具继续 fail-closed。解决“只读/搜索轮”及“`grep` + `edit` 轮”被误判不透明导致严格还原失败的问题。
2. 客户端唯一确认决策表与错误本地化（src/client/confirm-policy.ts、src/protocol.ts、src/client/locales.ts）：
   - 用纯函数 `resolveConfirmPolicy(pending, evidence)` 统一驱动确认面板（7 态真值表：`none` / `checking` / `available` / `clean` / `partial` / `unrestorable` / `unknown`）。
   - `fileChanges === 'none'` 时跳过 C2 查询（0 次 readBytes）；`evidence === undefined` 显示检查中，不闪现红色文件按钮；`no-snapshot (plain)` 干净收起文件按钮；`no-snapshot (tools-without-capture)` 及 0 候选的 `swept`/`corrupt` 不展示必然失败的文件按钮并明确提示；`partial` 隐藏必然失败的严格联动按钮，保留“仅撤回对话”+ 宽松“仅还原已捕获文件”。
   - 在 `src/protocol.ts` 新增 `parseHostRefusal`，保留 Host 可读英文日志的同时，在客户端按 `zh`/`en` 渲染简洁中文/英文拒绝提示，未知文本原样透传。
3. 能力驱动双槽位选位与统一确认面（src/client/seat-arbitration.ts、src/client/chat-targets.ts、src/client/components.tsx、src/client/styles.ts）：
   - 通过官方 `ctx.slots.inject('conversation.chat.user-actions', ...)` 的声明生命周期驱动选位：宿主声明该槽（0.3.0-rc.1）时在用户气泡下方 `18:27 [复制]` 紧右侧渲染原生 28×28 图标按钮 `↻ 重新生成` 与 `↶ 撤回`（含失败/无回复轮），同时 `RedoTurnTail` 订阅 `SeatPresence` 返回 `null` 保证零重复；未声明该槽（0.2.2-rc.5 或无此槽主题）时 `RedoTurnTail` 自动兜底。绝不写宿主版本探测、try/catch 试探或接管官方 `user` 节点。
   - 使用 `WeakMap<ChatSnapshot, ReadonlyMap<string, RedoTarget>>` 实现 O(1) 目标查找与零无关重渲染；活动按钮带 `data-action-ongoing` 保持悬停隐藏行可见。
   - 删除重复的 `RedoInlinePanel`，确认、处理中、恢复与反馈统一归口到粘底可见的 `conversation.input.dock`（`RedoOperationPanel`），确认卡带单行目标消息摘要，Escape 取消不滚屏。
   - 双宿主 TS 类型用窄本地接口隔离，不引入 `any` 或双重 `unknown`，确保 `0.3.0-rc.1` 与 `0.2.2-rc.5` 两套类型图都能通过 `typecheck`。
4. 职责拆清（S15）：
   - Host 拆出 `src/config.ts`、`src/tool-tracker.ts`、`src/rewind.ts`，保持 `src/index.ts` 为薄组合根并保留现有导出兼容。
   - Client 拆出 `src/client/confirm-policy.ts`、`src/client/chat-targets.ts`、`src/client/seat-arbitration.ts`、`src/client/visibility.ts`、`src/client/feeds.ts`、`src/client/components.tsx`、`src/client/styles.ts`，保持 `src/client/index.tsx` 为薄组合根。
5. 验证与文档收口：
   - 先补全所有红先回归测试，再实施修复并做关键变异检验。
   - 根目标全部跑通：`npm run typecheck`、`npm test`、`npm run build`、`node scripts/check-contract.mjs`、`node scripts/check-build.mjs`。
   - 同步更新 `AGENTS.md`、`docs/design.md`、`CHANGELOG.md`；验收通过后按 `.agents/notes/AGENTS.md` 将本轮决策笔记迁至 `implemented/`（并在受约束入口留回指注释；旧笔记若被取代只加取代指向并归档，不改写历史结论）。

边界与授权：
- 仓库内代码、测试与文档修改直接推进，无需反复询问。
- 若需在临时隔离目录安装 `0.2.2-rc.5` 依赖图跑双目标矩阵或启动隔离真机 GUI 验证，先报告精确目录、预计耗时与清理方式，获我确认后再执行（模型禁止走官方额度）。
- 禁止自动 `git commit`、`git tag`、`git push` 或 `npm publish`，也不要修改生产 profile 或真实会话。
```
