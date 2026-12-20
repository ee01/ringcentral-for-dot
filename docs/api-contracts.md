# 官方合同核验 · 2026-10-28

RC API Reference 需要执行 JavaScript。先前静态抓取失败，本轮已通过只读浏览器的网络记录找到真实官方 CDN，并用公开 URL 取得 OpenAPI：

[RingCentral API Reference 使用的 OpenAPI](https://assets-developers.ringcentral.com/dpw/api-reference/specs/public/office/api-reference.25549d.json)，OpenAPI 3.0.3，版本 `1.0.60-20260812-12a43af6`，SHA256 `68215a511ca96944d2601e652ca42e353746f36d9cdd6867f86642dfea030a4e`。八个相关 operation 的无正文/无描述结构摘要存为 `tests/fixtures/official-contract.json`，供离线契约回归。它证明文档合同，**不证明用户 token 权限或实际账号可调用**。

| 用途 | operation / 路径 | 已核实合同 |
| --- | --- | --- |
| Bot自身 | readExtension / GET /restapi/v1.0/account/~/extension/~ | id 是 int64，account.id 是 string；仅安全整数转字符串，超出安全范围拒绝 |
| 人员 | readGlipPersonNew / GET /team-messaging/v1/persons/{personId} | 人员id为字符串；显示名不用于ACL |
| Direct | readGlipConversationNew / GET /team-messaging/v1/conversations/{chatId} | 200；type 包含 Direct/Personal/Group；members 为{id:string}对象数组 |
| 原帖 | readGlipPostNew / GET /team-messaging/v1/chats/{chatId}/posts/{postId} | 200；groupId、creatorId、TextMessage、text、creationTime |
| 回帖 | createGlipPostNew / POST /team-messaging/v1/chats/{chatId}/posts | 201；text；项目仅提交文本，单part保守限制；不发送附件 |
| 最近帖 | readGlipPostsNew / 同posts路径GET | records与navigation；recordCount默认30/最大250，分页pageToken |
| 通知创建 | createSubscription / POST /restapi/v1.0/subscription | 200；deliveryMode.transportType/address/verificationToken；实际状态/expirationTime必须保存 |
| 通知续期 | renewSubscription / POST /restapi/v1.0/subscription/{id}/renew | 200；空body，不是伪refresh token流程 |

生产使用 TeamMessaging、Webhook Subscriptions，身份自检另需 ReadAccounts，以实际应用权限为准。应用不是权限授予者。握手/verification区别另以官方 [Creating Webhooks](https://developers.ringcentral.com/guide/notifications/webhooks/creating-webhooks) 与 [Receiving Webhooks](https://developers.ringcentral.com/guide/notifications/webhooks/receiving) 核对。无 body 的握手须3000ms内回显Validation-Token；普通通知必须匹配独立Verification-Token，再API核实原消息。

MCP侧本轮重读官方 [Events](https://developers.openai.com/plugins/build/mcp-events)、[Auth](https://developers.openai.com/plugins/build/auth)、[MCP server](https://developers.openai.com/plugins/build/mcp-server) 及其链接的 [Events draft](https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md)。当前协议2026-07-28，服务在独立适配层实现discovery、三种events方法、Standard Webhooks投递与生命周期；没有声称旧SDK initialize已支持Events。宿主协商、OAuth provider配置、审批和当前十三端到端行为仍须Phase0。

实现边界：JSON-RPC stateless HTTP 无SSE；旧initialize仅工具诊断；不支持事件poll/stream/gap/terminated及历史cursor。订阅统一有限TTL、同identity更新、callback来自宿主；刷新secret后短暂60秒双签，旧key到期清除；Phase0仍须观察宿主换钥行为。网络投递每次重新验证公网DNS并禁重定向。签名与body序列化一次，eventId重试稳定。

## Portable manifest 核验修正

本轮额外下载并校验 [plugin schema](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json) 与 [mcp schema](https://agent-plugins.org/schemas/1.0.0/mcp.schema.json)（draft2020-12）。当前公开1.0.0 MCP schema只允许streamable-http服务器的type/url/headers，拒绝基线18.3样例的server-level extensions。**原始需求文档仍原样保留；实际plugin/mcp.json采用合法最小type/url。** OAuth的provided client、secret、scope在ChatGPT连接安全设置与AS中配置，由受保护资源metadata/401 challenge引导，不嵌入portable manifest，不退化为静态key。直接添加远程MCP仍是Phase0首选路径；可复用插件包的实际宿主导入仍待真人验证。
