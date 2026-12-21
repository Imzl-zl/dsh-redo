# 交接

## 当前基线

- 当前提交为 `d9b5dba`，版本 `0.8.3`。工作树还有未提交改动：确认面板显示未捕获工具名，以及 ToolSearch 的三个入口名加入默认只读兼容名单；尚未提交、推送或发布。
- 本次迁移前的本地验证：`npm run typecheck` 通过；`npm test` 共 356 项，355 通过、1 项 Windows symlink 跳过；`npm run build` 和 `node scripts/check-build.mjs` 通过。该次验证针对当前未提交工作树，不代表新的隔离宿主真机复验。
- 协作文件已迁至 `docs/adr/`；[0004](docs/adr/0004-declarative-tool-file-effects.md) 仍是待实施方案，当前代码继续使用显式只读名称策略。

## 下一步

- 按 [0004](docs/adr/0004-declarative-tool-file-effects.md) 设计并实现工具自报文件能力，验证后再删除 ToolSearch 名称兼容和旧的名称总表策略。
- 发布前重新运行完整验证并核对未提交差异；不要从旧 `.agents/notes/proposed/` 方向继续写新笔记。
