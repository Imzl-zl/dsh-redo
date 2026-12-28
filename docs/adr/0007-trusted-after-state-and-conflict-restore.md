# 只有当前内容是可信修改后状态时才回退文件

状态：已实施。记录日期：2026-12-28。扩展 [0005](0005-local-restore-safety-and-operation-ownership.md) 第 3 条，不取代其余决定。

## 问题

旧模型只保存操作之前的 `before`，Host 恢复固定传 `overwrite: true`：只要目标还是规划时的同一个文件（`dev + ino` 相同）且用户确认，就写回 `before`。于是

```
原始 A → AI 改为 B → 用户手动改为 C → 点击撤回 → 被覆盖回 A
```

而把 `overwrite` 简单改成 `false`（要求当前内容等于 `before`）又会拒绝正常情况：AI 刚把 A 改成 B 时，当前是 B 而不是 A。

要判断"当前 B 还是 AI 写的"，必须有可信的修改后状态。上游源码（七个目标版本一致）里：

- `fs/observed` 由读工具和写工具都会发出，单独看到它不能证明写入成功；
- `FsVersion` 是**不透明**的 freshness 令牌（`types.ts` 明确禁止消费者解释），不能拆开当身份或摘要；
- 在 `turn/end` 读当前文件可能读到用户之后的修改，不能当作 AI 的结果；
- `tools/execute` 拿到的执行对象与工具体 `exec` 是同一个对象；文件工具成功写入后以它为 `actor` 同步发出 `fs/observed(target, { kind: 'present', version })`（`mutation-result.ts` / `patch/execute.ts` / `tool-str-replace-editor`），删除发出 `{ kind: 'absent' }`。

## 决定

1. **每个 Turn 的每个路径同时记录 `before` 与 `after`。** `after` 只在以下条件全部成立时由内容摘要（或确认的 absent）构成：执行对象身份匹配；该执行解析过该路径的 mutation intent；工具结果是成功；`fs/observed` 的 version 与同一 provider 的 `ctx.fs.stat(target).version` 相等；随后用单句柄稳定读回字节并再次确认 version 未变。任何一步不成立都写显式 `unknown` 与原因（`legacy` / `unverified` / `changed` / `failed` / `large` / `chain-broken`），不伪造 `after`。
2. **一条统一的 before / after / current 规则**（`decideRestore`，`src/restore.ts`）：当前内容等于可信 `after` → 还原 `before`；当前内容等于 `before` → 已恢复，不写；其余 → `conflict`；没有可信 `after` → `unverified`。`RestoreOptions.overwrite` 删除，严格与宽松恢复都走这一条规则。
3. **多轮合并**保留最早 `before` 与最后可信 `after`，但只有链连续（后轮捕获的 `before` 等于前轮可信 `after`）才可信；断链记为 `chain-broken`，不覆盖。
4. **旧索引保留可读、可预览、可提取原始副本**（`readCopy` 不变），但缺少可信 `after` 时默认禁止自动覆盖；C2 证据不再把这类路径计为可还原候选，面板显示不可验证而不是"可还原 N 个文件"。
5. **报告区分** `restored` / `removed` / `already` / `skipped`（`conflict`、`unverified` 等）。严格恢复遇到任何 skip 都不写文件、不提交 surface replacement；宽松恢复只应用能证明安全的路径，并如实报告部分结果。
6. **严格恢复在写入前按磁盘现状重新分类。** Host 保留合并后的快照与范围完整性，在 `agent/request` 里再跑一次 `planRestore`；新的 skip 直接拒绝整次撤回，不写任何文件、不写 replacement。预检之后的文件修改因此不会造成"先还原一部分、再放弃整次撤回"。
7. **插件自身在撤回轮里的恢复写入也被捕获。** 每个严格恢复写入按单条路径在写前采集 `side`、写后记录 `after`（恢复到的状态）；该轮索引因此是可合并的完整链节，之后撤回更早的消息可以穿过它继续合并，而不是因 `selfRestored` 整轮拒绝。旧索引里遗留的 `selfRestored: true` 继续拒绝。

## 备选

1. 只把 `overwrite` 改成 `false`，要求当前内容等于 `before`。
   - 最强理由：改动最小，不需要新状态。
   - 落选原因：AI 正常改完后的当前内容是 B，不等于 A，会把正常恢复全部拒绝。
2. 在 `turn/end` 读当前文件作为 `after`。
   - 最强理由：不依赖 `fs/observed`。
   - 落选原因：读到的是用户可能已经改过的内容，等于把用户修改当成 AI 结果。
3. 把 `fs/observed` 当作写入成功的证明。
   - 最强理由：写入路径上都会发。
   - 落选原因：读工具也发，必须用执行对象身份 + mutation intent + 版本相等来归属。
4. 解析 `FsVersion` 字符串得到 dev/ino/size/mtime。
   - 最强理由：可以少一次 `stat`。
   - 落选原因：上游契约禁止消费者解释令牌，且各 provider 形状不同；这里只做相等比较。
5. 保留一个显式强制覆盖开关。
   - 最强理由：极端情况下用户可能想强制。
   - 落选原因：本阶段没有命令/UI 入口，默认禁止即可；无人使用的破坏性入口是风险而不是能力。

## 后果

- 收益：用户后续修改不再被静默覆盖；AI 正常修改后的恢复仍然可用；重复恢复不重复写盘；不可证明的情况显式降级并拒绝覆盖。
- 代价：每次文件工具成功执行后多一次 `stat` + 稳定读回（受 `maxFileBytes` 上限约束，默认 2 MiB）；旧索引不再能自动覆盖当前工作区。
- 限制：仍不覆盖远端 exec-host、Shell、MCP 的改动；预检/写入前复检到实际写入之间仍有 Node 没有 `openat` 带来的残差竞态（[0005](0005-local-restore-safety-and-operation-ownership.md)）；"轮次之间被外部修改"能观察并如实归类（`chain-broken` / `conflict`），但无法在不引入新外部证据源的前提下区分操作者是你本人、另一个会话还是另一个工具；确认面板的路径级预览与七版本真机验证属于后续 P5/P6。
