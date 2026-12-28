# 新会话提示词：一个插件同时兼容两个宿主，完成剩余优化

> 历史归档。以下版本、任务与授权只适用于当时的工作。当前计划见 [2026-12-28-rewind-safety.md](../2026-12-28-rewind-safety.md)。

复制下面整个代码块作为新会话第一条消息。完整设计与验收位于[实施计划](<2026-12-13-single-plugin-dual-host.md>)。这里授权的是仓库内源码与自动化实施；真机/profile/发布/高成本动作仍有独立边界。

```text
工作目录：D:\sudy\myproject\dsh-redo

请实际实施 dsh-redo 的“单一插件双宿主兼容与剩余语义安全优化”，不要只审查、返回新计划或继续讨论latest-only/legacy发行线。

先读：
@AGENTS.md
@docs/plans/2026-12-13-single-plugin-dual-host.md
@docs/design.md
@docs/plans/2026-12-13-dsh-0.3-hardening.md
@.agents/notes/AGENTS.md
@.agents/notes/proposed/2026-12-13-single-plugin-dual-host-and-index-query.md
@.agents/notes/proposed/2026-12-13-dsh-0-3-adaptation.md

以新计划 S01–S16 / N0–N7 为唯一主入口，原R1–R10/C1–C2作为回归与不变量对照。新计划明确替代旧计划的latest-only、新版专有user-actions位置和C2“只能等上游”取舍。

我确认：一个仓库、一份业务核心、一套共同UI、一个插件版本、同一个安装包，同时支持 DSH 0.3.0-rc.1 和 0.2.2-rc.5。不拆仓库、不做两个发布线/legacy包或dist-tag、不要求用户选择插件发行线，不写宿主版本探测/try-catch双路径兼容垫片。两目标通过后engines声明精确集合0.2.2-rc.5 || 0.3.0-rc.1，不能直接扩大范围假称支持。前一版指上一在用发布系列代表，不是泛化全部0.2.x。

授权修改本仓库源码、相关测试、开发依赖与锁文件、构建/验证脚本、CI和文档。普通仓库内修改与窄测试无需再次问“是否开始”。工作树已有首轮/收口实现，请保护全部tracked/untracked改动，不reset/checkout覆盖、不按旧HEAD重做；原233项绿测不是新边界的通过证明。HEAD基线0f03d7414551952f5cf80e34d060e7c83f7d0991。

上游 D:\sudy\github\deepseek-harness 只读；基线HEAD bb6cdc38265d7e445b9ae6e18ff025cc918a9b87，旧tag dsh-v0.2.2-rc.5 对应9c2670d3bce5275e0d1610272958121af87787bb。若变化只复核相关接入点，不切换/修改上游、不安装上游全量依赖、不生成配置/cache；已有.scratch/.serena也不动。旧Desktop ASAR只读取证，不操作它。

关键已核实事实：旧0.2.2-rc.5没有conversation.chat.user-actions，但有turnTail/InputDock、runMaintenance/inbox.remove和官方index-inject/global、workspaceFiles文件Remote。新旧组合分别是Cordis4.2.0+React/DOM19.3.1、Cordis4.1.0+React/DOM18.3.1；旧React是发行tag锁定值，仍需实际接线验证。旧dsh-session-store/client-config@rc.5没有制品，不能机械pin所有包，须用旧TestKit匹配的图。现有wiring是fakeCtx，real-loop仍直接apply(ctx as never)，两者都没有独自证明必需inject真实加载。

重点实施（按计划，不遗漏）：
1. 单一产物UI使用两版共有conversation.chat.turnTail追加同样两个动作，明确用户消息摘要/多消息选择；target只从durable messageId解析，不能取tail seq、文本匹配或默认最后一条。确认/运行态/恢复/隐藏协调由共同conversation.input.dock块级座位承接。删除新版专有槽依赖，不恢复整行user renderer覆盖、不抢user.before chain；官方气泡/复制/时间/第三方内容共存。
2. C2由插件自行接线：Host从现有store取真实root，经官方webserver/index-inject的global行给owner最小启动数据，非owner给null；Client通过既有session-ACL workspaceFiles.readBytes读同一boundary/index，共享纯decoder与完整性规则。只报告索引能力证据，Host仍有唯一planRestore/apply。一次确认一次有界query，取消/重连/分页变化/预算不足明确unknown，不猜DSH_HOME、不写workspace manifest、不加探针命令/新Remote/手工RPC/第二账本。
3. 修恢复payload与草稿CAS：显式提交阶段，不能用files存在/数量推断是否已撤回；纯文本与图片在撤回后error/throw都保留；读图失败前不误称已撤回。自动采用核对binding/phase/draftRev/attachments，期间编辑后清空或提交也不得重新获得自动覆盖资格；统一focus→重验草稿→setDraft→核对→attachments，附件只建一次、拒绝可重试/释放。运行中面板有占位，旧恢复内容不得被新操作覆盖。
4. 重生成由已有/redo内部retry/retry-files模式在Host控制提交，复用同一token/恢复路径；最终检查到followup间无await，用户/goal先占位就拒绝而不静默queue。Client不再用prompt('queue')兜底；一键文本体验保留。不新增命令/斜杠菜单项，不把files标志放回prompt；accepted不等于模型完成。
5. 修非空index忽略unknown/coverage、publish丢工具事实、混合file/shell、半轮加载/迟到执行归属、关闭封口/降级与写队列竞态；所有index参与完整性，同一格式不新增账本。digest必须64位SHA-256、读取副本核对size/hash并限制路径/cap。损坏index不能让sweep静默删掉仍可能被引用的副本。
6. plan绑定末级真实身份与父链；现有文件不先truncate，用句柄fstat比对后写，absent独占创建，删除复核，保持一套分类/apply。增加单store进程生命周期writer所有权，第二Host明确不做snapshot mutation；不加heartbeat/TTL。自己的index/object durability与宿主日志fsync分开，取消/I/O回完整partial report、不写replacement、不许诺跨文件回滚或Node缺少openat的绝对保证。
7. 每claim与readers配对释放；每conversation root一只发现observer、每flow一只行级observer，本wrapper内增量发现，不全document扫描/轮询；保留Session代次重挂、goal/整轮/迟到行/命令隐藏。
8. 按真实职责拆Host/Client巨大入口、移除死路径/重复状态/误导注释/双重unknown，不为了缩短文件制造框架。先操作计数基线后优化I/O/observer/sweep，禁止把bundle缩小或历史0.6.2测量当性能倍数。

每个缺陷先补回归并看到正确原因的失败，再修根因。顺序：窄测试→真实Agent/Session/Commands/Slots/Renderer/SessionInput接线→typecheck→插件全套→一次build/pack→双环境加载同一SHA→契约/metafile→独立复审。真实模型次数直接数离线Adapter，成功撤回0、retry接纳后1；只mock不可控外部边界，不mock自己的registries/stores，不用any/双重unknown、弱化或删除正确断言压问题。

两版本依赖必须在独立临时目录/job，用各自DSH/Cordis/React图；不覆盖根node_modules/package-lock、不回滚用户修改。根开发图可以保持当前版。一份权威目标表服务manifest/contract/pin/CI，产物不是各版本重新构建的两份包。旧ui-slots无./client export，共同type imports/augmentation保留根入口；旧图片Uint8Array统一显式复制归一化，不加版本分支。Node24、Windows/Linux、两版真实激活与未声明RC拒绝都要有证据；没跑就明确报未验证。

本阶段先不真机。不得自动commit/tag/push/发布/改dist-tag/版本豁免、升级Desktop、改生产profile/凭据/真实会话。首次双图安装、Node24准备/高成本完整接线、隔离实例或profile变更，先说明精确动作、目录、时间/费用、清理恢复方式并请求确认；网络/native包使估算15–40分钟可能增加，未经同意不启动。窄测试和正常源码工作继续推进，不把真机未授权当源码阻塞。模型验证不走官方额度，端口/网关以当次事实为准。

不实现shell/非默认exec-host远端恢复，不建TTL/localStorage/数据库/持久恢复账本，不新增第二恢复算法；@deepseek-ai产品只作type import，React外部共享。跨文件原子性、host日志fsync、强制刷新未采用payload、第三方替换整个公共面不默许为已保证。

交付逐项列S01–S16及原R/C状态、修复前后命令/退出码/失败原因、同一包的双目标SHA与真实激活/UI范围、性能计数/净删除、兼容集合、剩余降级与未验证项。像素、Lexical、真实语言fallback、真机、Node24/CI未跑就明示。对应实现与承诺验证未完成前所有决策保持proposed，不再宣称“全部完成，只差真机”。
```
