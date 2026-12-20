# ChatGPT / RingCentral 接入与验证

适用候选版本0.1.0；当前 Phase0=NOT_VERIFIED。以下是服务实现后的实际命令，不代表已经执行真实连接。详细协议证据见 [api-contracts.md](api-contracts.md)。

## 先补齐的最小输入

由owner/运维在本地配置，不回贴secret：RC环境与现有Bot安装、Client ID/Secret/Access Token的注入位置；API核验后的account/Bot/人类owner/Direct chat IDs；稳定HTTPS域名、PG与数据密钥；成熟IdP的issuer/JWKS、audience及owner subject；该域名/Events/写工具的workspace策略；本次测试唯一DM与测试窗口、保留期。

安装自定义插件的权限已确认，不再重复申请。只需确认实际workspace允许本域名及Events。没有这些输入时可完成 `npm run check` 合成验证，不能做当前十三的真实闭环。

## 服务端准备（运维）

1. 注入 `.env` 或Secret Store，保持 `BRIDGE_MODE=paused`、`ALLOW_PROACTIVE_DM=false`。不要提供OPENAI_API_KEY。AS须支持authorization code+PKCE S256；为ChatGPT注册独立Bridge OAuth客户端及read/events/reply scopes，access token寿命≤15分钟，RS256或ES256、明确iss/aud/sub/iat/exp。scope必须出现在JWT的空格分隔scope claim，不能只在IdP控制台写备注。AS的metadata、resource指示与resource server必须一致。
2. 在隔离DB上执行 `npm run bridge -- migrate`，然后 `npm run bridge -- doctor`。启动服务 `npm run dev`（生产先build再start），代理只暴露HTTPS `/mcp`、protected-resource metadata和随机安装webhook；health只返最少信息。不得把API返回的原始secret打印到日志。
3. `npm run bridge -- verify` 只读检查RC自身、两个人员和Direct成员。若失败确认token类型/TeamMessaging/Webhook Subscriptions/ReadAccounts，不给普通用户token装假refresh字段。所有ID取API，不按昵称选人。owner确认唯一目标后执行 `npm run bridge -- bind --apply`，结果仍paused。
4. 在授权窗口执行 `npm run bridge -- rc-subscribe --apply`。这是外部变更，必须已获该窗口授权；检查真正的RC订阅状态和到期。它会把verification token放在RC订阅设置，普通通知必须带匹配头。创建成功但DB保存失败时先在RC控制台/API核对已建订阅，不盲重建。

## 当前十三操作（真人）

5. 打开 [ChatGPT Plugins](https://chatgpt.com/plugins)，+ → Add custom MCP server，填自己的 `https://<稳定域名>/mcp`，配置OAuth并创建安装新插件；**不要选RC Bot的Client ID当Bridge OAuth client**。从实际连接管理页复制redirect URI到AS allowlist，登录为已配置owner subject并同意scope。具体UI以官方 [Connect and test](https://developers.openai.com/plugins/deploy/connect-chatgpt) 与当前页面为准。
6. 检查发现四工具及 `ringcentral.owner_dm.message`。在**当前十三**启用该新插件，使用下面启用指令。只在另一个测试聊天连接并不能证明当前十三已订阅。`subscriptions`可查看两类订阅的非敏感状态，callback/secret不打印。

```text
请使用 RingCentral Dot Bridge 订阅 ringcentral.owner_dm.message。
只接受 Bridge 已核实来自我与 Bot 固定双人 Direct 的消息。
收到后按现有权限处理，并用 reply_to_owner_message 回复同一 messageRef，operationKey 固定为 reply:<messageRef>:v1。
只授权针对我私聊请求的原私聊回复，不授权群聊、其他收件人、任意主动转发或其他外部动作。
需要额外批准时遵循 ChatGPT 的批准机制。请先报告订阅与绑定状态，再等我发测试nonce。
```

7. 宿主subscribe提供真实callback和secret，Bridge挑战通过后才激活订阅。此时普通业务仍paused。运维执行 `npm run bridge -- test-window 300 --apply`，真人立即在绑定RC私聊新发 `桥接验收 <唯一随机nonce> 请原样回复这个nonce`。窗口最长1800秒，到期停止；不要拿窗口之前的旧帖重放冒充新消息。
8. 核对当前十三处理记录、工具调用及RC客户端原私聊中Bot真实回复。串联nonce、messageRef、eventId、operationKey、RC post ID；证据去敏，不保存callback URL、secret或签名头。callback 2xx=host ACK；tool queued=持久化；全部RC receipts落库才sent。当前版本若宿主调用时机/协议不兼容，记录精确错误，停在Phase0，不替换LLM或绕过审批。
9. owner追问“上一条nonce是什么”。随后在合成环境做重复/故障注入，在已授权staging做必要真实负例。陌生人和群的真实测试须另有参与者授权；默认使用合成fixture，不邀请别人或加群。
10. 当前十三退订并断开插件；`npm run bridge -- pause --apply`，必要时 `revoke --apply` 或 `rc-unsubscribe --apply`。核实无新job/外发、在途有结论。恢复时重新订阅并开新窗口，默认不补历史。

## 必须收集的Phase0证据

按 `compatibility-spike.md` 填实际日期/产品构建/workspace类型、插件ID、协议/SDK、OAuth方式、订阅到期和刷新/换钥、唯一nonce、当前十三处理与写工具审批表现、原DM实收、拒绝及重启/停止证据。敏感值不入报告。

任一环未验证用NOT_VERIFIED/NOT_RUN；缺少输入或宿主权限用BLOCKED并写最小补齐项；只有实际观测通过才PASS。若逐条批准无法满足自动对话目标，记录体验限制并由owner判断，不伪装只读工具避开审批。所有条件满足后，owner/运维才可执行 `activate --apply --phase0-evidence-confirmed`；该flag是人工证据确认，不会自动生成PASS报告。
