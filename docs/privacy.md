# 数据与隐私

V1只处理一位owner与一个Bot的固定Direct文本。消息从RC传到Bridge，再经宿主事件交给ChatGPT当前十三，回复回到原RC私聊。应由owner/组织确认允许这种数据流转。普通dot输出不会被自动导出，群聊、附件、主动通知不在本次范围。

PG保存加密的入站短期通知、消息/回复正文、事件payload、callback URL与signing secrets；长期RC/IdP/数据密钥由部署方Secret Store提供。AES-256-GCM带随机IV和版本key ID；轮换须保留必要旧key以读备份。日志关闭HTTP请求详情，API错误只返分类，不打印headers、URL查询授权参数、token、正文或完整签名。

默认消息7天、审计30天，可配置，启用前需用户确认。定期清理密文正文与作业payload，保留无正文UUID/业务键/hash/receipt tombstone防止旧帖重新执行；这些metadata也有隐私含义，访问限运维。若要求清除metadata，须先停用相应绑定/凭据并界定去重丢失风险，再由运维执行经评审的删除流程。当前CLI不提供无条件清空全部证据。

备份期限由运维另设，删除线上正文不自动删除历史备份；到期删除备份及所需旧key。清理Bridge不等于清理ChatGPT或RC保存的会话。对账仅查绑定私聊近期30条，不下载附件、不扫账号历史；查不到不证明未发送。

撤销有传播窗口。服务本地revoke立即阻止新claim；已发出的网络请求无法撤回。宿主断开/OAuth在IdP侧撤销未必立刻通知Bridge，应同时退订/本地pause或revoke；JWT有效期限制15分钟不等于后台订阅只活15分钟，后台路由本地撤销及到期由worker执行。真实撤销表现必须Phase0实测并记录。
