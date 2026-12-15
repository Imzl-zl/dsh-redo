# Agent Note: 一个插件产物支持两个宿主，查询同一索引而不复制恢复

Status: archived

> **已归档（取代指向）**：本篇中“放弃 `user-actions`、两版统一使用 `turnTail` 作为唯一动作入口”的 UI 选位决策已由 [implemented/2026-12-14-capability-slot-and-confirm-policy.md](<../implemented/2026-12-14-capability-slot-and-confirm-policy.md>) 取代（改为基于 `slots.inject('conversation.chat.user-actions')` 声明生命周期的能力驱动选位 + `turnTail` 自动兜底）。原单包双宿主契约、C2 同源索引与全部文件安全不变量继续有效；正文历史结论保留不改写。

> 本篇记录用户追加的“单一插件版本、单一安装包同时兼容最新与上一在用宿主”及插件自行实现 C2 的取舍。具体目标、问题台账、接入点、验证与授权见[后续实施计划](<../../../docs/plans/2026-12-13-single-plugin-dual-host.md>)；本次只改文档，不代表源码或双版本已通过。原[适配提案](<2026-12-13-dsh-0-3-adaptation.md>)仍为 proposed，涉及版本窗口、专有动作槽和 C2路径的决定由本篇替代；不归档为已经实施的历史。

## Problem

只保最新宿主会把不愿升级的用户排除；维护多个插件包/发行线又让用户承担选包、切标签和升级路径的认知成本。与此同时，旧宿主没有新版专有 user-actions 槽，单改 engines 不会得到真正兼容。需要把兼容范围、UI共同公共面与构建产物绑定成一个可验证承诺，而不靠运行时版本探测。

快照查询还存在另一种误推断：有文件读取 Remote，却不知道 DSH_HOME，就被认定只能猜路径、写工作区 manifest 或等待上游。实际上官方带 Peer 的启动注入能在 owner 页面传递插件自己的实际 store 根；它不等于执行授权，也不应传第二份快照账本。Client 所能查证的索引状态与 Host 执行前的路径/副本/权限分类也必须分开。

## Decision

选择**单仓库、单业务核心、单套共同 UI、单插件版本与同一 tarball**。两宿主的支持集合由一份构建/测试目标表约束；产品代码不按版本分支，不维护 legacy 发行线。

共同 UI 使用两版都有的 turnTail list 与 InputDock块级面；放弃新版专有“把 redo 插在气泡图标行”的位置约束，官方 user renderer、复制/时间、user.before 与第三方 user-actions照旧保留。动作对象必须由 durable messageId解析；一轮多消息需清楚选择，不能猜 tail seq或最后一条。

C2选择官方 index-inject的global行传最小 owner-only启动信息，再经官方Session授权文件只读接口读取**同一份**index/boundary，共用纯解码/完整性 reducer。Client只报告索引能力证据，Host继续拥有唯一 planRestore→applyRestorePlan。非owner、断连、读预算或证据不足时有明确unknown出口；不为此复制恢复分类。

准入门槛：

1. 两宿主分别按自己的DSH/Cordis/React依赖图完成类型/业务回归/真实插件激活，安装或加载的是**同一个最终tarball SHA**。
2. manifest只准入确切验证集合；不把后续RC、全部历史系列或 devDeps声明等同于验证。
3. 没有旧/新专有UI双入口、宿主版本判断或多发行线；公共挂点中官方与第三方内容不被替换。
4. bootstrap只传插件实际store根给owner，非owner不获配置/凭据；读取仍走官方Session ACL，零session事件/模型/草稿。
5. 索引地址、decoder、coverage与范围规则只有一份；Client不伪称已经验证Host路径或副本hash。
6. 剩余恢复payload、草稿CAS、完整性、末级身份、发布/回收和操作结算问题各有当前工作树红先回归，不能以历史绿测替代。
7. 真机、像素/Lexical、跨进程、durability的能力与证据边界如实披露；未满足承诺时不迁implemented。

## Alternatives considered

1. 只维护最新精确宿主。
   - 最强理由：验证图与接入点最少，适合快速变化的RC。
   - 为何被否：用户明确要求让上一在用宿主的用户继续得到同一版插件的安全改进，最新-only不满足产品目标。
2. 一个仓库共享核心、两个构建/发布线或 legacy包。
   - 最强理由：可以分别使用新版专有user-actions与旧版turnTail，避免运行时版本判断，API适配范围小。
   - 为何被否：用户明确要求一个插件版本、一个安装包；选tag/包和切升级线的成本不可接受。这个建议撤回，不作为默认退路。
3. 继续新版user-actions，并对槽存在性/宿主版本做自动fallback。
   - 最强理由：新版保留原图标位置，旧版可选共同挂点，单tarball可包装两条展示路线。
   - 为何被否：会留下运行时双路径与资源/展示接管逻辑，违背当前不增加兼容探测垫片的约束；两个公共座位并存还可能重复按钮。统一共同挂点更容易真实验证。
4. 恢复 keyed user cell覆盖，或占用user.before chain。
   - 最强理由：能在原用户气泡旁直接控制布局和确认位置。
   - 为何被否：重新拥有官方renderer职责，容易替换官方复制/时间及其他插件；chain也不能保证所有第三方decorations共存。
5. 用同步Config或session projection自动传snapshotRoot。
   - 最强理由：可通过宿主既有状态图把值交到Client，并潜在支持实时更新。
   - 为何被否：旧目标没有client-config，同步机制不接受现有纯standard-schema，Volatile无公开setter；人为补native metadata/私有symbol增加契约负担，projection又应是日志派生模型。共同官方启动注入已经足够，不保留第二默认路径。
6. 在工作区写manifest、猜DSH_HOME或增加查询命令/自定义RPC。
   - 最强理由：容易定位索引或复用现有执行通道。
   - 为何被否：工作区文件产生git噪音和一致性负担；猜路径不可靠；command会写lifecycle事件，自定义RPC需另一权限/协议实现。官方global注入与Session文件Remote无需这些代价。
7. Client复制Host预检并把“可恢复”算到完全一致。
   - 最强理由：确认可以提前显示路径、权限与副本的最终结果。
   - 为何被否：官方文件metadata不足以等价复用Host父链/写权限和句柄身份；第二份算法会漂移。索引证据足以改善确认，最终执行继续严格预检。

## Consequences

- 收益：用户只安装/更新一个包；上一宿主无需升级即可获得同一安全优化。维护者保留一份核心/一套UI，通过两环境验证同一产物，不随每个RC复制源码。C2可由插件自己完成，没有工作区噪音或第二账本。
- 代价：按钮统一移到有对象摘要的轮末公共区；需要处理多消息轮次。双环境及两种React仍有测试成本，旧依赖图不能机械钉版。owner能在页面中读到最小store路径；bootstrap不是实时通道，重连/配置变更需要刷新或明确unknown。
- 保留边界：Client的available是索引证据，不是Host路径/副本真实性保证；多文件回滚、恶意父目录瞬时换点、宿主日志fsync、强制刷新未采用payload不能被默许成已保证。
- 撤销条件：若任一目标移除共同公开挂点，或同一产物无法通过两环境真实接线，必须带具体失败证据重新与用户确定窗口/展示契约，不能偷偷拆包或退回latest-only。
- 与旧决定的关系：原性能决定仍约束窗口复用、单flow观察、同一恢复分类与保留语义；本篇仅替代未落地提案的版本/展示/C2取舍，原 R/C 安全不变量继续有效。
