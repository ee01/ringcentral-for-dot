# Phase 0 兼容性验证记录

状态：NOT_VERIFIED。2026-10-28 本轮仅完成文档规划，未部署、未连接当前十三、未创建订阅或外发。

## 待填写环境

- 日期、代码/镜像版本、协议与 draft revision、SDK版本：待实施。
- ChatGPT 产品面/可见构建信息、workspace类型、当前十三身份确认、插件ID：待真人操作。
- Bridge域名/部署、AS类型与OAuth方式、resource/audience、scope：待配置，仅记录非敏感信息。
- RC环境、已核验Bot/owner/Direct绑定的去敏指纹：待API核验及owner确认。
- 授权测试窗口、唯一目标DM、保留期与审批体验接受情况：待确认。

## 验证表

| 检查 | 当前结果 | 执行后必须附的证据 |
| --- | --- | --- |
| 安装与OAuth连接 | NOT_VERIFIED | 当前UI、连接状态、授权scope；不含code/token |
| MCP2 discovery与事件可见 | NOT_VERIFIED | 协商版本、事件名、脱敏RPC响应 |
| 当前十三订阅与challenge | NOT_VERIFIED | 归属确认、challenge成功状态、到期；隐藏URL/secret |
| 合成nonce到达当前十三 | NOT_VERIFIED | 宿主事件处理记录、eventId关联 |
| RC身份与Direct成员 | NOT_VERIFIED | API结果去敏摘要、owner绑定确认 |
| RC owner nonce→十三→工具→原DM | NOT_VERIFIED | messageRef/eventId/operationKey/RC postId、客户端实收 |
| 写工具审批与可接受体验 | NOT_VERIFIED | 实际审批表现、用户结论 |
| 陌生/群/Personal拒绝 | NOT_VERIFIED | 合成或获授权真人测试、无外泄证据 |
| 重启、重复、续期、停止 | NOT_VERIFIED | 持久化恢复、无重复逻辑处理、无新外发 |

结果使用 PASS / FAIL / BLOCKED / NOT_RUN；NOT_VERIFIED 只描述当前未验证阶段。callback ACK不等于dot完成，queued不等于发送成功。任一核心环节失败/未运行，不写“已打通”。记录延迟观测与限制，不承诺固定时延。

证据只留去敏correlation IDs与必要截图；不保存Access Token、secret、完整签名、私密callback或含授权查询参数的URL。真实证据若需交付，通过issue附件上传，不能只贴运行机器路径。

## 本地实现证据（2026-10-28续轮）

候选0.1.0已完成本地自动化：最终81/81测试、typecheck/lint/build、基础制品检查和官方registry依赖audit通过；真实PG18.4、进程重启、CLI恢复及本地HTTP启动/停止有测试。官方RC OpenAPI及portable schema已核验，摘要见api-contracts.md。

这些证据不改变上表任何真实账号NOT_VERIFIED状态。当前十三、真实OAuth/Events、写动作审批、原RC私聊nonce实收、生产TLS/容器和运维演练仍未执行。完整A01–A16拆分状态见acceptance.md。

QA修订1补充：修复测试发现/PG连接清理并增加CLI门槛负例后，冷安装全量86/86通过；定向6项通过。见qa-fixes.md及qa-regression-results.json。此为本地修复回归，仍待独立复验，不改变真实Phase0状态。
