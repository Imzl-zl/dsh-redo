# Agent Note: 能力驱动双槽选位、工具执行阶段观测与客户端单一确认决策表

Status: implemented

> 本篇记录 `0.7.1` 真实使用后对三处核心设计取舍的修订，代码与自动化回归已在工作树落地（`src/tool-tracker.ts`、`src/config.ts`、`src/client/confirm-policy.ts`、`src/client/seat-arbitration.ts`、`src/client/components.tsx`、`src/protocol.ts`）。其 UI 选位决策取代[已归档的双宿主提案](<../archived/2026-12-13-single-plugin-dual-host-and-index-query.md>)中“放弃 `user-actions` 统一用 `turnTail`”的取舍；单包双宿主契约、C2 同源索引与全部文件安全不变量继续有效。

## Problem

`0.7.1` 在两个宿主上跑通了单一 tarball 加载与闭环，但真实日常使用暴露出三个直接影响可用性的结构问题：

1. **操作入口远离目标对象**：为保证 `0.2.2-rc.5` 与 `0.3.0-rc.1` 视觉位置完全一致，按钮被统一放到整轮最底部的 `conversation.chat.turnTail`。在长回复、多工具卡片或模型报错轮次中，按钮落在左侧最底端，与右上角的用户消息气泡视觉割裂，用户难以找到「撤回」。
2. **确认面板展示必然报错的死胡同按钮**：事件窗口见到任意 `tool/*` 即把 `fileChanges` 判为 `'unknown'`，确认面板写死 `hasFileActions = fileChoice !== 'none'`，忽略 C2 已返回的 `no-snapshot`（含纯读文件 `plain` 与无捕获工具 `tools-without-capture`）、`partial` 以及 0 候选的 `swept`/`corrupt`。用户点击只读/搜索轮的红色「撤回并还原文件」必然触发 Host 严格预检报错，且报错为未本地化的长英文原文。
3. **Host 工具观测过早且误伤只读搜索工具**：工具绑定挂在未设 `prepend` 的 `tools/pre-execute`，被拒绝/取消的工具未执行却污染 `opaqueTools`，且前置权限短路会漏绑 `owners` 导致写入未捕获；同时 `tool-fs-search` 的 `glob`/`grep` 及提前报错的 `read`/`read_image` 不发 `fs/observed`，导致连“`grep` + `edit`”这类正常编辑轮也被严格恢复拒绝。

## Decision

1. **能力驱动双槽选位（零版本探测）**：客户端通过宿主官方 `ctx.slots.inject('conversation.chat.user-actions', ...)`（经由 `src/client/seat-arbitration.ts` 的窄本地接口隔离两版 `SlotMap` 差异，零 `any`、零双重 `unknown`）注册用户气泡下方的原生 28×28 图标按钮（`↻ 重新生成` + `↶ 撤回`），并在该声明生命周期内激活 `SeatPresence`；`RedoTurnTail` 订阅该状态，激活时返回 `null`，声明缺失（`0.2.2-rc.5` 或未声明该槽的第三方 `user` 渲染器）或坍塌时自动渲染兜底动作行。仍保持**单一版本、单一安装包、零 semver 分支、零 `try/catch` 试探、零重复按钮**。
2. **统一粘底确认面**：删除 `turnTail` 内的第二套 `RedoInlinePanel`，确认（附单行目标消息摘要、`preventScroll` 聚焦、`Escape` 取消）、运行中占位、恢复与全部反馈统一由 `conversation.input.dock` 的 `RedoOperationPanel` 承接。该位置在宿主中粘底固定于视口底部，无论用户在长对话哪一屏点击用户气泡下方按钮都立即可见，且与下方输入框衔接自然。
3. **执行阶段绑定 + 显式可配置只读工具表**：工具观测迁至两版共有的 `tools/execute`（`{ prepend: true }`，`src/tool-tracker.ts`）；引入可配置的 `config.readOnlyTools`（`src/config.ts`），默认仅包含已源码核实无写入路径的 4 个内置文件读取/搜索工具 `['read', 'read_image', 'glob', 'grep']`，设 `[]` 即可彻底关闭按名豁免。其余一切工具（含 `bash`、`pwsh`、`run_code`、`str_replace_editor`、MCP、第三方插件）继续 fail-closed。
4. **客户端单一确认决策表与结构化本地化**：由纯函数 `resolveConfirmPolicy(pending, evidence)`（`src/client/confirm-policy.ts`）统一决定 7 态按钮集合与提示文案，`fileChanges === 'none'` 跳过 C2 查询（0 次 `readBytes`），`checking` 态不闪现红色严格还原按钮，`no-snapshot`/`swept`/`corrupt`（同时修复 0 候选损坏索引保留 `integrity.kind === 'corrupt'`）不展示文件还原按钮，`partial` 仅展示「仅撤回对话」与宽松「仅还原已捕获文件」；在 `src/protocol.ts` 通过 `parseHostRefusal` 解析已知 Host 拒绝文本并由 `localizeFailure` 按 `zh`/`en` 渲染，未知文本原样透传。

