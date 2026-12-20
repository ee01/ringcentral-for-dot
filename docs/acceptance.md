# 0.1.0 候选版验收记录

日期：2026-10-28。当前源码制品为 **0.1.0 QA修订1（qa1）**，npm/runtime版本仍为0.1.0。QA-001/002/003已完成本地修复与回归，待协调者安排独立复验；**真实当前十三↔RC闭环为NOT_VERIFIED，未正式启用。** 全项V1可用性没有判PASS。下表的PASS只针对明确列出的本地自动化部分。

## 实际运行与结果

- Node.js 24.18.0、npm 11.16.0；TypeScript 6.0.3、Fastify 5.12.7；隔离真实PostgreSQL 18.4（embedded-postgres 18.4.0-beta.17分发的原生进程）。所有应用依赖固定在package-lock.json。
- 本次冷启动 `npm ci`：成功（211 packages，audit 0 vulnerabilities）；保留项目已有install-script允许列表。项目级registry为官方npm，不改全局配置。
- 独立QA指出上一候选首轮曾出现81 PASS但Unhandled Error，故旧测试数量不能单独作为稳定性证据。本修订清洁安装后执行 `env -u TEST_DATABASE_URL npm run check`：exit 0，typecheck、ESLint、Vitest、build均通过，**4个文件、86/86测试通过、无跳过、无报告的Unhandled Error**（36单元、4协议、46真实PG集成/进程/CLI）。该轮Vitest耗时6.98s，此观测不是生产时延或永久无flake承诺。
- `npm run artifacts`：PASS，manifest结构及基础secret-pattern检查；不是完整DLP审计。
- `npm audit --audit-level=high`（官方registry）：0项已知漏洞。默认镜像不实现audit的404已通过项目级registry修复，不记作无风险结论。
- 两份portable manifest：按实际下载的官方draft2020-12 schema校验PASS；已移除公开schema不支持的server-level extensions，OAuth仍在宿主连接安全设置配置。
- `docker compose --env-file .env.example config --no-env-resolution --quiet`（仅注入合成POSTGRES_PASSWORD）：PASS。Docker daemon不可用，**镜像构建、容器运行、PostgreSQL17的CI服务和远程CI均NOT_RUN**。
- 真实本地HTTP进程启动/readiness/SIGTERM退出PASS；真实PostgreSQL进程stop/start后队列与去重恢复PASS。测试均在同一前台命令内收集结果并关闭子进程，未留测试服务。本修订先等待全部测试pool client的end事件，再停PG；错误收集后使测试失败，不设57P01白名单、不忽略Vitest unhandled errors。

## A01–A16 真实状态

