# DSH target graph and isolated CLI verification (2026-12-27)

## Scope

This pass adds verified dependency graphs for DSH `0.4.0-alpha.2`, `0.4.0-alpha.3`, and `0.4.0-rc.1`. It keeps the existing `0.3.0-rc.3` compatibility floor and the verified `0.3.0-rc.3` through `rc.5` and `0.4.0-alpha.1` targets.

The source of each graph is the matching tag in the read-only upstream checkout at `D:\sudy\github\deepseek-harness`. The Cordis, companion-plugin, and React pins were read from each tag's `vendor/{cordis,group,include,loader}/package.json` and `packages/client/ui-chat/package.json`.

| DSH | Cordis | Companion plugins | React / React DOM |
| --- | --- | --- | --- |
| `0.3.0-rc.3`, `rc.4`, `rc.5` | `4.2.1` | `1.2.1` | `19.3.1` |
| `0.4.0-alpha.1` | `4.2.2-alpha.3` | `1.2.2-alpha.3` | `19.3.1` |
| `0.4.0-alpha.2`, `alpha.3` | `4.2.2-alpha.4` | `1.2.2-alpha.4` | `19.3.1` |
| `0.4.0-rc.1` | `4.3.0` | `1.3.0` | `19.3.1` |

No DSH-facing runtime branch was added. Cordis `4.2.1` still needs the `remote.<namespace>` lookup fallback, while `4.2.2+` uses `remote:<namespace>`. `ToolExecution.host` is present at the supported floor, so its old cast for unsupported DSH `0.2.2` was removed.

## Dependency-graph checks

The root graph is pinned to `0.4.0-rc.1`. The following were run against the root graph:

```text
npm run typecheck
npm test
npm run build
node scripts/check-contract.mjs
node scripts/check-build.mjs
```

All passed. The suite reported 361 tests, 360 passing and one Windows symlink test skipped because the process cannot create symlinks without elevation.

Each target graph was also installed in a separate temporary checkout and ran `typecheck`, `npm test`, `build`, `check-contract`, and `check-build`:

```text
0.3.0-rc.3
0.3.0-rc.4
0.3.0-rc.5
0.4.0-alpha.1
0.4.0-alpha.2
0.4.0-alpha.3
0.4.0-rc.1
```

All seven graphs passed with the same 360 pass / one Windows symlink skip result.

## Isolated npx CLI checks

One plugin tarball was packed once:

- `dsh-redo-0.10.0.tgz`
- SHA-256 `e4ec3e8dbb3e09ce3b1412a60f33aa34ed7d16976e0ad2aafc2bb43a29926476`
- 82,706 bytes

Each requested host used its own `DSH_HOME` below `%TEMP%\dsh-redo-npx-verify-fe7b6f7968f84459ba75ec22ccefa529\hosts\<version>\isolated-home`. In a separate `npx` process per version, the same tarball was installed with `dsh plugin --profile verify add`, its SHA was recorded and checked with `scripts/verify-tarball.mjs`, and `dsh --profile verify --dump-config` confirmed the composed profile contains the `dsh-redo` bundle. No `allow-version` override was used.

| DSH process | Install | Tarball SHA check | Profile composition |
| --- | --- | --- | --- |
| `0.3.0-rc.4` | passed | passed | passed |
| `0.3.0-rc.5` | passed | passed | passed |
| `0.4.0-alpha.2` | passed | passed | passed |
| `0.4.0-alpha.3` | passed | passed | passed |
| `0.4.0-rc.1` | passed | passed | passed |

These checks establish that each exact DSH CLI accepts and composes the same plugin tarball in a separate profile. They do not establish Web GUI activation or a real send/retract/regenerate interaction. No host process was left running.