## Alternatives considered

1. **继续维持两版统一 `turnTail`，仅调样式或对齐**
   - 最强理由：单一展示挂点，无选位仲裁逻辑，两版视觉完全一致。
   - 为何被否：用户实测已证实根因是物理位置远离用户气泡而非样式问题；`turnTail` 位于整轮回复/报错之后，样式再调整也无法让它靠近用户发出的消息。
2. **放弃 `0.2.2-rc.5`，切回 `0.3.0-rc.1`-only**
   - 最强理由：无需维护 `turnTail` 兜底路径与旧版类型兼容。
   - 为何被否：上一在用系列仍有用户；借用宿主原生的 `slots.inject` 声明生命周期即可用极小无副作用状态实现自动兜底，不需放弃单包双宿主承诺，也不增加版本探测垫片。
3. **点击 `user-actions` 时在气泡旁弹出浮动 Popover 确认框**
   - 最强理由：确认控件紧贴用户鼠标点击点，视线完全不移动。
   - 为何被否：浮动层在窄列、200% 缩放、列表滚动、多按钮文件选择及撤回后目标行立刻卸载等场景下定位和焦点管理复杂，且撤回后的原文恢复与提交后错误仍必须落回 `input.dock`；粘底 `input.dock` 天然规避定位裁切并引导视线落到即将编辑的输入框。
4. **维持所有无 `fs/observed` 工具一律不透明，仅改 UI 隐藏按钮**
   - 最强理由：完全不依赖工具名，彻底杜绝第三方插件覆盖同名 `glob`/`grep` 造成漏报的理论风险。
   - 为何被否：DSH 内置 `glob`/`grep` 几乎在每一轮编码中都会与 `edit`/`write` 混用，不豁免会让真实改了文件的正常轮次也无法通过严格「撤回并还原文件」；改用小而显式、默认仅 4 项且允许 `readOnlyTools: []` 一键关闭的配置策略，在实用性与显式安全边界之间取得平衡。
5. **信任 `ToolDefinition.isConcurrencySafe` 或 `host === 'independent'` 自动判为只读**
   - 最强理由：不硬编码工具名，可自动覆盖更多工具。
   - 为何被否：`isConcurrencySafe` 表达的是可并发而非无磁盘写入，`host === 'independent'` 同样涵盖 `subagent` 等可间接写盘的工具，将其等同于只读会破坏 fail-closed 不变量。

## Consequences

- **收益**：`0.3.0-rc.1` 上「撤回 / 重新生成」回归用户气泡下方原生图标行，`0.2.2-rc.5` 无损自动兜底；只读/搜索轮不再出现诱导报错的文件还原按钮，`grep`+`edit` 轮恢复正常严格还原；确认/反馈统一归口且错误文案中文化；Host 与 Client 主入口按真实职责拆清（`src/index.ts` 1836 → 612 行，`src/client/index.tsx` 2494 → 528 行），`RedoUserActions` 在助手流式更新下 0 次重渲染。
- **代价**：客户端需维护 `user-actions` 与 `turnTail` 两个轻量展示壳组件及 `SeatPresence` 互斥测试；`0.3.0-rc.1` 与 `0.2.2-rc.5` 的按钮视觉位置不再强求一致（确认面保持一致）；默认 `readOnlyTools` 假设 profile 未用会写盘的自定义工具覆盖内置 `read`/`read_image`/`glob`/`grep`（若覆盖，用户需通过 `readOnlyTools: []` 关闭）。
- **验证证据**：已完成 `0.3.0-rc.2` 根目标与隔离 `0.2.2-rc.5`（Cordis `4.1.0` + React `18.3.1`）依赖图全套自动化验证（345 项测试 / 344 通过 / 1 Windows symlink 跳过、`typecheck`、`build`、`check-contract`、`check-build` 及 3 组变异核验），并在独立 `DSH_HOME` 的 `0.3.0-rc.2` Web GUI 完成只读轮（`未改动文件`、零文件按钮）与编辑轮（C2 `可还原 1 个文件`、严格撤回并删除新建文件、原文回填、刷新后仍隐藏、`check-sessions` 53 事件 / 0 refused）实机闭环。
- **与旧决定的关系**：本篇取代[已归档的双宿主提案](<../archived/2026-12-13-single-plugin-dual-host-and-index-query.md>)中“放弃 `user-actions` 统一用 `turnTail`”的 UI 选位决策；原单包双宿主契约、C2 同源索引与全部文件安全不变量继续有效。
