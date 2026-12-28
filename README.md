<div align="center">
  <img src="assets/logo.svg" width="112" height="112" alt="dsh-redo logo">
  <h1>dsh-redo</h1>
  <p>编辑或重试已经发出去的用户消息，并原地重新生成——不新建会话、不重开对话。</p>
  <p>
    <a href="https://www.npmjs.com/package/dsh-redo"><img src="https://img.shields.io/npm/v/dsh-redo?style=flat-square&color=CB3837" alt="npm version"></a>
    <a href="https://www.npmjs.com/package/dsh-redo"><img src="https://img.shields.io/npm/dm/dsh-redo?style=flat-square" alt="npm downloads"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3da639?style=flat-square" alt="License: MIT"></a>
    <img src="https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.3-4D6BFE?style=flat-square" alt="DeepSeek Harness >=0.3.0-rc.3">
    <img src="https://img.shields.io/badge/platform-web-6B7280?style=flat-square" alt="Platform: web">
    <img src="https://img.shields.io/badge/plugin-cordis-8B5CF6?style=flat-square" alt="Plugin: cordis">
    <a href="https://github.com/Imzl-zl/dsh-redo/actions/workflows/ci.yml"><img src="https://github.com/Imzl-zl/dsh-redo/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  </p>
</div>

---

## 这是什么

> **兼容性：** 同一个插件版本、同一个安装包支持 DSH `>=0.3.0-rc.3`。已验证 `0.3.0-rc.3` / `rc.4` / `rc.5`，以及 `0.4.0-alpha.1` / `alpha.2` / `alpha.3` / `rc.1` 的各自依赖图；后续版本由 `engines.dsh` 范围准入，是否加入逐版本验证矩阵仍以目标表为准。设计与历史见 [CHANGELOG](CHANGELOG.md) 和 ADR。

DSH 的会话是只追加的日志，消息发出去就没有"改一下再发"的入口。**dsh-redo** 把这件事补上：选中任意一条
自己发过的消息，**当场撤回**它和它之后的所有内容（模型上下文、界面、刷新之后都是如此），然后把原文放回输入框。

- 消息发错了（错字、贴错内容、图配错）→ 撤回，改完重发。
- 回答不满意或渠道抽风 → 重新生成，原样再来一次。
- 想换个问法继续同一段对话 → 从任意一条消息撤回，后面的内容作废。

## 当前源码功能（仍有主计划中的未闭合验收）

- **撤回（立即生效、不可撤销）**：点一下先确认（确认浮层在触发按钮旁；锚点不可用时回退输入框上方），确认后这条消息、
  它的回答、工具卡和之后的所有轮次一起从对话里消失，模型上下文同步回到这条消息之前；原文和图片放回
  **底部输入框**，**光标也一起回到输入框**（可以直接接着打字）。
- **输入框有草稿时不会覆盖**：撤回后若输入框原本有内容、或你在操作期间输入了新内容，恢复内容会留在输入区恢复面板，
  由你点「采用恢复内容」才会写入。
- **重新生成**：原样重发，一键，不经过输入框。
- **文件也能回去**：撤回时可选「仅恢复文件」或「撤回并恢复文件」，把这一轮（以及之后每一轮）文件工具改过的
  内容还原、新建的文件删除。终端命令、未提供文件快照的 MCP 工具等无法自动还原；确认面板会列出范围内
  文件改动未被捕获的工具名（如 `pwsh`、`mcp__netcatty__exec`），提示这些工具是否改过文件无法确认。它只列
  工具名，不保存或推断完整命令行参数。**恢复不了就不会撤回**：命令先做只读
  预检，任何注定失败的文件都在动盘前拒绝，日志里不会多出一个空轮次，对话也不会被提前撤掉。「重新生成并恢复
  文件」同样先跑这条严格恢复，成功后才发新的请求。
- **不覆盖你后来的修改**：只有当前内容仍是这一轮工具改完后的样子（或已经改回了原内容）才会动盘；你之后
  手动改过、或用新内容重建/删除了文件的路径按冲突跳过，严格恢复会拒绝整次撤回，仅恢复文件只还原能证明
  安全的路径。已经恢复过的路径会报告为「已恢复」而不会重复写入；旧版本留下、没有修改后状态证明的快照
  索引与原始副本仍可读取，但不会自动覆盖当前文件。
- **确认前能看到路径预览**：确认面板按可读快照索引列出「将还原 / 将删除 / 无法确认 / 无法还原」的
  路径分组（展开查看），并注明提交时仍按当前磁盘复核：已恢复的路径不再写入，冲突路径会跳过；严格撤回
  遇到冲突会拒绝整次。终端、MCP 与远端改动可能保留。
- **只读工具按显式名单豁免**：默认只豁免宿主内置的 `read` / `read_image` / `glob` / `grep`；终端、MCP
  和其他工具一律保守处理。若某个第三方工具确认不会写工作区文件，可在 profile 的
  `readOnlyTools` 配置里显式加入它。
- **图片跟着走**：存的图读回字节、重新挂成草稿。
- **破坏性操作有确认**：撤回永远先问一句；「之后还有几轮会被撤掉」按真实轮次数（含 goal 轮）说明。
- **生成中禁用**：回答还在生成时按钮置灰，先把当前回答处理掉；同一会话同时只允许一个破坏性操作。

