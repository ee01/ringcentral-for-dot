# 运维与恢复 · 0.1.0

本版为Phase0候选，真实上线、容器、IdP和备份演练尚未执行。参考README与connection-guide后再安排授权窗口。

## 启动、订阅与监控

固定Node24与lockfile；PostgreSQL迁移使用独立受控CLI，应用启动不自动迁移。环境默认paused；显式启用存储在binding，重启保持数据库授权状态，不会凭内存猜测owner。生产由supervisor管理进程、HTTPS及持久PG。worker是前台循环，正常SIGTERM等待当前有限请求完成、关闭HTTP与数据库，不以后台进程假装交付。

health/live=存活，health/ready=配置已通过且schema可查；都不发送消息。详细状态只经OAuth的get_bridge_status及本地subscriptions/doctor读取。监控audit_log决策、inbound_events积压、event_outbox pending/retry/dead_letter、messages awaiting_reply、reply_jobs queued/sent/unknown/failed和两种订阅到期。不要用单个“成功”计数合并host ACK与RC sent。日志不含正文，查看生产数据须受控访问。

RC订阅在实际到期前2天尝试续期，失败指数退避、429尊重Retry-After；不从Bot token推断订阅有效期。过期/Blacklisted不会无条件重建：先pause，修复域名/token/握手，核实旧订阅，受控删除后rc-subscribe，记录空窗；重新订阅当前十三。MCP宿主在refreshBefore前续订；过期停投、旧未完成消息失效，不默认历史replay。换callback先退订旧identity再订阅新identity，不广播到两个dot。

单chat一个逻辑消息；awaiting_reply超过10分钟建议外部监控告警，本版不自动超时换模型或续跑第二任务。dead-letter/unknown需要运维处理。编辑/删除采用保守策略：一旦收到对应变更使旧任务失效，不重新执行；已发到宿主/RC内容无法撤回。与计划中“投递前可更新同revision”的提案相比，本实现选择失效，详见architecture-decisions。

## 暂停、撤销与恢复

`pause --apply` 停止新claim、撤销MCP路由、取消未开始发送的普通作业；`revoke --apply` 还禁用binding。已标sending的在途HTTP无法撤回，等待其sent/unknown结论。unknown job的后续未发送parts保留但不自动发送；只有显式恢复授权才继续。要停RC通知再执行rc-unsubscribe；不要为消除告警直接删队列。

恢复：verify、确认原binding未变，必要时bind（会增加版本并失效旧路由）；在当前十三重新subscribe，然后test-window新nonce。绑定/配置四身份有任何变化都必须rebind，服务不会自动改目标。旧消息默认无效，不把所有pending/unknown重置queued。

JWT只做本地验签，要求access token寿命≤15分钟。IdP单独撤销refresh token不等于立即终止已创建的后台订阅，需当前十三unsubscribe或本地revoke；真实撤销窗口待Phase0测量。

## unknown证据恢复

1. 停止盲重发。若需要暂停后的恢复，顺序固定为pause → 在当前十三重新subscribe（此时仍paused）→ reconcile → resume-job或resend-part → test-window；恢复CLI会拒绝没有有效订阅的操作。用受控 `reconcile JOB --apply` 读取原DM最近30帖；服务按Bot、chat、开始时间后60秒、内容hash及receipt未被占用检查。只有唯一匹配才reconciled_sent；多个/没有/读取失败进入manual_review。查无匹配不证明未发，近期30条可能不覆盖故障时间窗。
2. 多part每part独立。对账后仍有已知未发送parts，job为queued，不能提前报sent。先核查客户端及已有receipts。若此前pause/退订使message失效，运行 `resume-job JOB --apply --confirm-recovery` 明确授权剩余已知未发送parts；需要paused且没有unknown/cancelled/failed部分。随后只需开测试窗口。
3. owner确认某unknown part确需重发时，先pause并在当前十三重新subscribe（仍paused），再运行 `resend-part JOB INDEX --apply --confirm-duplicate-risk`。只重置指定unknown/manual_review part；保留已发receipts及后续已知未发parts。开测试窗口后才发送。该操作可能产生重复，audit保留人工确认事实；不宣称exactly once。
4. 不打算继续，`cancel-message REF --apply` 终止逻辑阻塞，保留unknown证据。sending未结束前拒绝取消。原消息已过保留期或binding版本改变时，不能恢复发送。

## 密钥轮换

数据key：先暂停并停止worker，备份；把旧key以keyId映射保存在DATA_DECRYPTION_KEYS，设置新DATA_ENCRYPTION_KEY_ID/KEY，运行rotate-data-key --apply事务重加密，验证读旧/新记录后再启动/重授权。旧key直到所需旧备份到期才销毁。该CLI不负责云Secret Store自身的key生命周期。

RC Bot token/Client Secret由实际开发者控制台轮换；验证新身份/权限后切换，再撤旧。verification token改变需按供应商支持更新或重建订阅，重叠期靠业务键去重，检查旧订阅删除。MCP callback secret由宿主提供；服务刷新时保留旧密钥60秒双签，过期清除，不人工猜值。OAuth JWKS由成熟AS管理，轮换实测。

## 保留期、备份与回滚

worker定期cleanup；建议独立受控日程再运行cleanup --apply并监控结果。正文、短期通知和payload到期清理，保留UUID/业务键/hash及receipt tombstone。unknown在正文清理后无法重发，只保留最小证据。默认7/30天需owner确认，备份保留/销毁另行落实。

使用部署方pg_dump/快照做加密备份，密钥与备份分开保管。先在隔离环境restore，检查schema版本、唯一约束、receipt、subscription到期和unknown；保持paused，不能恢复后直接外发。**本轮没有生产备份恢复演练证据。**

发布记录代码版本/制品SHA256、镜像digest、配置版本、schema001、MCP2026-07-28。回滚先pause/停worker，再备份，用兼容旧代码读取当前schema；不盲降数据库或清空operation keys。新旧worker不可同时激活发送，租约过期sending转unknown。初版仅001迁移，后续升级必须新增兼容迁移并测回滚。
