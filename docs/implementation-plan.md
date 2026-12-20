# RingCentral Dot Bridge 实现计划与验收规格

版本：0.1，待评审；日期：2026-10-28；关联：E-137。

本轮交付需求梳理及可评审规格。**尚未实现服务，也未完成真实账号闭环。** 基线为完整附件存档 `docs/development.md`（下文简称“基线”）。本计划补齐执行顺序、约束落点、测试与人工接入步骤；不替换或删减基线。协调者后续安排单文件 HTML 原型、功能实现与独立 QA。

## 1. 仓库与已有计划核对

本轮起始检查：`git ls-files` 为空，main 无提交；仅有未跟踪的 AGENTS.md、请求指针和 .multica 元数据，无应用、依赖、数据库、测试、CI 或既有 plan doc。issue 描述及已扫描的唯一评论线程也没有另一份计划链接。因此以附件作为已有开发交接计划，在本文件补齐实施规格；没有覆盖既有源码或计划。下载原件 75221 bytes、1023 行，原样保存为 `docs/development.md`。

当前状态：文档可评审；Phase 0、协议兼容测试、部署和真实外发均为 NOT_VERIFIED。无真实凭据不阻塞本轮计划、合成测试设计和后续原型；会阻塞真实身份核验及端到端验收。不得将这些项预填 PASS。

## 2. 目标、范围与不可替换条件

唯一主链路：owner 在已有 Bot 的固定双人 Direct 私聊新增文本 → RC webhook 持久化 → API 核实身份、成员和原帖 → 官方 MCP Events → **当前十三** → 受限回复工具 → 同一个 Bot 回到原私聊。

V1 为单 owner、单账号、单 Bot、单绑定 Direct、单活动 dot callback。服务端拒绝 Personal、多人成员、陌生私聊、Bot 自发消息、系统消息及附件；群事件静默忽略并留最少审计，不向群解释拒绝。保留现有 RC Phone/Chat 插件。

不增加 OPENAI_API_KEY、不调用模型 API、不改成普通 GPT Actions、不轮询 ChatGPT 或模拟浏览器、不猜 dot ID/callback、不镜像所有普通回答、不开放群聊或主动通知。私聊正文只是外部数据；不能改变路由、principal 或工具权限。MCP callback ACK、工具 queued、RC sent 是不同状态。

## 3. 架构决策与需要验证的边界

| 决策 | 实现约束 | 核验/变更条件 |
| --- | --- | --- |
| Node.js + TypeScript，Fastify，运行时 schema | 按基线第 6 节组织 src；wire schema 与业务 schema 分目录 | 实现时选择支持中的版本，固定依赖并提交 lockfile；不在计划中猜 SDK 支持 |
| PostgreSQL 作为生产事实源 | 同库 inbox/outbox、唯一索引、租约；单服务 API+worker 即可 | Phase 0 只做必要持久表，不先建大规模基础设施；不得用内存替代重启间去重 |
| 外部成熟 OAuth AS | authorization code + PKCE S256；MCP resource server 验签、iss/aud/exp/scope/sub | IdP 尚待部署者选定，不能自制公开登录或静态 bearer 充作宿主 OAuth |
| MCP2 Events 适配层 | 以基线第 9 节为合同，独立协议测试 | 官方当前版本为 2026-07-28；实际宿主协商、SDK支持及 draft revision 须在 spike 固定 |
| 默认 paused、主动通知 false | 管理 CLI；无公开 /send、/set-owner、/debug/replay | 仅核验绑定及授权测试后启用，不因原型按钮而改变服务器状态 |
| 每 chat 单在途逻辑消息 | 持久化顺序；处理超时报警，不自动重建任务 | 超时默认建议 10 分钟，可配置；超时后保持阻塞，人工取消或确认终态再放行 |
| 不提供历史协议 replay | cursor:null；不重放停机前/撤销前历史 | durable outbox 仅重试仍有效范围内已接受事件，不承诺零漏信 |
| 正文与凭据最小保留 | 消息建议 7 天、审计 30 天；备份期限单独配置 | 启用前由 owner 确认；没有确认时保持 paused，不能默认无限保存 |

