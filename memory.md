# 交接

## 当前基线

- 当前发布：`0.10.0`（tag `v0.10.0` → `d635670`；npm `latest` = `0.10.0`，`engines.dsh = ">=0.3.0-rc.3"`）。本次发布：兼容契约改为 `engines.dsh: ">=0.3.0-rc.3"`、根开发图升到 `0.4.0-alpha.1`（cordis `4.2.2-alpha.3` / React `19.3.1`）、目标表加入 `0.3.0-rc.5` 与 `0.4.0-alpha.1`，客户端 Remote namespace 改为 `ctx.get()` 双拼写解析（`remote:` 优先，回退 `remote.`）。
- 目标表与契约规则在 `scripts/dsh-targets.mjs`（零外部依赖，CI 在 `npm install` 前就能跑）。本轮四个目标图（`0.4.0-alpha.1`、`0.3.0-rc.3` / `rc.4` / `rc.5`）各自隔离安装后均通过 `typecheck`、360 项测试（359 通过 / 1 Windows symlink 跳过）、`build`；根图另通过 `check-contract`、`check-build` 与 `verify-tarball pack`；真实 `@deepseek-ai/dsh-app-boot` 兼容性求值器对 `0.3.0-rc.3` .. `0.5.0-alpha.1` 全部放行；`test/client-activation.test.mjs` 用真实 Cordis 4.2.2 证明浏览器 bundle 到 ACTIVE。发布验证：main CI run `51522730736` 全绿（contract、build、四个目标图），tag 驱动 Release run `51522730920` 成功；registry `/dsh-redo/0.10.0` 可见，`dist-tags.latest = 0.10.0`，shasum `7b650339ca7a2fd12160b63afc76997e2b7050b8`。
- **真实 DSH CLI / Web GUI 实测（2026-12-24）**：在隔离 `DSH_HOME` 用官方 `npx --yes @deepseek-ai/dsh@0.4.0-alpha.1 plugin --profile web add <tarball>` 安装本轮 `dsh-redo-0.9.0.tgz`（SHA-256 `7bad95f0156851ec78720db6e38a31a52c0982f4114fb315eaae2c2de2ae4de2`）成功，无兼容性拒绝；`dsh web --profile web --no-open --port 0` 启动后页面注入 `__DSH_REDO_BOOT__`，`dsh-redo/client.js` 与 `<style id="dsh-redo-style">` 正常加载。GUI 对本地非官方 Magpie 网关完成真实文本轮：发送 → 模型回复 `OK` → 用户气泡旁出现原生「重新生成 / 撤回」按钮 → 撤回确认 → 该轮隐藏、输入框回填原文 → 刷新后仍保持 → 重发得到 `OK` → 「重新生成」再得到 `OK`；两条 Host 命令均走新的 `remote:commands` 路径。`node scripts/check-sessions.mjs <隔离home>/sessions` 复核 1 个 v4 zstd 日志、58 事件、0 refused。本轮为纯文本轮（`fileChanges === 'none'` 跳过 C2），文件快照/严格文件还原未在真机 GUI 重跑，仍由自动化 C2/index/restore 测试覆盖。
- 协作文件已迁至 `docs/adr/`；[0004](docs/adr/0004-declarative-tool-file-effects.md) 仍是待实施方案，当前代码继续使用显式只读名称策略。

## 下一步

- 按 [0004](docs/adr/0004-declarative-tool-file-effects.md) 设计并实现工具自报文件能力，验证后再删除 ToolSearch 名称兼容和旧的名称总表策略。
- 后续发版按根 `AGENTS.md` 的 tag 驱动流程；不要从旧 `.agents/notes/proposed/` 方向继续写新笔记。