| ID | 本地证据 | 真实环境/综合状态与剩余项 |
| --- | --- | --- |
| A01 当前十三真实闭环 | RC/host stub完整链路与回执阶段分离PASS | **BLOCKED**：无真实凭据、域名/AS、当前十三登录/订阅及原DM实收证据；整体NOT_VERIFIED |
| A02 单owner/Direct准入 | Personal/群/重复成员/陌生人/Bot/作者错配拒绝、API真文本、绑定配置变化停发PASS；官方OpenAPI字段已核验 | 真实四身份/权限与Direct绑定NOT_RUN |
| A03 OAuth/ACL | RSA签名、issuer/audience/subject/expiry/lifetime及scope/跨principal负例PASS | 真IdP/PKCE、redirect URI、workspace策略、连接/撤销窗口BLOCKED |
| A04 RC webhook | 空JSON握手、独立verification、durable ACK、DB失败非成功、错误脱敏PASS | 公网TLS/真实RC握手NOT_RUN；未测生产ACK p99目标 |
| A05 MCP2 Events | discovery/list/subscribe幂等、挑战拒绝/匹配、单路由冲突、TTL及过期不重放PASS | 实际宿主协议协商、事件发现/刷新、当前十三订阅BLOCKED |
| A06 callback安全 | exact-byte签名/篡改、私网IPv4/IPv6、DNS混合/重绑定、真实loopback拒绝、302挑战失败PASS；生产代码固定验证地址/TLS hostname/禁跳转 | 真宿主TLS/challenge/网络投递NOT_RUN；需要独立QA审查网络适配层 |
| A07 四工具与固定路由 | 输入/输出schema、额外recipient拒绝、归属、context含已保存回复、queued≠sent及早于ACK的工具调用竞态PASS | 宿主写动作审批体验NOT_RUN |
| A08 回复幂等/分段 | 同键复用/变更冲突、新键不新增逻辑槽、事务回滚、分段顺序及聚合状态PASS | 真实RC限长/Unicode边界及实际receipt待staging |
| A09 持久化/并发 | UUID重复10次、同post新UUID、双worker、无会话锁并发条件claim、PG进程重启后不重复PASS | 生产故障演练NOT_RUN；不声称exactly once |
| A10 顺序/上下文/编辑 | 单在途、有限上下文含reply parts、编辑删除使旧任务失效、回声拒绝PASS | 当前十三连续追问NOT_RUN；长时间awaiting_reply需运维告警/取消，不自动改写任务 |
| A11 错误/重试 | RC429延后、callback503/410/413、稳定eventId、有限重试代码与测试PASS | 真实供应商限流/每日额度错误NOT_RUN |
| A12 unknown恢复 | RC已收后DB触发器失败、超时、sending lease失效、无/歧义/唯一匹配、multipart聚合、CLI暂停→重订阅→人工恢复PASS | 真RC客户端人工对账/授权重发与已批准staging故障窗口NOT_RUN |
| A13 生命周期 | RC续订保存实际到期、paused维护、429续订退避、MCP到期/换钥60秒清除、成员变更停发PASS | 真RC token类型/撤销、卸载、宿主续期/断开行为NOT_RUN |
| A14 数据与隐私 | AES-GCM加密/篡改、旧key读取、配置错误不回显secret、正文清理与去重tombstone PASS | 生产Secret Store、完整数据key轮换/备份恢复及保留期同意NOT_RUN |
| A15 工程/部署 | 干净依赖安装、类型/lint/86测试/build、CLI/HTTP进程smoke、manifest及Compose静态校验PASS | 容器build/run、CI、生产TLS/持久卷/备份及回滚演练NOT_RUN |
| A16 范围/停止/启用 | 默认paused、无群/附件/主动工具、unsubscribe不取消无关identity、暂停/恢复授权约束PASS；未改旧插件 | 真实退订/撤销实测、owner保留期和审批体验接受、正式启用均NOT_RUN |

## 必须真人补齐的最小操作与证据

1. 运维在Secret Store/.env注入RC凭据与独立webhook/数据密钥，提供稳定HTTPS、PG和成熟OAuth AS；owner/管理员确认该域名、Events、写工具策略。秘密不贴issue。
2. 执行verify，owner确认API核实的account/Bot/人类owner/唯一Direct，bind保存paused；在授权窗口rc-subscribe。保存非敏感身份与订阅状态证据。
3. 真人在实际ChatGPT Plugins添加/安装新MCP，使用页面实际redirect URI完成OAuth；在**现有十三**订阅事件。收集发现、challenge、订阅到期/刷新和审批表现证据。
4. 开有限test-window，在固定RC私聊新发唯一nonce；核对同一个十三处理、reply工具、原私聊Bot实收与RC post ID，追问上一nonce；再做退订/停止。按compatibility-spike记录PASS/FAIL/BLOCKED/NOT_RUN，不用host ACK或queued替代实收。
5. 独立QA复跑上述自动化和安全边界；获授权staging补真实故障/轮换/备份/回滚。只有owner接受保留期、残余限制和审批体验并持有闭环证据，才执行activate。

本轮未部署远程服务，未创建真实订阅，未发送真实消息，未读取/存入用户凭据。Issue仍需独立QA和真人Phase0，保持in_progress。

## QA修订记录

QA-001：固定只发现tests/unit、protocol、integration；保留.qa的3份旧测试时，发现列表仍为4文件/86项，无副本重复。QA-002：管理所有测试pool与client，停PG前await客户端实际断开；afterEach/afterAll断言意外错误，清理失败仍继续其余清理并聚合报告。QA-003：3个真实CLI缺参数负例均拒绝，网络被测试preload禁用，绑定与激活审计不变。QA-004：仅移除本实现生成的空src/observability；保留预先存在的平台.quick-create-request.md、用户/平台文件及独立QA的.qa。

定向6项通过、42项按名称过滤跳过（不计为通过）；随后冷启动全量86项通过。命令与结构化证据见 [qa-fixes.md](qa-fixes.md) 和 [qa-regression-results.json](qa-regression-results.json)。A15本地交付门已有修复回归证据，独立复验仍待安排；真实环境列继续NOT_RUN/BLOCKED。
