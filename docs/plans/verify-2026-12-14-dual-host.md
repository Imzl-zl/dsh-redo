# 双宿主加载与交互验证（2026-12-14，本机 Windows）

目的：用**同一个 tarball** 分别在 DSH `0.2.2-rc.5` 与 `0.3.0-rc.1` 上启动隔离的 Web 宿主，确认插件在这两个宿主里真的被加载并被使用，而不是只通过类型检查。

## 产物

| 用途 | 文件 | SHA-256 | bytes | `lib/client.js` |
| --- | --- | --- | --- | --- |
| Step 2 闭环（旧 manifest，rc.5 需豁免） | `dsh-redo-0.6.2.tgz` | `b0956b376cb1690a3450a52f01d6bef8e4bdb9eb22668863b8fc29361f055b5a` | 67 199 | `8812B079…F76C0ACD` |
| **最终产物（精确 union，rc.5 无豁免）** | `dsh-redo-0.6.2.tgz` | `3752a965080bc2620e2d70e37976e92b93ee5e79c226e428ea418b7409bbc8fe` | 68 181 | `F41ABF8F…9DD983` |

**两份产物不是逐字节相同的 `lib/`，这一点必须说清**：Step 2 跑完整交互的产物
（`b0956b37…`）里 `lib/client.js` 没有“`readAttachment` 字节显式复制”那段；收口轮补上该复制后，
最终产物（`3752a965…`）的 `lib/client.js` 比它多 70 字节，SHA 也从 `8812B07…` 变为 `F41ABF8…`。
此外最终产物还包含更新后的 `CHANGELOG.md` 与 `engines.dsh` 精确 union。因此：

- **完整交互证据属于 `b0956b37…`**（两版 turnTail / input.dock / C2 / 撤回+恢复 / 重新生成）；
- **最终产物 `3752a965…` 只做了安装、SHA 校验、启动加载与 C2 启动行检查**（见下文“最终产物装载”），
  没有重跑完整交互；它相比交互产物只多“图片字节复制”这一处 `lib/` 变化，该复制由
  `test/client-attachments.test.mjs` 的字节断言覆盖，但同样没有在真机图片路径上复跑。
- 在最终文档冻结后再次 `verify-tarball pack`，当前工作树产出**完全相同**的 `3752a965…`（68 181 bytes），
  说明该 SHA 对应的是最终打包树，而不是某个中间状态。

## 环境

| | 0.2.2-rc.5 | 0.3.0-rc.1 |
| --- | --- | --- |
| 启动方式 | `npx --yes @deepseek-ai/dsh@0.2.2-rc.5 --profile verify --no-open` | `npx --yes @deepseek-ai/dsh@0.3.0-rc.1 --profile verify --no-open` |
| `DSH_HOME`（Step 2） | `%TEMP%\dsh-redo-verify\s2-rc5\home` | `%TEMP%\dsh-redo-verify\s2-rc1\home` |
| `DSH_HOME`（最终产物装载） | `%TEMP%\dsh-redo-verify\s5-rc5\home` | `%TEMP%\dsh-redo-verify\s5-rc1\home` |
| 模型 | `magpie` → `http://127.0.0.1:3425/v1`，`nexus/gpt-6.1-sol` | 同 |
| 安装 | Step 2 先 `allow-version`；**最终产物直接 `plugin add`，无豁免** | 直接 `plugin add` |

两个 profile 都是 `--from-default-profile web` 新建的隔离 profile，只加本地 provider/model 与插件；
没有改 `redo-test` / `desktop`，没有复制生产凭据或会话。两个宿主顺序启动/停止，3080 端口未同时占用。

## Step 2：同一 tarball 的完整闭环

### 0.2.2-rc.5（旧宿主）

1. 发「用 write 工具创建文件 `.verify/rc5-e2e.txt`，内容为 RC5-E2E」→ 文件写入，`workspace/changes` 出现。
2. 页面里实际出现 `conversation.chat.turnTail` 的一组动作：消息摘要 + `重新生成` / `撤回`
   （`buttons: ["重新生成","撤回"]`）。官方用户气泡、时间、复制按钮都还在。
3. 点「撤回」→ 确认面板在 `[data-slot="conversation.input.dock"]` 内，位于 contenteditable 上方 22px，
   不在 turn tail 内、不挤底部统计条；C2 证据行显示
   **「这一段的文件快照可读：1 个路径有前态（提交时宿主仍会严格预检路径与副本）」**。
4. 点「撤回并恢复文件」→ `.verify/rc5-e2e.txt` 删除（前态 `absent`）；原文回填 composer，
   `document.activeElement` 是 contenteditable，光标在末尾（`anchorOffset=57`）；整轮 `display:none`；
   **刷新后仍隐藏**（0 个可见用户节点、0 个可见 tail，12 个隐藏行）。
5. 日志（`session-962e9c35…`，35 事件，`check-sessions` **0 refused**）：

   ```
   26 command/run
   27 agent/inbox/spliced
   28 turn/start  {"turn":2}
   29 agent/inbox/spliced
   30 step/start
   31 system/message  replace 8..22  src=[8,9,10,11,17,19,22]  content=0
   32 step/end
   33 turn/end  {"turn":2,"reason":{"kind":"aborted","reason":{"kind":"hook","reason":"dsh-redo/retract"}}}
   34 command/done
   ```

   会话里 turn 1 只有一个 `request/header`，撤回轮**零 `request/header`**。
