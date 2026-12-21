# 工具速查

以下命令均在仓库根运行；先读 `package.json` 和 CI 确认当前入口，不要把局部结果当作发布验证。

## 日常验证

```text
npm run typecheck
npm test
npm run build
node scripts/check-contract.mjs
node scripts/check-build.mjs
```

快速后端测试可显式加超时：

```text
node --test --test-timeout=60000 "test/*.test.ts" "test/*.test.mjs"
```

## 兼容目标与依赖图

```text
node scripts/pin-dsh-deps.mjs --target <dsh>
```

该命令只按 `scripts/dsh-targets.mjs` 的目标表钉开发依赖和类型；用完恢复 `package.json` 与 `package-lock.json`，不要把兼容目标的锁文件混回根图。

## 快照产物验证

```text
node scripts/verify-tarball.mjs pack [--out <dir>]
node scripts/verify-tarball.mjs record <env> --tarball <tgz>
node scripts/verify-tarball.mjs check <env> --tarball <tgz>
```

同一版本在多个宿主环境安装时，必须核对同一份 tarball 的 SHA，不能只比较版本号。

## 会话日志与故障排查

```text
node scripts/check-sessions.mjs <目录或文件>
node scripts/dump-session.mjs <session.v4.jsonl.zstd>
node scripts/hidden-turns.mjs <session.v4.jsonl.zstd>
node scripts/store-writer.mjs status [--root <store>]
```

`store-writer.mjs unlock` 只在人工确认持有者已死且没有其他写者后使用；不要自动清锁。

## 发布

正常发布只走 tag 驱动的 CI。需要手工操作时先读根 `AGENTS.md` 的发版限制；不要提交手动临时 token。