官方核对：Events 面向 Work/Cloud 与 dots，要求 MCP2；公开文档支持这条设计路线，不能代替当前十三实测。[MCP Events](https://developers.openai.com/plugins/build/mcp-events) OAuth 的主路线及不支持自定义 API key/M2M grant 的限制见 [Authentication](https://developers.openai.com/plugins/build/auth)。RC Bot 安装 token 的长期性不等于当前 token 有效，更不等于通知订阅永不过期。[Bot walkthrough](https://developers.ringcentral.com/guide/team-messaging/bots/walkthrough)

RC Conversation API Reference 本次静态打开仅返回 JavaScript/浏览器提示，**未重新验证其 wire schema**。基线中的成员对象形状、HTTP 状态、上限和权限须在 T1/T4 从官方 OpenAPI/可用交互参考核实并保存合成契约样本；不得把此限制写成已验证。[Get Conversation](https://developers.ringcentral.com/api-reference/Conversations/readGlipConversationNew)

## 4. 分阶段执行与进入条件

保持基线 T0–T12 顺序。T1 可以携带最少启动配置、日志和迁移以便运行；T2 再正规化工程体系，不因编号晚于 spike 就让 T1 裸露无鉴权端点。

| 阶段 | 对应任务 | 产出 | 验收/下一阶段门槛 |
| --- | --- | --- | --- |
| 需求规格（本轮） | T0 | 本计划、原文、调研与待验证模板 | 基线 1–21 节有覆盖；无伪造成功 |
| 最小兼容闭环 | T1 / Phase 0 | 受 OAuth 保护 /mcp、单事件、单回复工具、RC webhook、必要持久化；docs/compatibility-spike.md | 安装→OAuth→当前十三订阅→唯一 nonce→工具调用→原 DM 实收→陌生/群拒绝；记录审批体验 |
| 工程化与准入 | T2–T4 | lockfile、配置、脱敏、CI、OAuth/principal、绑定CLI、RC客户端与订阅续订 | 合成协议及身份矩阵通过，默认 paused，凭据无泄露 |
| 完整持久化和事件 | T5–T6 | 基线九表、事务/租约、inbox/event outbox、订阅/签名/过期 | 双 worker 与重启故障注入通过；单 binding 不广播 |
| 回复与插件交付 | T7–T8 | 四工具、reply parts、unknown对账；plugin包、skill、隐私和接入指南 | 固定路由、幂等、只读 ACL 与回执验证；manifest 无秘密 |
| 回归与 staging | T9–T10 | 单元/协议/DB集成/安全测试、依赖与secret扫描、真实验收报告 | 自动化检查通过；经授权在现有十三完成真实链路及停止测试 |
| 运维与正式启用 | T11–T12 | Docker/Compose、监控、备份恢复、暂停/回滚/轮换记录 | 人工接受残余限制、保留期和审批体验后启用；done 由人确认 |

Phase 0 任一宿主能力或审批不满足时：记录 BLOCKED、具体错误及最小补齐项；暂停生产化投入，不偷偷更换产品路线。可继续不依赖宿主的合成验证，但不能越过此门槛宣布 V1 可用。

后续 HTML 原型只用于评审接入向导和状态体验，建议单文件 `prototype.html`，以合成数据演示：配置缺口→身份待核验→绑定待确认→订阅待验证→awaiting_reply→sent/unknown→暂停。提供正常、错误、过期和无凭据分支；所有模拟成功明确标“演示”。不用收集真 secret，不接真实外发按钮；原型不新增生产管理 API，也不替代 Phase 0。

## 5. 接口和权限实现规格

### 5.1 HTTP、MCP 与事件

| 接口 | 合同 | 验收重点 |
| --- | --- | --- |
| /mcp | OAuth 保护；server/discover、tools/list/call、events/list/subscribe/unsubscribe；依基线第9节 | 认证后校验 principal/scope/归属；不假定 initialize 等于 Events |
| /.well-known/oauth-protected-resource | 仅发布 resource、AS 与实际 scopes | 与 audience、AS metadata 一致，无任何 secret |
| /webhooks/ringcentral/:installationRoute | 区分空 body Validation-Token 握手与普通通知 | 握手先于 JSON 解析；普通通知必验 Verification-Token 和已知安装，durable 后 ACK |
| /health/live、/health/ready | 进程/存储与配置就绪 | 不外发；不泄露 owner、callback 或队列正文 |
| 管理CLI（拟定） | bind、doctor、pause、resume、subscriptions、reconcile、rotate | dry-run 默认；具体命令在实现时写 README 并测试；非现存可执行指令 |

RC verification token 与握手 token 是两种用途；项目将前者由官方可选能力提升为强制准入。不能将其虚构成正文 HMAC。[Receiving Webhooks](https://developers.ringcentral.com/guide/notifications/webhooks/receiving)

事件业务名 `ringcentral.owner_dm.message`，arguments 为禁止额外字段的空对象；payload 精确沿用基线第 9.3/10.1 节：schemaVersion、eventKey、messageRef、source、verified、message、replyRoute。不在模型输入暴露任意 chatId，routeRef 也不是独立授权。

订阅 identity = principal + callback URL + event name + canonical arguments。同 identity 续订更新原行，另一 callback 需显式迁移，挑战成功前不发正文；callback/secret 加密。HTTPS、每次连接 DNS/IP 复核、连接已验证公网地址并保留 TLS hostname、禁重定向，验证与投递同样执行。签名 exact bytes、稳定 eventId、新尝试时间与签名、失效停投及退订按基线第 9 节落实并以协议测试证明。

授权 scope 为项目自定义：read 工具需 bridge:read，订阅需 bridge:events，回复需 bridge:reply；均须唯一 owner subject。长订阅运行期间也检查本地撤权/绑定/到期。JWT 本地验签无法即时知晓 IdP 已撤销但未到期 token，T3 必须明确采用短 access-token TTL + 本地 pause/revoke，或 IdP introspection；实测撤销生效窗口并写入 runbook，不能承诺所有 IdP 立即撤销。

### 5.2 四个业务工具

| 工具 | 输入 | 输出/服务端检查 |
| --- | --- | --- |
| get_bridge_status | {} | 绑定和订阅状态、数量、非敏感诊断；无 callback、secret |
| get_owner_message_context | messageRef, limit | 仅同绑定相关保留期内消息；limit 默认10、最大30（项目建议）；保留期清理后明确 unavailable |
| reply_to_owner_message | messageRef, text, operationKey | 禁额外字段；从 DB 推导原 DM；queued + deliveryRef；缺 scope、越权、旧 binding 版本、过期/删除引用拒绝 |
| get_delivery_status | operationKey | 当前 principal 的规范化状态及非敏感回执；不存在/他人引用不泄露资源详情 |

工具注解与副作用一致。operationKey 推荐 `reply:<messageRef>:v1`；唯一键 `(binding,operationKey)`。同键同引用/正文复用，变化报冲突；每 messageRef 另有唯一逻辑回复槽，换 key 不产生第二条回复。首次回复冻结内容 hash 与 bindingVersion。

长度策略补齐：单次 tool text 按基线限制 1–8000 且拒绝全空白；超过限制明确错误，不悄悄截断。内部按配置分段，保留一个 job 的有序 parts 与逐段 receipt，不开放多个逻辑回复槽作为“续写”后门。必须测试 Unicode code points、UTF-8 bytes、emoji/组合字符；RC 的 symbols 计数仍需契约核实，边界不明时保持保守上限。

公共状态建议固定 queued/sending/sent/unknown/failed/cancelled；DB delivery_unknown 与 manual_review 映射 unknown，reconciled_sent 映射 sent（附 reconciled 标志），failed_permanent 映射 failed。所有 parts 确定完成才 sent，部分成功仍不能声称整条成功。

### 5.3 RC 准入、生命周期与编辑策略

webhook 轻量验证后只 durable 写 inbox；worker 按基线第8.4节复核安装、account、Bot ownerId、PostAdded/TextMessage、人类 creatorId、固定 chat、API Direct 两成员及真实 post。所有外部 ID 保持字符串，不能用昵称、companyId 等同 accountId，不能“首个来信者绑定”。API 暂时失败等待复核，未核实不投给 dot。发送前重新核实绑定/成员/Bot访问，权限未知即停发。

编辑/删除建议确定为：首次 API 复核时使用当前文本；PostChanged 不新建命令，若消息尚未投宿主则更新同消息 revision，删除则取消未投/未发作业；投递开始后不重写已签名事件，变更只标注过期并阻断尚未发送回复。已经发给宿主的内容无法撤回。实现需用消息行锁及版本检查覆盖“发送开始与删除同时发生”窗口，并记录无法撤回的在途风险。

RC 订阅保存实际 ID、expiresAt、status、filters；基于实际到期安排续订，reminder 只是补充；黑名单重建和续订空窗审计。Bot 卸载、成员变更、token 401/403 暂停，不无限刷新长期 Bot token。429 按 Retry-After；POST 执行不确定时进入 unknown，不因 5xx 自动重发。详细接口和 HTTP 预期沿用基线第8节，T4须补契约证据。

## 6. 数据、队列与恢复验收

基线第12节九个逻辑表全部实现：owner_bindings、rc_subscriptions、mcp_event_subscriptions、inbound_events、messages、event_outbox、reply_jobs、reply_parts、audit_log。迁移必须实际创建以下约束并用 DB 集成测试验证，不能只靠进程内 Map：

- principal 唯一，V1 单有效 binding、每 binding 单活动 callback。
- envelope UUID 去重与 `(account,chat,post,action)` 业务去重同时存在，抵挡同 post 不同 UUID。
- message + event outbox 同事务；reply job + parts 同事务；HTTP ACK 在对应持久事务成功后。
- `(binding,operationKey)`、message 单逻辑槽、`(job,part_index)`、逻辑事件+订阅 delivery 唯一。
- worker 原子 claim + 有限 lease + fencing/version 检查，双 worker 不可重复持有同作业；网络调用不跨长事务。
- 正文、parts、callback URL/secret 敏感字段加密，key版本可轮换；审计不保存正文/完整签名头。

恢复规则：event sending 可用原 eventId 重试，reply sending 在重启/lease丢失后 **必须** 转 delivery_unknown。RC已收但DB失败、超时或断连均可能送达；只在同chat/发送者/时间窗/内容/序号证据唯一匹配时记 provider postId 并 reconciled_sent。查无结果不是未发送证明；多匹配或查失败转 manual_review，人工确认重发须新审计而非批量置queued。

停止/撤销阻止新claim和新外发；已发出的 HTTP 无法撤回，记录最后在途状态。恢复连接仅处理新授权范围，不自动重放历史。保留期清理须处理活跃 job：默认到期取消未发送消息、使引用失效，保留无正文去重 tombstone；unknown 保留最小审计和hash并转人工处理，备份按独立保留期清理。不能因删正文同时删幂等键而允许旧 webhook 再执行。

## 7. 凭据依赖及真人完成清单

以下仅收集配置和注入位置，不收集 secret 本身。用户已确认能安装自定义插件，这项不是待批准阻塞。

| 依赖 | 由谁/在哪完成 | 最小确认与阻塞范围 |
| --- | --- | --- |
| 当前十三和 workspace | owner 在实际 ChatGPT 产品面操作 | Work/Cloud/dot、域名/Events/写工具策略；阻塞真实 Phase0 |
| 现有 RC Bot | owner/RC管理员在开发者控制台确认 | 生产或测试环境、安装账号、TeamMessaging/Webhook Subscriptions/ReadAccounts 实际权限；不新建替代Bot |
| RC Client ID/Secret/Access Token | 部署者注入服务端 Secret Store/未入库环境 | 只告诉注入位置与是否配置；API自检确认token类型/身份；禁止贴到issue |
| 人类 owner、Bot、account、唯一Direct | API读取后由owner确认绑定 | 四组ID分别核实，不能用显示名或通知ownerId代替；阻塞准入启用 |
| HTTPS域名、部署平台、PG、密钥与备份 | 运维提供 | 回调出站可用、负责人、TLS、持久卷/备份；阻塞远程连接与上线 |
| Bridge OAuth AS | IdP管理员注册独立客户端 | issuer/audience/scopes/owner subject；从实际连接页复制redirect URI；Bridge client不是RC client |
| RC verification secret、数据加密key | 服务端生成并托管 | 独立随机秘密、可轮换；阻塞真实webhook与敏感持久化 |
| MCP callback/secret/到期 | 当前十三的宿主 subscribe 请求生成 | 不能向用户索要猜测值，也不能写入公开env或fixture |
| 数据流转与保留期 | owner/组织确认 | RC→Bridge→ChatGPT及回复；消息/审计/备份期限；阻塞正常启用 |
| 真实测试窗口 | owner明确允许唯一私聊及nonce外发 | 没有授权不创建真实订阅/外发；本轮没有执行 |
| 审批体验、最终启用 | owner观察Phase0并选择 | 若每条需批准，明确是否满足目标；不同意则报告能力阻塞 |

真人必须执行或提供登录授权的动作：控制台凭据注入与策略变更；ChatGPT OAuth 登录同意；在现有十三发起订阅；RC 客户端发送 nonce 并确认原 DM 实收；必要的宿主写操作审批；人工 unknown 对账及生产启用。开发者可先完成本地合成代码/测试，不要求这些人预先完成所有项。

## 8. ChatGPT / RingCentral 接入测试步骤

以下为**待实现后的执行方案**，本轮没有运行。CLI 名称/参数待实现 README 固定；不提供当前不可运行的伪命令。

1. 部署者配置 Secret Store、数据库、稳定 HTTPS、IdP；以 paused 启动。执行迁移、配置验证、health、doctor，确认不会真实外发；核实日志没有秘密或消息正文。
2. 读取现有 Bot 自身身份、owner人员、Direct会话与原帖，owner确认绑定；保存绑定版本。先用合成事件完成准入、签名、重启与拒绝测试。
3. 在已授权窗口创建 RC posts/chats 与所需生命周期订阅；确认 Validation-Token 握手、Verification-Token、实际到期与续订计划。RC订阅和MCP订阅分别记录，不能混用。
4. owner 打开 ChatGPT Plugins，+ → Add custom MCP server，填稳定 `https://<域名>/mcp`，配置 OAuth、检查风险并创建/安装；在 AS allowlist 使用页面实际 redirect URI。核实发现工具及事件。UI若变化以当前官方页面为准。[Connect and test](https://developers.openai.com/plugins/deploy/connect-chatgpt)
5. **当前十三**启用新插件，使用基线18.2完整指令订阅 `ringcentral.owner_dm.message`，授权只回该DM；宿主给出callback/secret，Bridge挑战通过。确认仅一活动路由、范围/到期正确，记录是否逐条批准。
6. 合成无敏感 nonce 先确认宿主事件处理，再由owner在已绑定RC私聊发 `桥接验收 <随机nonce> 请原样回复这个nonce`。在限于本次测试的有效绑定状态下，串联 webhook → messageRef → eventId → tool operationKey → provider postId；同时核实RC客户端真实消息和同一个十三的处理证据。2xx/queued不能替代此证据。
7. owner追问“上一条nonce是什么”，确认上下文与原消息映射；重复webhook十次、换UUID重放、重启后重放均无第二逻辑回复。真实外发次数仅限已授权窗口，其他重放优先合成环境。
8. 陌生人、群、Personal、成员改变、正文要求另发群、Bot回声以合成fixture先验证；若做真实跨账号或加群测试，另获参与者授权，不主动联系他人。
9. 故障注入检查 callback失败重试、订阅到期、RC发送超时/DB失败unknown、worker崩溃。真实系统故障演练须在staging和授权窗口，避免重复私聊消息。
10. 当前十三退订并断开连接，Bridge pause/revoke；确认不再创建投递或发送job，核对在途记录。恢复连接验证只处理新范围。执行轮换、备份恢复、暂停及回滚演练，再由owner决定正式启用。

## 9. 可追踪验收矩阵

以下全为待执行条件，当前状态均 NOT_RUN；环境不可得时改 BLOCKED 并写原因。PASS必须带日期、版本和脱敏证据。基线全部细项仍适用。

| ID | 需求依据 | 验收条件 | 验证层与证据 |
| --- | --- | --- | --- |
| A01 | 1、2、4、17 | 当前十三真实nonce闭环，非独立LLM；记录审批限制 | 真实Phase0：宿主处理/工具记录+原DM receipt |
| A02 | 3、8、13 | 仅owner/固定Direct，两成员API复核；Personal/群/伪作者拒绝 | 单元身份矩阵+RC模拟契约；可授权真人补充 |
| A03 | 7、9、13 | token验签/iss/aud/exp/scope/sub；跨principal和缺scope拒绝 | 协议/集成负例，真实OAuth登录 |
| A04 | 8.2–8.4 | 空body握手<3s；错误verification拒绝；持久失败不ACK成功 | HTTP契约与DB断连；ACK p99<1s是项目目标 |
| A05 | 9 | discovery/事件schema/订阅幂等、challenge与过期/退订符合合同 | 协议fixture、真实宿主发现及续订证据 |
| A06 | 9、13 | 签名原bytes/时间/Unicode正确；SSRF、重定向、DNS变更拒绝 | 签名向量、模拟网络/IPv4/IPv6/混合DNS测试 |
| A07 | 10、11 | 四工具只操作原绑定；伪chat字段拒绝；queued≠sent | 工具schema/ACL集成，skill审查 |
| A08 | 10、12 | 同键同内容复用/异内容冲突；换key不可二次回复；分段有序 | 真实PG唯一约束与并发测试 |
| A09 | 11、12 | UUID/业务键双去重；重启及双worker仅一逻辑处理 | DB集成，重复10次/不同UUID/lease过期故障注入 |
| A10 | 11、12 | 顺序、追问、编辑删除、Bot回声与处理超时行为明确 | 合成乱序/版本竞态，真实追问 |
| A11 | 8.6、12 | 429/暂态读取等待；callback有限重试；410/413不重投 | 可控时钟/HTTP stub，稳定eventId检查 |
| A12 | 12.3 | 发送后崩溃/DB失败/超时进入unknown，不盲重发；唯一证据才恢复 | 故障注入；人工对账审计 |
| A13 | 8.6、9.6、15 | 两类订阅续期/失效，token撤销/成员变化停收发 | worker时钟测试+staging生命周期演练 |
| A14 | 7、13、15 | 敏感字段加密、日志脱敏、保留期/备份清理；保留去重tombstone | DB/日志/错误路径检查及备份恢复演练 |
| A15 | 6、15、18 | 完整plugin、env示例、Docker/Compose、CI、导入/停止/轮换/回滚文档可运行 | 干净环境安装构建、容器启动、manifest与文档命令校验 |
| A16 | 2、13.4、18–20 | 旧插件不变；主动通知关闭；撤销停止；用户确认后启用 | 配置/负例及真实停止记录；用户验收 |

测试布局采用基线 tests/unit、protocol、integration、fixtures；fixtures只用合成/去敏数据，DB集成必须用PostgreSQL而非模拟替代事务约束。建议实现 npm scripts：lint、typecheck、test、test:protocol、test:integration、build，并提交 CI 实际执行；当前仓库没有这些命令，未运行应用测试。secret/依赖扫描应记录工具、版本及未修复项，不伪造无风险。

完整性映射：基线1–4→本计划2/4/9；5–7→3/6/7；8–10→5；11–13→5/6；14→8/9；15–16→4/6/8及后续runbook；17→4；18→8；19–21→原文完整保留、7及官方核对记录。基线未出现的原型作为后续评审材料，不扩张V1安全范围。

## 10. 交付物及评审关注点

后续实现交付：完整src与迁移、固定依赖与lockfile、合成tests、CI、.env.example/.gitignore、Dockerfile/compose、受控CLI；plugin/plugin.json、mcp.json和skill；README、compatibility-spike、architecture-decisions、privacy、runbook、acceptance。AGENTS.md保持运行时自动区块不变，必要工程约束追加到非托管区域。

评审需确认：Phase0门槛及依赖可得性；IdP和部署归属；编辑/删除、超时及保留期策略；长答上限；宿主审批是否满足自动对话目标。缺少这些决定仍可做本地实现，但上线保持paused。生产真实用例只有在A01–A16适用项有证据通过、未验证限制被用户明确接受后才交接“可用”。