6. 再发一轮并点「重新生成」：该轮改过文件，确认框正确给出文件选项；点「重新生成并恢复文件」后
   一条命令完成恢复、替换与重发。日志（72 事件、0 refused）里 turn 4 为
   `system/message replace 39..48` → 新 `user/message` → **一条 `request/header`** → `assistant/message` →
   `turn/end{"turn":4,"reason":{"kind":"completed"}}`。撤回/恢复阶段没有额外模型请求。

### 0.3.0-rc.1（当前宿主）

1. 发「用 write 工具创建文件 `.verify/rc1-e2e.txt`，内容为 RC1-E2E」→ 文件写入，turnTail 出现
   `重新生成` / `撤回` 与摘要。
2. 点「撤回」→ 面板同样在 `conversation.input.dock`，距 contenteditable 22px；C2 证据行同上显示
   「1 个路径有前态…」。
3. 点「撤回并恢复文件」→ `.verify/rc1-e2e.txt` 删除（前态 `absent`）；原文回填、焦点在编辑器、
   光标末尾；0 个可见用户节点、0 个可见 tail；刷新后仍隐藏。
4. 日志（`session-7ccd8d65…`，35 事件，`check-sessions` **0 refused**）：

   ```
   26 command/run
   27 agent/inbox/spliced
   28 turn/start  {"turn":2}
   29 agent/inbox/spliced
   30 step/start
   31 system/message  replace 8..21  src=[8,9,10,11,16,18,21]  content=0
   32 step/end
   33 turn/end  {"turn":2,"reason":{"kind":"aborted","reason":{"kind":"hook","reason":"dsh-redo/retract"}}}
   34 command/done
   ```

   撤回轮零 `request/header`。
5. 无文件改动的一轮点「重新生成」→ **没有确认框**，直接重发。日志（61 事件、0 refused）里
   turn 4 为 `replace 40..44` + `replace 39..39` → 新 `user/message` → **一条 `request/header`** →
   `turn/end{"turn":4,"reason":{"kind":"completed"}}`。

## 最终产物装载（Step 3）

- 在**全新** `s5-rc5` profile 中**不加 `allow-version`** 直接 `dsh plugin --profile verify add <最终 tgz>`
  → 成功；`compatibility.json` 不存在（没有豁免记录）；`node_modules/dsh-redo/package.json` 的
  `engines.dsh = "0.2.2-rc.5 || 0.3.0-rc.1"`。
- 在全新 `s5-rc1` profile 中安装**同一个文件** → 成功。
- 两边 `node scripts/verify-tarball.mjs record/check <profile> --tarball <tgz>` 都通过，
  SHA 均为 `3752a965080bc2620e2d70e37976e92b93ee5e79c226e428ea418b7409bbc8fe`；
  两边解出的 `lib/client.js` 都是 `F41ABF8F…9DD983`。
- 两边启动后页面都有：
  - `window.__DSH_REDO_BOOT__ = {schema:1, snapshotRoot:"<各自 home>\\redo\\snapshots", pathSeparator:"\\"}`
  - 资源列表里有 `dsh-redo/client.js`，页面注入 1 份 `dsh-redo` 样式
  - composer 正常渲染
- 两版进程随后停止，3080 端口释放；强停后的 `writer.lock` 用
  `node scripts/store-writer.mjs unlock --token … --root … --yes` 按死 pid 清理，最终 `state: free`。

## Console

交互全程 **0 个 `error`**。每次首次进入会话会出现 **1 条既有 `warn`**：

```
[dsh-redo] session …: the chat Conversation is not assembled (4 loaded events, no nodes),
so a retracted command card cannot be hidden. A view must retain the Session with
`{ facets: { conversation: true } }`.
```

它发生在 Chat 尚未装配、而 `shadowedCommandKeys` 已经读了一次事件窗口的瞬间；刷新后不再出现，
实际 command 卡仍被隐藏（DOM 里 `command/run` 行带 `data-dsh-redo-hidden`）。本次没有把它当错误，
也没有为消除这条提示改动隐藏逻辑。

## 第一次尝试（历史，解释 N5 为什么必须迁移）

同一 tarball 在 rc.5 上最初根本没有 0 个 `dsh-redo` 节点：`conversation.chat.user-actions` 与
`conversation.composer.dock` 在该版本的 SlotMap 里不存在，所以按钮不渲染，只有 Host 半可用。
这就是迁移到两版共有的 `conversation.chat.turnTail` + `conversation.input.dock` 的直接原因；
上面的 rc.5 闭环是在迁移完成后重跑的。

## 仍未覆盖（不宣称已验证）

- Node 24（本机 Node 26）与 CI 的实际两版本矩阵。
- POSIX 路径/符号链接/权限语义。
- 像素级视觉、200% 缩放、读屏、触屏；Lexical 输入法（本次只检查了焦点与末尾光标）。
- 真实语言包/中文 fallback 的完整矩阵。
- 第三方插件接管整个 composer 或整个 conversation 的组合（本插件只在公共座位存在时工作）。
- 跨进程共享同一个 `$DSH_HOME` 的并发写（设计上明确 fail-closed，未做分布式写验证）。