## 安装

需要 DSH `>=0.3.0-rc.3`，在 Web GUI 里使用。已验证的依赖图：`0.3.0-rc.3` / `rc.4` / `rc.5`（Cordis `4.2.1`，companion 插件 `1.2.1`）、`0.4.0-alpha.1`（`4.2.2-alpha.3` / `1.2.2-alpha.3`）、`alpha.2` / `alpha.3`（`4.2.2-alpha.4` / `1.2.2-alpha.4`）和 `0.4.0-rc.1`（`4.3.0` / `1.3.0`）。这些目标的 React / React DOM 均为 `19.3.1`。发布物已含构建好的 `lib/`，不需要自己 build。

```sh
dsh plugin --profile <profile> add dsh-redo
dsh --profile <profile>
```

从源码装（改代码时用）：

```sh
git clone https://github.com/Imzl-zl/dsh-redo.git && cd dsh-redo
npm install && npm run build
dsh plugin --profile <profile> add <本仓库绝对路径>
```

## 使用

1. 鼠标移到任意一条**自己发的消息**上，气泡下方是官方的 `复制`，再加上本插件的 `重新生成`、`撤回` 两个图标。
2. **撤回**：在触发按钮旁的确认浮层（无法保持锚点时回退输入框上方）选 `仅撤回对话` 或 `撤回并恢复文件`；确认后这条消息和之后的内容立刻消失，
   文字与图片回到输入框（输入框原本有草稿时改为「采用恢复内容」），光标也回到输入框。
3. **重新生成**：有后续轮次或改过文件时先确认，否则一键直发；选「重新生成并恢复文件」时先把文件还原，
   再发新的请求。
4. 输入框里改完按发送即可——那是一次普通发送。

撤回用的是原生 composer 回填，`@` 引用、斜杠命令、图片预览、Esc 撤销都是原生行为。

## 限制

- **撤回不可撤销**：即时生效，刷新也不会回来（模型上下文里同样已经没了）。想反悔只能重新发一遍。
- **终端命令和未捕获的 MCP 改文件撤不回来**：只有通过文件工具体系捕获的改动
  （`write`/`edit`/`apply_patch`/`str_replace_editor`）有快照。shell、远程执行以及未产生文件快照的 MCP
  工具会被按工具名列出；面板不会假装恢复成功，也无法判断该工具这一次具体有没有改盘。
- **文件附件不支持**：带文件的消息两个按钮置灰，避免静默丢内容；图片不受影响。
- **日志里仍留着原文**：会话是只追加的，撤回是追加一条遮蔽记录，不是删除。模型和界面都已生效，
  但用脚本回放日志仍能看到被撤回的那条文本。
- **很久以前的重写可能不再隐藏**：界面上的隐藏依赖已加载的会话窗口；一次很早的替换若已落到窗口之外，
  刷新后旧消息会重新显示（模型上下文仍然正确）。
- **快照索引证据由 C2 提供**：Host 经官方启动注入给出真实 store 根，浏览器经 Session 授权的文件只读通道读同一份索引；
  面板按 `available` / `partial` / `no-snapshot` / `unknown` 说明证据，并按索引展示路径级预览；执行时仍由 Host 严格预检路径与副本。

## 兼容性

| 项目 | 说明 |
| --- | --- |
| 当前声明 | `>=0.3.0-rc.3`（DSH 以 `includePrerelease: true` 求值，后续 alpha / 正式版直接准入） |
| 已验证目标 | `0.3.0-rc.3` / `rc.4` / `rc.5`（Cordis `4.2.1` + companion `1.2.1`）；`0.4.0-alpha.1`（`4.2.2-alpha.3` + `1.2.2-alpha.3`）、`alpha.2` / `alpha.3`（`4.2.2-alpha.4` + `1.2.2-alpha.4`）、`rc.1`（`4.3.0` + `1.3.0`）；React `19.3.1` |
| 验证方式 | 每个目标在全新隔离依赖图运行 `typecheck` / 395 项测试 / `build` / `check-build`；七个目标还各以独立的 `npx @deepseek-ai/dsh@<version>` 进程、隔离 `DSH_HOME` 和同一 tarball 完成安装、SHA 校验、profile 合成，并实际启动 Web 进程确认页面注入（2026-12-28）。`0.4.0-rc.1` 另在隔离 npx Web 进程用真实 Chrome 完成发送/撤回/重新生成/刷新/文件恢复/冲突拒绝/Shell 提示/只读轮与冷读；其余六版本尚未逐版跑浏览器 GUI 交互 |
| 平台 | Web GUI |
| 扩展点 | `conversation.chat.user-actions`、`conversation.chat.turnTail`、`conversation.input.dock`、`agent/pre-step`、`agent/request`、`ctx.commands` |

## 开发

```sh
npm install
npm test            # node --test，直接跑 TypeScript 源码
npm run typecheck
npm run build       # 产物 lib/ 不入库
```

设计与实现细节见 [docs/design.md](docs/design.md)，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 友链

<a href="https://linux.do"><img src="assets/linuxdo.png" width="24" height="24" alt="Linux.do" align="absmiddle"> <strong>Linux.do</strong></a>

## License

[MIT](LICENSE)
