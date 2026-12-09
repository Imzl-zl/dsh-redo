<div align="center">
  <img src="assets/logo.svg" width="112" height="112" alt="dsh-redo logo">
  <h1>dsh-redo</h1>
  <p>编辑或重试已经发出去的用户消息，并原地重新生成——不新建会话、不重开对话。</p>
  <p>
    <a href="https://www.npmjs.com/package/dsh-redo"><img src="https://img.shields.io/npm/v/dsh-redo?style=flat-square&color=CB3837" alt="npm version"></a>
    <a href="https://www.npmjs.com/package/dsh-redo"><img src="https://img.shields.io/npm/dm/dsh-redo?style=flat-square" alt="npm downloads"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3da639?style=flat-square" alt="License: MIT"></a>
    <img src="https://img.shields.io/badge/DSH-0.2.x-4D6BFE?style=flat-square" alt="DeepSeek Harness 0.2.x">
    <img src="https://img.shields.io/badge/platform-web-6B7280?style=flat-square" alt="Platform: web">
    <img src="https://img.shields.io/badge/plugin-cordis-8B5CF6?style=flat-square" alt="Plugin: cordis">
    <a href="https://github.com/Imzl-zl/dsh-redo/actions/workflows/ci.yml"><img src="https://github.com/Imzl-zl/dsh-redo/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  </p>
</div>

---

## 这是什么

DSH 的会话是只追加的日志，消息发出去就没有"改一下再发"的入口。**dsh-redo** 把这件事补上：选中任意一条
自己发过的消息，**当场撤回**它和它之后的所有内容（模型上下文、界面、刷新之后都是如此），然后把原文放回输入框。

- 消息发错了（错字、贴错内容、图配错）→ 撤回，改完重发。
- 回答不满意或渠道抽风 → 重新生成，原样再来一次。
- 想换个问法继续同一段对话 → 从任意一条消息撤回，后面的内容作废。

## 功能

- **撤回（立即生效、不可撤销）**：点一下先确认，确认后这条消息、它的回答、工具卡和之后的所有轮次一起从
  对话里消失，模型上下文同步回到这条消息之前；原文和图片立刻放回**底部输入框**，**光标也一起回到输入框**
  （可以直接接着打字）。想改完重发就直接发普通消息，不想发就不管它。
- **重新生成**：原样重发，一键，不经过输入框。
- **文件也能回去**：撤回时可选「仅恢复文件」或「撤回并恢复文件」，把这一轮（以及之后每一轮）文件工具改过的
  内容还原、新建的文件删除。终端命令改的文件无法自动还原，界面会写明。**恢复不了就不会撤回**：命令先做只读
  预检，任何注定失败的文件都在动盘前拒绝，日志里不会多出一个空轮次，对话也不会被提前撤掉。「重新生成并恢复
  文件」同样先跑这条严格恢复，成功后才发新的请求。
- **图片跟着走**：存的图读回字节、重新挂成草稿。
- **破坏性操作有确认**：撤回永远先问一句；「之后还有几轮会被撤掉」按真实轮次数（含 goal 轮）说明。
- **生成中禁用**：回答还在生成时按钮置灰，先把当前回答处理掉。

## 安装

需要 DSH `>= 0.2.2-rc.1 < 0.3.0`，在 Web GUI 里使用。发布物已含构建好的 `lib/`，不需要自己 build。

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

1. 鼠标移到任意一条**自己发的消息**上，气泡下方出现 `复制 / 重新生成 / 撤回`。
2. **撤回**：确认后这条消息和之后的内容立刻消失，文字与图片回到输入框，光标也回到输入框。
3. **重新生成**：有后续轮次或改过文件时先确认，否则一键直发；选「重新生成并恢复文件」时先把文件还原，
   再发新的请求。
4. 输入框里改完按发送即可——那是一次普通发送。

撤回用的是原生 composer 回填，`@` 引用、斜杠命令、图片预览、Esc 撤销都是原生行为。

## 限制

- **撤回不可撤销**：即时生效，刷新也不会回来（模型上下文里同样已经没了）。想反悔只能重新发一遍。
- **终端命令改的文件撤不回来**：只有文件工具（`write`/`edit`/`apply_patch`/`str_replace_editor`）的改动
  有快照，shell 改的内容不在其中；命令会明说，不会假装恢复成功。
- **文件附件不支持**：带文件的消息两个按钮置灰，避免静默丢内容；图片不受影响。
- **日志里仍留着原文**：会话是只追加的，撤回是追加一条遮蔽记录，不是删除。模型和界面都已生效，
  但用脚本回放日志仍能看到被撤回的那条文本。
- **很久以前的重写可能不再隐藏**：界面上的隐藏依赖已加载的会话窗口；一次很早的替换若已落到窗口之外，
  刷新后旧消息会重新显示（模型上下文仍然正确）。

## 兼容性

| 项目 | 说明 |
| --- | --- |
| DSH | `>= 0.2.2-rc.1 < 0.3.0`，基于 `0.2.2-rc.2`（cordis `4.1.0`）验证 |
| 平台 | Web GUI |
| 扩展点 | keyed slot `conversation.chat.node`、`agent/pre-step`、`agent/request`、`ctx.commands` |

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
