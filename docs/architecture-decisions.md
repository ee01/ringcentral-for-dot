# 实现决策 · 0.1.0

- 单服务Node24/TypeScript/Fastify，PG九表及事务唯一约束；生产不依赖Redis。多worker以专用PG advisory lock串行tick，回复part另有条件原子claim，避免丢锁或并发选中时重复发送；网络调用不持有长事务。sending marker先落库，进程/lease丢失后unknown。外部HTTP与DB不能原子提交，不承诺exactly once。
- 官方CDN OpenAPI已核实并固定摘要，wire parser与业务payload分开；严格要求业务所需字段，在供应商允许可选而本服务无法验证时fail closed。safe-int数值外部ID转字符串，其余过大数值拒绝。
- MCP2 Events独立stateless JSON-RPC适配层按当前官方合同实现，不声称旧SDK已支持。协议与真实宿主兼容性仍为Phase0待验证；后续如宿主要求其他transport细节须补契约测试，不改成独立LLM。
- 持久绑定默认paused；test窗口有限时，activate需人工证据flag。配置中的身份与已持久绑定不一致会停发，不能随.env改变收件人。一个binding只允许一个活动callback。
- 编辑/删除策略取更保守分支：PostChanged/PostRemoved使旧逻辑任务失效，不在已排队的签名payload上原位改正文，不产生第二命令。首次API admission仍使用API最新文本。原型中的演示更新不意味着此服务会重新执行编辑任务。
- 单条tool text最大8000（UTF-16保守计数），默认按grapheme拆至≤4000字符parts，保留一个reply job和逐段receipt，不额外开放“续写”槽。过长输入明确拒绝，不静默截断。
- OAuth采用外部AS；token仅RS256/ES256，必验iss/aud/sub/iat/exp/scope，最大15分钟。后台订阅撤销由本地revoke/unsubscribe/expiry控制，不能把JWT过期与订阅自动取消混为一谈。
- 短期内容AES-GCM加密，审计只保留决定和关联ID。日志禁请求细节；错误只返分类。去重tombstone保留，完整数据删除须单独停用与风险评审；备份生命周期由运维提供。
- 原型保持独立模拟，不新增公开管理HTTP；生产管理由受控CLI完成。主动通知、群、附件、多用户均无开关捷径。
- 当前公开portable 1.0.0 MCP schema不支持基线样例的server-level extensions；实际mcp.json仅type/url并通过官方schema。OAuth在实际ChatGPT连接安全设置及AS配置，保持OAuth主路线。该修正已写api-contracts，基线原文未改。
