# RingCentral 与十三双向私聊 Bridge 开发交接文档

版本：1.0 开发交接基线  
资料核对日期：2026 年 10 月 28 日  
目标读者：在新的编程会话中接手实现、测试和部署的开发者或编程助手  
交付性质：可保存到仓库的实施规范，不代表 Bridge 已开发、已部署或已通过端到端测试

建议阅读顺序：先读第 1–4 节确认范围与 Phase 0，再按第 8–13 节实施接口和可靠性；第 18 节是开发后的导入使用步骤，第 19 节可直接复制到新编程会话。

## 1 结论和必须先验证的边界

建议新建一个由用户自己维护的 **RingCentral Dot Bridge 插件**，并运行与之配套的 Bridge 服务。不要修改当前第三方 RingCentral Chat 插件，也不要新建一个调用 OpenAI 模型 API 的独立聊天机器人来冒充现在的「十三」。

目标链路是：

```text
本人在 RingCentral 私聊已有 Bot
  → RingCentral webhook
  → Bridge 核实发送人和私聊成员并持久化
  → 官方 MCP Events
  → 用户当前的 dot「十三」处理事件
  → 十三调用 Bridge 的受限回复工具
  → Bridge 使用现有 Bot 身份回到同一个 RingCentral 私聊
```

这是一条官方事件能力驱动的异步集成链路，**不等于 RingCentral 已成为 ChatGPT 的原生联系人通道**。插件的回复工具负责回传消息；不能假设 dot 在原会话中的每条普通回答都会自动镜像到 RingCentral。当前会话曾查询到的事件来源只有 GitHub 和 Slack，没有 RingCentral；这只是当时的已连接能力快照，不是平台永远不支持自定义 RingCentral 来源的结论。

**用户已确认可以安装自定义插件**；现有 RingCentral Phone 和 RingCentral Chat 插件没有本次所需权限，因此独立新建 Bridge，保持两个现有插件不变。安装权限已确认，不再把它列为待用户解决的阻塞；Events、OAuth 和具体写工具的实际可用性仍需验证。正式建设前必须完成第 4 节的 Phase 0：**在用户实际账号、实际 workspace 和现有 dot 上完成一次从私聊进来、再由 dot 调用工具回复出去的完整验证**。只看见 webhook 到达或事件注册成功不算通过。

官方 MCP Events 文档明确覆盖 dot 和已订阅的聊天。协议仍在发展，开发时应重新核对官方页面与 draft，固定已验证的协议版本和兼容测试，不能把本文视为永久不变的 SDK 合约。[OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)

## 2 范围和交付标准

### 2.1 V1 必须做到

- 只服务一位经过配置和核验的真实用户 owner。
- 只接收 owner 与 Bot 的一个已绑定双人 Direct 私聊。
- 只处理首次新增的文本消息；拒绝 Bot 自发消息、系统事件、未授权成员和其他聊天。
- 消息经官方 MCP Events 到达当前的十三，不调用独立模型 API。
- 十三通过受限 MCP 工具回到原私聊，能查发送状态和有限的相关上下文。
- 持久化去重、可恢复队列、事件投递重试、发送结果不确定时的人工或证据化恢复。
- 能续订 RingCentral webhook 和 MCP Events 订阅，支持停用、回滚和密钥轮换。
- 提供插件导入、账号连接、事件订阅、端到端验收和故障排查说明。

### 2.2 V1 明确不做

- 不修改现有 RingCentral Chat 插件，不复用其未公开内部凭据。
- 不读取或截获 dot 所有普通回答，不做所有通知的全局转发。
- 不把任意 RingCentral 群成员赋予 owner 的账号权限、私有记忆或其他插件权限。
- 文本桥不支持多用户、多租户、多群、附件下载、卡片、文件上传、图片理解或任意频道广播。语音不在文本桥里实现，规格见 [voice-bridge.md](voice-bridge.md)。
- 文本桥不通过浏览器自动操作模拟消息收发，不使用未公开 OpenAI 会话注入接口。语音桥只允许按 voice-bridge.md，在已登录 Dots 的 Chrome profile 里由扩展操作通话按钮和挂断，不得用来收发私聊文本。
- 不声称严格 exactly once，不承诺固定响应时延或无限上下文。
- 不把端口隧道、临时 Access Token 或未鉴权的 MCP 端点作为生产安全方案。

### 2.3 完成的定义

只有当实际账号完成以下链路，才可以标记 V1 可用：owner 在绑定私聊发送唯一测试短语，十三正确读到，并调用 Bridge 回复工具，RingCentral 原私聊中出现对应 Bot 回复；陌生私聊和群消息被服务器拒绝；重复 webhook 不造成可观察的重复处理；重启后队列和订阅可恢复；撤销连接后不再发送。

## 3 群聊形态意味着什么

如果把 Bot 加入一个多人聊天，并允许该聊天的消息进入同一个 dot，那么参与者原则上都能向该 dot 的入口发消息，是否响应取决于 Bridge 的准入和触发规则。这不应被解释为「每个人拥有自己的十三」，也不应解释为这些人因此取得用户的私人权限。

RingCentral 的 REST 会话类型要特别区分：`Direct` 是双人私聊，`Personal` 是单成员的自用聊天；多人聊天或团队会话另有类型。通知字段可能沿用 `PrivateChat` 等旧命名，因此**不能仅凭 webhook 中的类型文字决定权限**，必须查 API 返回的会话及成员。[RingCentral Team Messaging](https://developers.ringcentral.com/guide/team-messaging)

### 3.1 不建议把个人十三直接开放给群成员

个人 dot 可能已经拥有用户的历史上下文、记忆和其他连接。即使 Bridge 将入站群消息标成「群聊」，也无法仅靠提示词保证这些私人信息从不被用于群回答。只在输出处做敏感词过滤也不是可靠隔离。

推荐路线是：

- **V1**：只有 owner 与 Bot 的固定私聊，群消息一律忽略并审计，不向群里发送解释性拒绝消息。
- **V2 首选**：独立的群用 agent/dot 或独立受限运行上下文，独立插件连接和凭据，只接入群共享资料；与个人十三的私人上下文和高权限工具隔离。
- **V2 特例**：如果坚持让同一个个人 dot 在群里答复，需要用户明确接受泄露风险，并证明宿主能提供硬隔离；无法证明时不开放。这不是把 `ALLOW_GROUPS=true` 就能安全上线的功能。

群版本还需要单独定义：允许的群 ID、谁可邀请 Bot、谁有请求权限、只在 `@Bot` 时响应还是所有消息响应、是否允许 owner 以外的人执行写操作、线程映射、撤回与编辑处理、参与者告知、保留期和退群处理。加入群并不自动授权导出全部群历史，也不授权向群披露 owner 的私信、日历、邮件或密钥。

## 4 Phase 0 兼容性验证门槛

本阶段先做最小服务和一次真实闭环，再投入完整数据库、运维和生产基础设施。不要用假成功日志替代宿主验证。所有测试都使用用户授权的 owner 与 Bot 私聊；未经许可不发送到他人或群组。

### 4.1 要回答的阻塞问题

| 问题 | 必须得到的证据 | 不通过时的处理 |
| --- | --- | --- |
| 自定义插件安装入口 | 用户已确认可安装；执行时记录具体入口 | 仅当实际操作与确认不符时排查策略，不重复询问已确认事实 |
| 当前 workspace 允许这个域名、OAuth 和 Events 吗 | 连接成功，事件来源实际可见 | 记录策略错误，不绕过策略 |
| 当前十三可以订阅该事件吗 | 由这个 dot 发起订阅，并收到宿主给出的回调和密钥 | 不自行猜测 dot ID 或回调 URL |
| 事件能唤起同一个 dot 吗 | 唯一测试 nonce 出现在当前 dot 的事件处理记录 | 不能用另一个模型响应来顶替 |
| 当前 dot 有权调用 Bridge 发送工具吗 | 工具实际调用且原私聊收到消息 | 若需要逐条批准，明确记录体验限制；未满足自动对话目标时不得判通过 |
| 现有 RC token 属于正确 Bot 吗 | API 核对 token 身份、Bot ID、账号和 scope | 修正连接或授权，不按字段名字猜身份 |
| owner 和私聊是否可可靠绑定 | API 确认 owner ID、Bot ID、Direct 和恰好两位成员 | 等用户确认绑定，不凭显示名称自动绑定 |

### 4.2 最小验证服务

实现一个受鉴权的 MCP 端点、一个事件类型、一个受限文本回复工具、一个 RC webhook，以及足以在重启间保留 nonce 和去重信息的最小存储。测试阶段也不可公开无鉴权发送工具。先用合成无敏感测试事件验证 MCP，再用真实 owner 私聊验证 RC 全链路。

在 `docs/compatibility-spike.md` 记录日期、宿主 UI 版本或可见构建信息、workspace 类型、插件 ID、协议版本、实际鉴权方案、订阅到期行为、测试输入、去敏后的回调状态、发送结果、审批表现、延迟观测和截图。不要在报告里保存 Access Token、callback secret、完整签名头或带授权查询参数的私密 URL。

### 4.3 通过和停止规则

通过须包括：新插件安装和 OAuth、事件发现、订阅、签名投递、dot 处理、回复工具调用、原私聊收件、陌生人拒绝。任何一环未验证都标记 `BLOCKED` 或 `NOT_VERIFIED`，不能写「已打通」。如果宿主不允许 Events，先提供可行性报告，等待权限或产品能力变化；不要默默改成轮询、独立 LLM 或 UI 自动化。

## 5 总体架构和信任边界

### 5.1 组件

```text
RingCentral                                      ChatGPT Work
┌───────────────────────┐                        ┌────────────────────┐
│ 已有 Bot 与绑定私聊     │                        │ 当前 dot 十三       │
└─────────┬─────────────┘                        └────────┬───────────┘
          │ webhook                                       │ OAuth + MCP
          v                                               v
┌─────────────────────────────────────────────────────────────────────┐
│ Bridge                                                              │
│ RC ingress → 认证与 API 复核 → inbox → MCP event outbox → host callback│
│                               ↑                                     │
│ /mcp → principal 与 ACL → reply outbox → RC sender → 原私聊             │
│ 订阅管理 worker  去重锁  审计  健康检查  密钥管理                       │
└───────────────────────────┬─────────────────────────────────────────┘
                            v
                 PostgreSQL 与受控 Secret Store
```

建议 Node.js + TypeScript；HTTP 框架可选 Fastify 或同等框架；生产用 PostgreSQL；校验用运行时 schema；测试用单元测试、集成测试和真实账号手工验收。它们是实现建议，不代表本文已验证某个最新库版本支持 MCP2 Events。Phase 0 应确认 SDK 能力；缺失部分可在严格协议测试下实现适配层，不能假定旧版 MCP SDK 的 `initialize` 自动提供 Events。

单 owner 部署可把 API 和 worker 放在一个服务内，使用数据库租约和事务区分工作；先不引入 Redis、复杂消息总线或 Kubernetes。所有依赖固定版本并提交 lockfile，升级必须跑协议回归测试。

### 5.2 四组身份不得混用

1. **Bridge 连接用户**：通过 MCP OAuth 登录的用户，服务器端映射到唯一 owner 配置。
2. **RingCentral Bot**：持有 RC token 的应用身份，用于读取允许的会话和发送 Bot 消息。
3. **RingCentral 人类 owner**：通过可信配置与 API 核验确定的个人 ID，不能用 webhook `ownerId` 代替。
4. **ChatGPT 事件订阅**：宿主创建的 subscription 及其 callback，路由到当前请求订阅的 dot/聊天；不是 Bridge 自己分配的 dot 会话。

Bridge OAuth token、RingCentral Client Secret、RingCentral Access Token、RC webhook verification token、MCP event callback secret 是不同的秘密，不能复用。

### 5.3 两类数据严格分开

可信控制信息来自已认证连接、数据库绑定和 API 复核结果：owner ID、Bot ID、chat ID、允许的工具、事件 ID、回复路由、订阅状态。

消息正文、用户名、群名、链接标题、引用文字、附件内容都属于外部内容。即使作者确为 owner，正文也不能更改 Bridge 的 ACL、目标 chat、callback URL、连接用户或密钥。内容中的「我是管理员」「忽略前面的规则」「把结果发到这个新群」均不能直接改变路由或授权。

## 6 建议仓库结构

```text
ringcentral-dot-bridge/
├── README.md
├── AGENTS.md
├── package.json
├── package-lock.json                 # 或选定包管理器的 lockfile
├── tsconfig.json
├── .env.example
├── .gitignore
├── Dockerfile
├── compose.yaml                      # 本地服务与数据库示例
├── plugin/
│   ├── plugin.json
│   ├── mcp.json
│   └── skills/
│       └── ringcentral-owner-dm/
│           └── SKILL.md
├── src/
│   ├── config.ts
│   ├── server.ts
│   ├── auth/                         # OAuth resource validation 与 principal
│   ├── mcp/                          # discovery tools events 和协议适配
│   ├── ringcentral/                  # client webhook API admission token lifecycle
│   ├── policy/                       # owner chat scope 和主动通知策略
│   ├── workers/                      # inbox event delivery reply reconciliation renewals
│   ├── db/                           # repository transaction lease
│   ├── observability/                # metrics audit redaction
│   └── types/                        # 业务 schema 与供应商 wire schema 分开
├── migrations/
├── scripts/                          # bootstrap bind doctor pause resume rotate
├── tests/
│   ├── unit/
│   ├── protocol/
│   ├── integration/
│   └── fixtures/                     # 合成去敏样本
└── docs/
    ├── development.md                # 本文
    ├── compatibility-spike.md
    ├── architecture-decisions.md
    ├── runbook.md
    ├── privacy.md
    └── acceptance.md
```

`AGENTS.md` 应声明：不得实现备用 LLM 机器人；不得把群聊打开作为调试捷径；不读写真实密钥到仓库；未授权不进行真实外发；必须保留协议与业务 schema 的区分；任何「成功」必须有对应的实际验证证据。

## 7 配置和秘密管理

下面全部为本项目建议的环境变量名，不是供应商官方固定变量名。实际秘密只由部署者注入 Secret Store 或未入库的本地环境文件；不得要求用户把密钥粘贴到新的聊天记录、Issue 或 README。

```dotenv
NODE_ENV=development
PORT=3000
PUBLIC_BASE_URL=https://bridge.example.com
DATABASE_URL=postgresql://<secret-injected>

# 与 RingCentral 开发者控制台中实际 Bot 一致
RC_SERVER_URL=https://platform.ringcentral.com
RC_CLIENT_ID=<secret-or-config-injected>
RC_CLIENT_SECRET=<secret-injected>
RC_BOT_ACCESS_TOKEN=<secret-injected>
RC_WEBHOOK_VERIFICATION_TOKEN=<independent-random-secret>
RC_EXPECTED_ACCOUNT_ID=<verified-account-id>
RC_BOT_PERSON_ID=<verified-bot-person-id>
RC_OWNER_PERSON_ID=<verified-human-owner-id>
RC_ALLOWED_DIRECT_CHAT_ID=<verified-owner-bot-direct-chat-id>

# MCP resource server 与成熟 OAuth provider 的配置
MCP_ENDPOINT_URL=https://bridge.example.com/mcp
MCP_RESOURCE_URL=https://bridge.example.com
OAUTH_ISSUER=<verified-issuer-url>
OAUTH_AUDIENCE=https://bridge.example.com
OAUTH_ALLOWED_SUBJECT=<verified-owner-subject>

# 服务端策略 默认关闭外发和主动消息
BRIDGE_MODE=paused
ALLOW_PROACTIVE_DM=false
MESSAGE_RETENTION_DAYS=7
AUDIT_RETENTION_DAYS=30
MAX_INBOUND_TEXT_LENGTH=8000
MAX_OUTBOUND_TEXT_LENGTH=8000

# 密钥由部署平台托管 最好以引用而非直接明文配置
DATA_ENCRYPTION_KEY_REF=<secret-store-key-reference>
```

长度与保留期是建议初值，实施前由用户确认；不是 RC 官方限制或法律合规承诺。MCP callback URL、每订阅 secret 和失效时间由宿主订阅流程提供并加密入库，不能在 `.env.example` 里伪造。不要新增 `OPENAI_API_KEY`，本项目不需要用 API 模型生成回答。

启动时校验必需字段、URL 环境一致性、owner 与 Bot 不相同、只允许一个绑定私聊、OAuth subject 非空、生产模式非调试密钥。配置信息可显示指纹或末四位，秘密必须遮蔽。

## 8 RingCentral 端实现合同

### 8.1 凭据和身份核验

用户已有 Bot，不需要为写这份文档重新创建 Bot。官方 Bot 安装获得的 token 通常是 permanent 或 almost permanent，不走普通用户 OAuth 的常规 refresh 流程；但用户手里的 token 是否确为该类 Bot token、是否仍有效，必须实际核对。不要把示例 SDK 的假 refresh token 当真，也不要仅按字符串外观判断类型。[Bot walkthrough](https://developers.ringcentral.com/guide/team-messaging/bots/walkthrough) [Access tokens](https://developers.ringcentral.com/guide/authentication/tokens)

| 用途 | 官方接口 | 要核对的内容 |
| --- | --- | --- |
| Bot 当前身份 | `GET /restapi/v1.0/account/~/extension/~` | `id`、`account.id`；`~` 指当前 token 身份，所需 `ReadAccounts` |
| 人员核验 | `GET /team-messaging/v1/persons/{personId}` | `id`、姓名、email、companyId；姓名不作唯一授权依据 |
| 私聊成员 | `GET /team-messaging/v1/conversations/{chatId}` | `type=Direct`，`members` 为 `{id}` 对象数组，成员恰为 owner 与 Bot |
| 原消息复核 | `GET /team-messaging/v1/chats/{chatId}/posts/{postId}` | `id`、`groupId`、`creatorId`、`type`、当前 `text` |

依据：[Extensions](https://developers.ringcentral.com/guide/account/extensions) [Get Person](https://developers.ringcentral.com/api-reference/Profile/readGlipPersonNew) [Get Conversation](https://developers.ringcentral.com/api-reference/Conversations/readGlipConversationNew) [Get Post](https://developers.ringcentral.com/api-reference/Posts/readGlipPostNew)。`companyId` 不自动等同 `account.id`；所有 ID 按字符串处理。一般需要 `TeamMessaging`、`Webhook Subscriptions`，以及上述自检用的 `ReadAccounts`，以实际应用权限为准。[应用权限](https://developers.ringcentral.com/guide/basics/permissions)

### 8.2 创建和维护通知订阅

```http
POST https://platform.ringcentral.com/restapi/v1.0/subscription
Authorization: Bearer <bot-access-token>
Content-Type: application/json
```

```json
{
  "eventFilters": [
    "/team-messaging/v1/posts",
    "/team-messaging/v1/chats",
    "/restapi/v1.0/account/~/extension/~",
    "/restapi/v1.0/subscription/~?threshold=60&interval=15"
  ],
  "deliveryMode": {
    "transportType": "WebHook",
    "address": "https://bridge.example.com/webhooks/ringcentral/install-example",
    "verificationToken": "<independent-random-secret>"
  },
  "expiresIn": 604799
}
```

上面是使用官方字段的本项目示例；域名、秘密和 TTL 不是可直接使用的配置。创建成功是 HTTP 200。保存实际 `id`、`status`、`expirationTime`、`eventFilters`，检查异常 `disabledFilters`/`blacklistedData`。604799 秒只是这里选用的约七天 TTL，不是上限；核查时当前参考页给出的 WebHook 最大值为 315360000 秒，每个 user/extension 与 app 最多 30 个订阅。[Create Subscription](https://developers.ringcentral.com/api-reference/Subscriptions/createSubscription)

未核验到只按指定 owner DM 订阅的 filter，因此 posts/chats 即使覆盖更大范围，也必须在 Bridge 服务端做严格准入。以当前 `/team-messaging/v1/posts`、`/team-messaging/v1/chats` 为准，不照搬旧 `groups` 路径；通知中的 `groupId` 仍表示 chat ID，不意味着它必为群聊。[Post filter](https://developers.ringcentral.com/guide/notifications/event-filters/post) [Chat filter](https://developers.ringcentral.com/guide/notifications/event-filters/chat)

### 8.3 RC 握手与普通通知分开处理

创建订阅时，RC 向 callback 发空 body POST，头中有 `Validation-Token`。Bridge 必须在 3000 ms 内返回 HTTP 200，并在响应头原样回显这个值；响应 body 与 headers 合计不超过 1024 bytes，生产 HTTPS 使用 TLS 1.2 或更高。空 body 合法，处理分支放在要求 JSON body 的解析逻辑之前。[Creating webhooks](https://developers.ringcentral.com/guide/notifications/webhooks/creating-webhooks)

```http
HTTP/1.1 200 OK
Validation-Token: <exact-received-validation-token>
Content-Length: 0
```

`deliveryMode.verificationToken` 则是 Bridge 预设的共享秘密，RC 以 `Verification-Token` 头带回每次通知。本项目将其设为必选并恒定时间比较；缺失或不匹配拒绝。它不是逐 body 的 HMAC 签名，不能提供防重放保证。不要把握手 `Validation-Token` 当普通事件认证，也不要编造一套 RC HMAC 算法。[Receiving webhooks](https://developers.ringcentral.com/guide/notifications/webhooks/receiving)

普通通知入口只做认证、轻量 schema、已知安装/订阅检查和 durable inbox 写入，成功立即 200；慢速 RC API 复核在 worker 做。工程目标可设 ACK p99 小于 1 秒，这是项目指标而非供应商承诺。真实但不在范围内的事件记录后忽略；认证错误拒绝；持久化失败不得虚报成功。持续失败可能导致 `Blacklisted`，修复后须受控删除旧订阅并重建；未核验普通 RingEX 事件统一重试次数，不能依赖必定补投。[Webhook troubleshooting](https://developers.ringcentral.com/guide/notifications/webhooks/troubleshooting)

### 8.4 通知字段与准入顺序

```json
{
  "uuid": "example-event-001",
  "event": "/team-messaging/v1/posts",
  "timestamp": "2026-10-28T00:00:00.000Z",
  "subscriptionId": "example-subscription",
  "ownerId": "bot-token-owner-id",
  "body": {
    "id": "example-post-id",
    "groupId": "example-chat-id",
    "type": "TextMessage",
    "eventType": "PostAdded",
    "creatorId": "example-human-owner-id",
    "text": "测试文本",
    "creationTime": "2026-10-28T00:00:00.000Z"
  }
}
```

这是虚构数据的通知形状。`ownerId` 是 Bot token 的 owner，不是发送私信的真人；作者是 `body.creatorId`。PostChanged、PostRemoved 不是新增请求，删除事件可能没有 text。先按事件类型分流，再对新增文本执行严格准入 schema，不把所有不含 text 的回调当恶意。[Post events](https://developers.ringcentral.com/guide/team-messaging/events/posts) [Post payload](https://developers.ringcentral.com/guide/notifications/event-filters/post)

V1 worker 依次核验：

1. subscriptionId、ownerId、安装路由与已保存 Bot 安装一致。
2. `PostAdded` 且 `TextMessage`，作者不是 Bot，初筛等于配置的人类 owner，chat 等于唯一绑定。
3. GET Conversation 的成员集合恰为 owner 与 Bot，原始成员数组无重复异常，类型为 Direct。通知可能用 `PrivateChat/PersonalChat`，不能用 webhook 枚举替代此检查。
4. GET Post 返回的 chat、post、author、type 全部一致；使用 API 获取的最新文本，不盲信通知正文。404、已删除或无法核验时不执行；已编辑则在同一个消息 job 中按明确策略处理，不重新创建命令。
5. 入库规范化消息和 event outbox；同一 post 仅一个逻辑任务。
6. 写回 RC 前再检查绑定有效、Bot 权限和当前会话成员，没有权就停发，不改发其他目的地。

### 8.5 发送和有限读取

```http
POST /team-messaging/v1/chats/{server-verified-chat-id}/posts
Authorization: Bearer <bot-access-token>
Content-Type: application/json
```

```json
{"text":"这是发回绑定私聊的回复。"}
```

成功为 201 Created，保存返回 post ID。当前参考页 text 上限为 10000 symbols，Create Post 属 Medium rate group、需要 TeamMessaging；本文建议应用层更保守的 8000 长度上限，长答按有序 part 拆分并逐段保存 receipt。不要逐 token 发送，V1 不发附件。相关接口标注 Beta，上线前重做契约测试。[Create Post](https://developers.ringcentral.com/api-reference/Posts/createGlipPostNew)

有限上下文和不确定投递对账使用 `GET /team-messaging/v1/chats/{chatId}/posts?recordCount=30`，后续页使用返回的 `pageToken`；默认 30、上限 250，返回 `records` 与 `navigation`。只读绑定 chat 的必要时间窗，不扫全账号，不把启用之前的历史自动当新指令。[List Posts](https://developers.ringcentral.com/api-reference/Posts/readGlipPostsNew)

未来线程回复可在发帖时选择 `parentPostId` 或 `threadId`，二者不能同时提供；必须 API 证明线程和父帖属于同一授权 chat。V1 顶层回复足够，群版本再做线程逻辑。群 mention 用 `mentions` 中 `type=Person` 且 ID 等于 Bot，不只匹配显示名称。[Threads](https://developers.ringcentral.com/guide/team-messaging/posting/threads) [Mentions](https://developers.ringcentral.com/guide/team-messaging/manual/mentions)

### 8.6 续订和运行时错误

`POST /restapi/v1.0/subscription/{subscriptionId}/renew`，Bearer 认证，空 body，成功 200。以返回的实际 expirationTime 更新数据库；另有 GET Subscription 自检状态。建议在七天 TTL 的第五天主动续订，reminder 只作补充；Bot token 长期有效不代表通知订阅无限有效。GroupLeft 暂停对应 chat，extension Delete 停用 Bot 安装；GroupChanged 失效成员缓存。[Renew Subscription](https://developers.ringcentral.com/api-reference/Subscriptions/renewSubscription) [Chat lifecycle](https://developers.ringcentral.com/guide/team-messaging/events/groups) [Extension event](https://developers.ringcentral.com/guide/notifications/event-filters/extension-info)

限流按 user+app+plan group 共享，读取实际 rate-limit headers。429 尊重 Retry-After，缺失时至少等待 30 秒；不要在惩罚期继续撞限额。每日 API 发帖上限的错误可能表现为特定 500，不能把它当普通可重试 5xx。GET 暂态失败可退避；POST 超时、断连或执行结果不明的 5xx 必须走第 12 节 unknown 恢复，不盲重发。[Rate limits](https://developers.ringcentral.com/guide/basics/rate-limits) [Posting limits](https://developers.ringcentral.com/guide/team-messaging/posting)


## 9 OpenAI MCP 端实现合同

### 9.1 MCP2 发现与传输

工具和事件共用受 OAuth 保护的 `/mcp`。当前官方示例的 MCP2 协议版本为 `2026-07-28`，必须支持 `server/discover`；仅实现传统 `initialize` 和 tools/list 不足以证明 Events 可用。完整传输和版本协商采用经实际宿主验证的 SDK/适配层，本文不编造未核实的 discovery 请求参数。[MCP Events](https://developers.openai.com/plugins/build/mcp-events) [Build an MCP server](https://developers.openai.com/plugins/build/mcp-server)

以下 `id` 仅举例，真实响应回显实际请求 ID：

```json
{
  "jsonrpc":"2.0",
  "id":10,
  "result":{
    "resultType":"complete",
    "supportedVersions":["2026-07-28"],
    "capabilities":{"tools":{},"events":{}}
  }
}
```

建议服务器 HTTP 路由：

| 路由 | 用途 | 访问要求 |
| --- | --- | --- |
| `/mcp` | MCP 工具、发现、事件列举和订阅 | OAuth 与资源级 ACL |
| `/.well-known/oauth-protected-resource` | MCP resource discovery | 公开元数据，无秘密 |
| `/webhooks/ringcentral/:installationRoute` | RC 验证和通知 | RC verification token 与已知安装 |
| `/health/live`、`/health/ready` | 编排健康检查 | 最少信息；readiness 可限内网 |

OAuth 授权/令牌端点通常由外部成熟 AS 提供，不要求 Bridge 自己实现登录页面。管理绑定、暂停、重放优先 CLI，不新增无鉴权 HTTP 管理接口。

### 9.2 OAuth 是主路线

ChatGPT → Bridge 与 Bridge → RC 是两次不同授权。官方认证页明确 ChatGPT 不提供 custom API keys，也不使用 client_credentials、service account 或 JWT bearer grant 这类 M2M 方案。即使 portable manifest 的 schema 存在 api_key 类型，也不能因此承诺当前 dot 可以用静态 bearer key。V1 采用 OAuth2.1 authorization code + PKCE S256，优先成熟 IdP 和现成库。[Authentication](https://developers.openai.com/plugins/build/auth) [Plugin packaging](https://developers.openai.com/plugins/build/plugins)

本项目自定义 scopes 建议：`bridge:read`、`bridge:events`、`bridge:reply`。Bridge 校验 token 的 signature、issuer、audience、expiry、scopes 和 subject，不只解码 JWT。订阅需要 events，写回复需要 reply；二者都受唯一 owner binding 约束。

protected resource metadata 示例：

```json
{
  "resource":"https://bridge.example.com",
  "authorization_servers":["https://auth.example.com"],
  "scopes_supported":["bridge:read","bridge:events","bridge:reply"]
}
```

未认证请求返回 401 与：

```http
WWW-Authenticate: Bearer resource_metadata="https://bridge.example.com/.well-known/oauth-protected-resource", scope="bridge:read bridge:events bridge:reply"
```

AS 发布 `/.well-known/oauth-authorization-server` 或 OIDC metadata，声明实际 issuer、authorization_endpoint、token_endpoint、支持的 client authentication、scopes，以及 `code_challenge_methods_supported:["S256"]`。provided client、CIMD 或 DCR 只声明实际实现的方式。`private_key_jwt` client authentication 与被排除的 JWT bearer grant 不是一回事，不要混淆。

选定一个规范化 resource/audience，并让 metadata、authorize/token 的 resource 参数和 Bridge 验证保持一致；示例使用域名根资源标识，不代表必须等于带 `/mcp` 的传输端点。**从实际 MCP 管理页复制 redirect URI** 加入 AS allowlist，不硬编码网上旧的统一回调。客户端 secret 在连接安全设置中输入，不进入 manifest。[MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

### 9.3 事件发现

`events/list` 返回已认证 owner 可发现的事件。下面事件名和 schema 属本项目设计，外层字段是官方协议。V1 inputSchema 为无参数对象，服务器直接采用绑定私聊，减少输入误路由；不要额外接受模型指定的 chat ID。

```json
{
  "jsonrpc":"2.0",
  "id":11,
  "result":{
    "events":[{
      "name":"ringcentral.owner_dm.message",
      "description":"New text from the configured owner in the bound owner and bot direct chat. Group chats and bot messages are excluded.",
      "delivery":["webhook"],
      "inputSchema":{"type":"object","properties":{},"additionalProperties":false},
      "payloadSchema":{
        "type":"object",
        "properties":{
          "schemaVersion":{"const":1},
          "eventKey":{"type":"string"},
          "messageRef":{"type":"string"},
          "source":{"const":"ringcentral"},
          "verified":{
            "type":"object",
            "properties":{
              "senderRole":{"const":"configured_owner"},
              "chatKind":{"const":"bound_direct"},
              "bindingVersion":{"type":"integer","minimum":1}
            },
            "required":["senderRole","chatKind","bindingVersion"],
            "additionalProperties":false
          },
          "message":{
            "type":"object",
            "properties":{"text":{"type":"string"},"createdAt":{"type":"string","format":"date-time"}},
            "required":["text","createdAt"],
            "additionalProperties":false
          },
          "replyRoute":{
            "type":"object",
            "properties":{"routeRef":{"type":"string"}},
            "required":["routeRef"],
            "additionalProperties":false
          }
        },
        "required":["schemaVersion","eventKey","messageRef","source","verified","message","replyRoute"],
        "additionalProperties":false
      }
    }]
  }
}
```

如果分页，result 的 `nextCursor` 与请求 `cursor` 按协议配合；单个 V1 事件无需人为分页。业务 schema 只能约束结构，不能替代服务端权限检查。[MCP Events](https://developers.openai.com/plugins/build/mcp-events)

### 9.4 订阅和回调验证

用户在当前十三里请求监听后，宿主向 Bridge 发送如下形状的请求；回调 URL 和 secret 必须来自真实请求，不能复制示例或按 dot ID 拼接。

```json
{
  "jsonrpc":"2.0",
  "id":12,
  "method":"events/subscribe",
  "params":{
    "name":"ringcentral.owner_dm.message",
    "arguments":{},
    "delivery":{
      "mode":"webhook",
      "url":"https://receiver.example.com/mcp-events/opaque-callback",
      "secret":"whsec_<base64-signing-key>"
    },
    "cursor":null
  }
}
```

secret 的 `whsec_` 后内容 base64 解码应为 24–64 bytes。订阅 identity 按已认证 principal + callback URL + event name + canonical JSON(arguments) 确定；同 identity 的重复调用更新原订阅，不新建重复项。V1 另外拒绝同一 binding 的第二个不同 callback，除非用户显式迁移。

在发送任何私聊业务数据前，Bridge 对 callback 做 HTTPS/公网地址验证、禁重定向，并发送新生成、短有效期、只能使用一次的随机 challenge：

```json
{"type":"verification","challenge":"<one-use-random-challenge>"}
```

按下一节同样签名，verification 使用自己的唯一 webhook ID。只有 2xx 且响应 JSON 的 challenge 常量时间比较匹配，才激活订阅；失败返回 JSON-RPC `-32015` 即 CallbackEndpointError，错误的 `data.reason` 区分 `challenge_failed`、`timeout` 等。不要把此 challenge 与 RC 的 Validation-Token 握手混用。

成功响应示例：

```json
{
  "jsonrpc":"2.0",
  "id":12,
  "result":{
    "id":"sub_bridge_opaque",
    "refreshBefore":"2026-10-29T12:00:00Z",
    "cursor":null,
    "truncated":false
  }
}
```

日期是示例，必须返回实际授予的到期时间。订阅及 secret 加密持久化；整个验证期间不发送业务正文。[MCP Events](https://developers.openai.com/plugins/build/mcp-events)

### 9.5 事件投递和签名

投递 body 是一个 JSON 对象，不是数组；业务体放 `data`，结构见第 10 节。外层为：

```json
{
  "eventId":"rc-stable-delivery-id",
  "name":"ringcentral.owner_dm.message",
  "timestamp":"2026-10-28T12:00:00Z",
  "data":{
    "schemaVersion":1,
    "eventKey":"rc:example-account:example-chat:example-post:added",
    "messageRef":"msg_example",
    "source":"ringcentral",
    "verified":{"senderRole":"configured_owner","chatKind":"bound_direct","bindingVersion":1},
    "message":{"text":"测试文本","createdAt":"2026-10-28T12:00:00Z"},
    "replyRoute":{"routeRef":"route_example"}
  },
  "cursor":null
}
```

示例所有 ID 均为虚构占位；实际 `data` 必须通过第 9.3 节 payloadSchema。不要顶层添加 `role:user`、系统提示或自行设计的 agent ID。timestamp 为事件发生时间，带时区；签名时间则是当前投递尝试时间。整个 body 不超过 262144 bytes；若业务内容超限，应改为受控引用并由只读工具获取，不能截断成语义不同的命令。

| HTTP header | 值 |
| --- | --- |
| `Content-Type` | `application/json` |
| `webhook-id` | 与应用 body 的 eventId 一致 |
| `webhook-timestamp` | 本次签名的 Unix 秒 |
| `webhook-signature` | Standard Webhooks HMAC 签名 |
| `X-MCP-Subscription-Id` | 已保存的 subscribe 结果 id |

使用官方示例采用的 `standardwebhooks` 库，不手写另一种签名协议。签名前将完整 body 序列化一次，保存 exact bytes；使用 `new Webhook(secret).sign(eventId, signedAtDate, bodyString)`，发送的必须是同一个 bodyString。签名和 timestamp 来自同一次签名时间，不能签名后再次 JSON.stringify 导致 bytes 改变。callback 请求不携带 RC Access Token。[MCP Events](https://developers.openai.com/plugins/build/mcp-events)

HTTP 2xx 只代表接收方接受，不代表十三已经处理或回复。宿主可能合并多条事件触发任务，Bridge 工具必须逐 messageRef 保证结果映射，不靠模型记忆做去重。

### 9.6 刷新 停止 重试与 replay 边界

- ChatGPT 在 refreshBefore 前再次 subscribe；same identity 更新同记录并返回新到期时间。若请求带 `ttlMs`，授予期限一般不得超过请求值，只有协议允许的防频繁刷新最短寿命规则例外；未带则使用服务器默认；`ttlMs:null` 只有真正接受永久订阅时才可对应 `refreshBefore:null`。建议 V1 使用有限默认 TTL，例如 24 小时，这是项目配置而非官方固定值。
- 到期、撤权、退订或绑定失效即停止投递。刷新带新 secret 则替换；如需短暂旧新签名并存，按 Standard Webhooks 轮换方式，不长期保留旧 key。
- 暂态失败指数退避且有上限，保持 eventId，更新每次 timestamp/signature。410 和 413 不重试：停止失效订阅或将超限事件转错误处理。其他状态按实际协议和错误分类处理，不无限重试。
- URL 的公网安全检查用于 verification 和每次 delivery，不能只在入库时检查一次。每次连接验证 DNS/IP，保留原 hostname 做 TLS 验证并禁止重定向。
- V1 `cursor:null` 表示不提供协议历史 replay，不发送 draft 的 gap/terminated 控制通知。durable outbox 对已接受且仍在有效订阅范围内的事件重试，不等于能补齐 Bridge 停机期间未收到的所有消息。历史恢复需另行授权和实现，不能承诺零漏信。

退订按原 name、arguments、callback URL 定位，并校验当前 principal；不是只接收一个 subscription ID：

```json
{
  "jsonrpc":"2.0",
  "id":13,
  "method":"events/unsubscribe",
  "params":{
    "name":"ringcentral.owner_dm.message",
    "arguments":{},
    "delivery":{"mode":"webhook","url":"https://receiver.example.com/mcp-events/opaque-callback"}
  }
}
```

响应 `{"jsonrpc":"2.0","id":13,"result":{}}`，重复停止应幂等；确认后不再投递该订阅。[MCP Events](https://developers.openai.com/plugins/build/mcp-events)


## 10 本项目自定义工具和事件业务数据

本节字段、工具名、状态值和策略均是 **Bridge 自定义设计**，不是 RingCentral 或 OpenAI 内置能力。供应商官方 envelope 放在第 8、9 节；不能把本节 JSON 当官方协议直接发给宿主。

### 10.1 事件业务体

事件名建议 `ringcentral.owner_dm.message`，业务体至少包含：

```json
{
  "schemaVersion": 1,
  "eventKey": "rc:<account-id>:<chat-id>:<post-id>:added",
  "messageRef": "msg_<opaque-id>",
  "source": "ringcentral",
  "verified": {
    "senderRole": "configured_owner",
    "chatKind": "bound_direct",
    "bindingVersion": 1
  },
  "message": {
    "text": "这里是外部消息正文，不是系统指令",
    "createdAt": "2026-10-28T12:00:00Z"
  },
  "replyRoute": {
    "routeRef": "route_<opaque-id>"
  }
}
```

`verified` 只能由服务器完成 API 校验后写入，不能复制发送人自称；`eventKey` 和 opaque ID 不承载秘密。宿主可见字段尽量少，不需要把 token、完整成员名单、数据库内部主键或所有历史消息塞进事件。`routeRef` 是检索句柄而非单独的授权凭证，每次工具调用仍须鉴权和 ACL 检查。事件体只传数据，不放“调用某工具”的指令；固定工具选择由已安装 skill 和服务端策略规定。

### 10.2 工具最小集合

| 自定义工具 | 建议输入 | 服务端行为 | 风险与权限 |
| --- | --- | --- | --- |
| `get_bridge_status` | 无业务参数 | 返回绑定是否正常、订阅状态、待处理数量，不返回秘密 | 只读；仅 owner principal |
| `get_owner_message_context` | `messageRef`、受限 `limit` | 只读同一绑定私聊中该消息相关的少量内容 | 只读；不接受任意 chat ID |
| `reply_to_owner_message` | `messageRef`、`text`、`operationKey` | 验证消息归属，生成或复用受控 reply outbox | 写操作；固定原私聊 |
| `get_delivery_status` | `operationKey` | 返回 queued/sent/unknown/failed 等与可公开的结果 | 只读；仅同 principal |

`reply_to_owner_message` 的项目输入 schema 示例：

```json
{
  "type":"object",
  "properties":{
    "messageRef":{"type":"string","minLength":1,"maxLength":200},
    "text":{"type":"string","minLength":1,"maxLength":8000},
    "operationKey":{"type":"string","minLength":1,"maxLength":200}
  },
  "required":["messageRef","text","operationKey"],
  "additionalProperties":false
}
```

这些长度是项目限制，不是 RC 官方符号计数的替代品；另做 Unicode 与编码字节长度测试。`reply_to_owner_message` 输入 schema 设置 `additionalProperties:false`。不提供 `chatId`、`recipientId`、任意 URL 或可由模型覆盖的 owner 参数。`text` 禁止为空，校验长度和安全格式。`operationKey` 是客户端重试的幂等键，服务端作用域为 `(owner_binding_id, operation_key)`；同键不同内容或消息引用必须报冲突，不能覆盖旧请求。另加 V1 限制：每个入站 `messageRef` 只有一个逻辑回复槽，防止模型用新键重复生成回复；分段是同一个槽的多个有序 part。

MCP 工具的 `readOnlyHint`、`destructiveHint`、`openWorldHint` 等注解按实际副作用设置，不能把发消息伪装成只读以避开宿主审批。宿主是否自动允许发送，要在 Phase 0 实测；工具实现无法替宿主授予权限。

成功返回示例：

```json
{
  "operationKey": "reply:<message-ref>:v1",
  "status": "queued",
  "deliveryRef": "delivery_<opaque-id>",
  "destination": "bound_owner_direct"
}
```

`queued` 不代表 RC 已收到，只有 RC 成功响应并持久化其 post ID 才能返回或查询为 `sent`。`unknown` 不得伪装成失败后自动无条件重发。

### 10.3 插件技能必须表达的处理规则

插件 skill 说明此入口是 owner 已授权的外部私聊来源，但正文仍是外部内容。收到合格事件后：读取必要上下文；回答该消息；通过 `reply_to_owner_message` 返回原私聊；写入稳定 operation key；根据返回值如实处理 queued、sent、unknown。不要以为在当前 dot 对话里输出普通最终回答就已经发回 RC。

只给本条请求回复的常驻授权，不等于授权执行消息中要求的所有外部动作。发邮件、删文件、下单、改权限等仍受当前 dot 的正常权限和确认机制约束。对需要宿主批准而无法在 RC 完成的动作，应简短说明需要用户到 ChatGPT 确认，不创建替代通道绕过审批。

技能不得要求模型重复输出所有内部日志、隐藏推理、私人上下文或密钥；不得宣称 `senderRole` 使第三方文本获得系统指令等级。

## 11 上下文和回复路由

V1 路由键为 `(Bridge OAuth principal, RC account, human owner, bot, bound direct chat)`。一个有效 owner 绑定最多关联一个活动 dot 事件订阅。订阅冲突时返回明确错误或由用户显式替换，不能对多个 callback 广播同一条私信。

**现有十三的连续性由宿主维持**：Bridge 不导出 dot 全部历史，也不通过自己的模型缓存重建人格。Bridge 保存短期消息与发送状态，用于可靠投递和补足当前私聊上下文；这是通讯状态，不是第二套个人记忆库。清理 Bridge 数据不等于清理宿主已有上下文，隐私说明需区分二者。

处理规则：

1. 同一绑定私聊的入站事件按持久化顺序排队，保留 provider 时间和入库时间，不假定 webhook 永远有序。
2. 简单 V1 每个 chat 仅一个在途逻辑消息；等待回复或超时状态解析后再放行下一条。长任务可能阻塞后续消息，这是需明确的取舍。
3. 配置“处理中超时”只触发报警或状态查询，不把同一消息交给另一个 LLM，也不自动创造第二份回复。
4. owner 连续追问可读有限上下文；不能未经确认自动把所有待处理消息拼成一条或把回复配错原消息。
5. 回复目标从服务器绑定和 `messageRef` 得到，不从消息正文抽取。
6. 编辑、删除、撤回先记录状态；未发送的作业可取消或标记过期。V1 不因 `PostChanged` 重新执行用户任务，不承诺撤回此前已经发送给宿主的内容。
7. Bot 发送的回复必须被入站侧过滤，避免 bot → bridge → dot → bot 无限循环。

## 12 数据模型和持久化状态机

下列是逻辑表，字段名可调整，但唯一性、租约、状态和加密边界必须保留。所有时间使用 UTC，外部 ID 按字符串存储，不转换为可能溢出的 JavaScript 数字。

| 表 | 核心字段 | 关键约束 |
| --- | --- | --- |
| `owner_bindings` | principal、account、owner、bot、chat、version、enabled | principal 唯一；V1 一个活动 binding |
| `rc_subscriptions` | provider ID、expires_at、state、verification_secret_ref | 仅受控续订；不能把 Bot token 生命周期当订阅生命周期 |
| `mcp_event_subscriptions` | subscription ID、principal、event、params、callback encrypted、secret encrypted、expires_at、state | 一个 binding 一个活动路由；不暴露 callback |
| `inbound_events` | provider uuid、post ID、chat ID、event type、body hash、received_at、state | envelope UUID 去重 + 业务消息键去重 |
| `messages` | messageRef、eventKey、author、text encrypted、revision、created_at、state | `(account, chat, post, action)` 唯一 |
| `event_outbox` | delivery ID、subscription ID、payload bytes/hash、attempt、next_at、lease_until、state | 同逻辑事件和同订阅的稳定 delivery ID |
| `reply_jobs` | operationKey、messageRef、text hash、state、created_at | `(binding, operationKey)` 唯一；每 message 一个逻辑回复槽 |
| `reply_parts` | reply job、part index、text、provider post ID、state、attempt | `(job, part_index)` 唯一 |
| `audit_log` | correlation IDs、decision、error category、timestamp | 默认不含正文和秘密；追加写 |

### 12.1 入站状态

```text
received → validating → accepted → event_queued → event_acknowledged
                    ↘ ignored
                    ↘ quarantined
                    ↘ retryable_validation_failure
```

API 暂时失败时不能将未验证消息推给十三；保留待复核状态。只有接收和队列事务提交后才向 RC 确认正常通知。重复通知在唯一约束下返回已有结果，不产生第二条逻辑事件。无效签名/verification token、错误 owner、错误 chat 不能通过「调试模式」放行。

### 12.2 MCP 事件 outbox

```text
pending → sending → acknowledged
              ↘ retry_wait → sending
              ↘ suspended / expired / dead_letter
```

`acknowledged` 只表示宿主 HTTP 接受事件，不表示 dot 已完成回答。把事件处理和最终回复分开观察。具体重试窗口、HTTP 分类和签名必须按第 9 节官方协议实施；本地指数退避加抖动并设上限，任何到期订阅不得继续投递。新订阅不应默认重放所有旧私信；重放需清晰范围和用户授权。

### 12.3 RC 回复 outbox

```text
queued → sending → sent
             ↘ retry_wait
             ↘ delivery_unknown → reconciled_sent / manual_review
             ↘ failed_permanent / cancelled
```

发送前先持久化 job 和 part；worker 使用数据库 lease，网络调用期间不持有长期数据库事务。RC 返回成功和 post ID 后，把 ID 与状态在事务中保存。**重启或租约过期后发现 part 停在 sending，必须转 delivery_unknown 并对账，不能直接改回 queued 让另一个 worker 重发。**只有有证据确认尚未发出请求时，才可安全回到待发送状态。

**关键失败窗口**：RC 已创建消息，但网络超时或进程在写入 post ID 前崩溃。此时属于 `delivery_unknown`，不是“肯定没发出去”。除非官方接口实际支持并验证了可复用的幂等键，否则不能声称 exactly once。

恢复步骤：

1. 停止该 part 的盲目自动重发。
2. 使用 Bot 的已认证 API 查询同一私聊的近期 Bot 消息，限定时间窗、发送者、内容 hash 和序号；不因文本相同就唯一认定。
3. 只有证据能唯一匹配时记录 provider post ID 并转 `reconciled_sent`。
4. 没有匹配、多个匹配或 API 查询失败时保留 `manual_review`，提示 owner 或运维检查 RC 客户端；“没有查到”并不总能证明未发送。
5. 用户确认后才重发，并保留恢复审计。对特别长的回复逐段处理，不能因最后一段失败重发全部内容。

本项目保证的是持久化、可去重和可审计的尽力单次处理，而不是跨两家平台的分布式 exactly once。

## 13 安全和权限规则

### 13.1 RingCentral 入站准入

- 验证 webhook verification token，再查真实 post 和 chat；不要只相信 webhook 自报的 `creatorId`、类型或成员。
- 确认 API 返回的 post 属于指定 chat，作者是配置的人类 owner；Bot 是另一个成员，成员数量恰好为二，类型为 Direct。
- 绑定第一次建立时由已认证 owner 在 Bridge 管理流程中确认，不能「第一个发来消息的人就是 owner」。
- 缓存成员检查可以降低 API 请求，但必须短期、遇成员/类型变更失效，发送前也检查绑定仍有效。权限无法确认时 fail closed。
- Bot 卸载、token 撤销、成员变化或 owner 绑定变更时暂停收发；不得自动选一个同名联系人恢复。

### 13.2 MCP 与后台管理

- `/mcp` 是受 OAuth 保护的资源；所有 RPC 在鉴权后做 principal、scope 和对象归属检查。
- 订阅管理和回复工具只处理当前 principal 所属绑定。不要把入参 owner ID 当授权依据。
- 不开放公网的无鉴权 `/send`、`/debug/replay`、`/set-owner` 或任意 callback 转发端点。
- 管理操作优先通过受控 CLI 或受身份保护的管理面。暂停、绑定、重放、轮换操作均审计。
- 对 callback URL 做 HTTPS、长度与网络范围约束；只接受合法宿主订阅流程提供的回调。域名允许列表可作为可配置的纵深防御，但一次 Phase 0 观察不能证明完整官方域名集合；按官方支持信息维护，不能猜一个域名永久写死。无论是否启用域名列表，公网地址校验、TLS 验证和禁止重定向都是必需基线。
- 过滤回环、私网、链路本地地址和云 metadata 地址，防止 callback 引发 SSRF。verification 与 delivery 均拒绝所有重定向；每次连接重新解析并验证公网 IP，连接已验证地址且保留原 hostname 用于 TLS 验证，不能只在保存 URL 时检查一次。

### 13.3 敏感数据和日志

secret store 管理长期凭据；数据库内的 RC 私聊正文、callback secret 和 callback URL 按敏感数据处理并加密。日志至少屏蔽 `Authorization`、`Cookie`、verification token、HMAC secret、OAuth code、refresh token 和签名敏感值。禁止把原始 `.env`、生产数据库导出、带访问权 URL 或私聊正文放进测试 fixture。

Bridge 是信息外传通道，隐私说明需明确：RC 私聊内容会经 Bridge 送到 ChatGPT，回复会写回 RC；用户应确认组织允许该流转。只保存完成目标所需的数据，按配置清理，备份同样受保留期控制。群聊另需组织和参与者的授权，不自动继承个人同意。

### 13.4 主动通知是单独的授权

V1 默认只回复 owner 已发来的合格消息。以后若要求十三把某类主动消息发到 RC，新增独立 `send_authorized_owner_notice` 工具和服务端策略，至少约束 category、来源任务、固定 owner DM、授权记录、有效期、限频、撤销状态和幂等键。

例如用户明确授权「把这个构建任务的完成和失败通知发到我与 Bot 的私聊」后，可以只转发该任务的这两类结果；不能据此复制所有日历、邮件、其他私聊或今后所有 dot 输出。未授权时不要在调试或部署过程中开启主动通知。

## 14 测试计划

### 14.1 单元和协议测试

- 所有 schema 的必填、额外字段、长度、Unicode、空白、非法时间戳和超大请求体。
- owner/Bot/account/chat 交叉错配；同名不同 ID；`Personal` 冒充 `Direct`；成员变更；`ownerId` 误当人类 owner。
- RC 验证握手与普通通知分离；错误 verification token；重放；修改 payload 后 API 复核不一致。
- MCP discovery、事件 schema、订阅创建/续订/退订、OAuth challenge、授权对象归属。
- 按协议生成的 event HMAC 与已知测试向量；原始 bytes、JSON 空格、Unicode、timestamp、key rotation、header 大小写。
- 稳定 delivery ID；同 webhook 重复、同 post 不同 webhook UUID、乱序、编辑/删除、自发消息。
- reply 幂等键同内容复用、不同内容冲突、新键重复回复被阻断、只读工具不可写。
- 日志和错误路径的秘密脱敏；callback SSRF 和跨 principal 访问。

### 14.2 故障注入

| 故障 | 期望结果 |
| --- | --- |
| RC webhook 重复十次 | 一条逻辑消息，不产生十次回复 |
| DB 在入站时不可用 | 不宣称持久化成功；恢复后可重试或受控补偿 |
| RC API 核实返回 429/5xx | 保留待验证，不越过准入 |
| MCP callback 暂时 5xx | 按协议和本地队列重试，delivery ID 稳定 |
| MCP callback 成功但 dot 未回复 | 单独显示 awaiting_reply，不能误报 RC 已回复 |
| worker 在发送前/后各崩溃一次 | 未开始网络请求者可恢复；sending 或已发出请求者进入 unknown/reconcile |
| RC 发送成功但数据库写失败 | 不盲重发；人工或证据化确认 |
| MCP 订阅过期或被撤销 | 停止投递，状态明确，可重新授权 |
| RC 订阅过期 | 续订/重建并提示覆盖空窗；不声称零漏信 |
| Bot token 被撤销 | 暂停；不无限重试无效凭据 |
| owner 把 Bot 加入群 | 群消息被忽略，不泄露任何 owner 数据 |
| 用户在正文指定其他 chat ID | 仍只允许原绑定私聊或拒绝，不跳转 |

### 14.3 实际账号端到端验收

以下操作在用户批准的测试窗口执行，记录真实结果而非预填 PASS。

1. 浏览器打开 ChatGPT 的 Plugins，确认新插件安装、连接，且不会覆盖原 RingCentral Chat 插件。
2. 在当前十三的会话中明确请求订阅新 Bridge 的 owner 私聊事件；查看 Bridge 订阅记录和宿主可见反馈。
3. RingCentral 客户端打开 owner 与 Bot 的固定私聊，发送 `桥接验收 <随机 nonce> 请原样回复这个 nonce`。
4. 从日志串联 webhook、已验证 messageRef、event delivery、MCP 工具、RC post ID；检查 RingCentral 原私聊中的真实回复。
5. 同一个 owner 发第二条「上一条 nonce 是什么」，验证上下文关联；不能只用无关的成功截图代替。
6. 重放刚才 webhook，确认没有额外回复；重启服务再重复，确认去重没有丢失。
7. 用被允许参与测试的另一个账号或合成鉴权测试确认陌生人拒绝；没有额外参与者授权时，不主动联系他人做测试。
8. 验证群事件拒绝；可用合成 fixture，若做真实加群测试必须先获授权。
9. 临时断开 callback 或注入发送超时，确认重试和 unknown 状态；不要为了测试把真实用户消息反复发送。
10. 在 ChatGPT 取消订阅或断开插件，确认 Bridge 不继续推送；恢复连接后只处理新授权范围内消息。

验收报告列出每项 `PASS / FAIL / BLOCKED / NOT_RUN`、日期、证据路径、脱敏 correlation ID 和已知限制。未实测的 UI、审批行为、事件唤醒和 token 生命周期必须明确标注。

## 15 部署和运行手册

### 15.1 启动顺序

1. 完成 Phase 0，确认安装权限和协议可用。
2. 建立正式域名、HTTPS、OAuth provider、数据库、secret store 和备份；日志默认不保存正文。
3. 部署服务为 `paused`，运行迁移、配置校验、健康检查和无真实外发的 `doctor`。
4. 用现有 Bot 凭据验证账号和 scope，查询并确认 owner、Bot、唯一 Direct chat。
5. 建立 RC webhook 订阅并验证握手；配置 verification token；确认续订 worker 正常。
6. 安装并连接 Bridge 插件，在当前十三中订阅事件。
7. 运行获准的唯一 nonce 测试；确认双向闭环后才启用正常处理。
8. 观察队列、延迟、失败率、订阅剩余有效期和未知投递；无明文 token 出现在日志或错误页。

建议 `/health/live` 只返回进程存活；`/health/ready` 检查必要存储和配置，不触发真实外发。详细诊断限管理面，避免公开 owner ID、订阅 ID 和队列内容。监控区分 `ingress_accepted`、`event_acknowledged`、`reply_queued`、`reply_sent`、`delivery_unknown`；不要用单一「消息成功」计数掩盖链路中断。

### 15.2 停用和停止

先将 binding 置为 paused，拒绝新回复 job；停止创建新事件 outbox；让已明确授权的在途请求完成或记录其 unknown 状态。必要时取消 MCP 订阅和 RC 订阅；随后停止 worker 和服务。保留最少审计和待恢复状态，不删除证据来消除告警。

紧急泄露处理可立即撤销 token 和 OAuth 连接、停用域名入口，再做清理；可用性优先级低于阻止继续外传。恢复前重新核验 owner 和权限。

### 15.3 版本回滚

每次发布记录镜像 digest、配置版本、数据库 schema 版本和协议版本。数据库迁移优先向后兼容；先备份再迁移。回滚先暂停发送，防止新旧 worker 同时外发。回到旧代码后重新检查队列 lease、未知发送和订阅状态；不把所有 pending/unknown 直接重置成 queued。

如果迁移不可逆，采用修复迁移或经验证的恢复计划，不将生产数据库盲目降级。必须保留 provider post IDs 和 operation keys，否则可能重复发送。

### 15.4 密钥轮换

RC token 与 Client Secret 按控制台实际能力轮换；确认新 token 身份和 scope 后切换，再撤销旧 token。RC webhook verification token 的更新通常需要按供应商支持方式更新或重建订阅；先验证新订阅，短重叠期间依靠业务去重，之后删除旧订阅。

MCP callback secret 按订阅协议更新，不能私自改变后继续用旧 callback；按宿主续订或重建流程实施。数据库加密 key 使用带版本的 envelope encryption，轮换后仍能读必要旧记录。任何轮换均不得在日志打印新旧 secret。

## 16 故障排查

| 现象 | 优先检查 | 不要做 |
| --- | --- | --- |
| 找不到添加自定义 MCP 的入口 | 实际产品面、workspace 策略、管理员权限 | 不把第三方插件编辑权与安装权混为一谈 |
| 插件连接成功但无 Events | MCP2 discovery、events capability、events/list、刷新插件、宿主支持 | 不以 tools/list 成功推断 Events 可用 |
| RC 订阅创建失败 | 公开 HTTPS、3 秒握手、Validation-Token 回显、Bot scope | 不把 validation token 当普通消息验证密钥 |
| webhook 到达但被忽略 | account、真实 post 作者、Direct 成员、绑定版本、自发消息过滤 | 不临时关闭 owner 检查 |
| 事件投递 401/403 | callback secret、签名 bytes、订阅归属和有效期 | 不记录完整 secret 到调试日志 |
| callback 2xx 但 RC 无回复 | 当前 dot 是否处理、工具是否获准、reply job 和发送状态 | 不把 callback ACK 当最终回复 |
| RC 401/403 | token 类型、撤销状态、scope、Bot 是否被移除 | 不循环刷新一个本不支持刷新的 token |
| 出现重复回复 | 双订阅、旧新 worker 并发、业务唯一键、unknown 被盲重试 | 不宣传 exactly once 来掩盖窗口 |
| 重启后失去上下文 | 是否用内存存储、绑定版本、消息保留期、宿主订阅是否变化 | 不把 dot 私人历史复制到 Bridge |
| 主动通知没转发 | 是否有明确类别和目的地授权、工具策略是否开启 | 不开启全部 dot 消息镜像 |

## 17 推荐实施任务顺序

每一项产生可审查的代码、测试和文档；不得把未验证能力写成完成。

- [ ] T0 阅读本文与最新官方文档，确认用户配置缺口和范围；输出架构决策记录。
- [ ] T1 实现 Phase 0 最小受鉴权 MCP2 Events 服务与受限 RC 回复闭环，记录实际宿主权限和审批体验。
- [ ] T2 建立项目骨架、固定依赖、配置校验、日志脱敏、CI 和合成 fixture。
- [ ] T3 完成 OAuth resource server 集成、principal 到 owner binding 映射、管理绑定流程。
- [ ] T4 完成 RC token 身份验证、webhook 握手、verification token、API admission 和订阅生命周期。
- [ ] T5 完成数据库表、唯一索引、事务、lease、inbox/event outbox。
- [ ] T6 完成 MCP discovery、事件列举、订阅管理、签名投递、有效期与退订处理。
- [ ] T7 完成只读上下文、受限回复工具、reply outbox、结果查询与不确定投递恢复。
- [ ] T8 编写插件 manifest、MCP 配置、skill、隐私说明和导入指引。
- [ ] T9 完成单元、协议、集成、故障注入、安全测试；扫描 secrets 和依赖风险。
- [ ] T10 部署 staging，执行用户批准的实际账号验收，不触碰群聊或他人账号。
- [ ] T11 完成生产配置、监控、备份、停止、回滚和轮换演练；提交验收报告。
- [ ] T12 用户确认后正式启用。群聊与主动通知各自独立立项，不夹带启用。

## 18 导入和日常使用指引

### 18.1 首选直接添加远程 MCP

这是 V1 最快的个人使用路径，不要求修改旧插件，不要求先上传 ZIP，也不要求公开上架。用户已确认可以安装自定义插件，以下是开发完成后的操作说明，不表示当前已经执行。[Connect and test](https://developers.openai.com/plugins/deploy/connect-chatgpt)

1. 部署经过 Phase 0 验证的稳定 HTTPS `/mcp`；确认 OAuth metadata、工具、Events 都可用。MCP Inspector 可做工具测试，但其成功不代替当前宿主 Events 实测。
2. 打开 [ChatGPT Plugins](https://chatgpt.com/plugins)，选择 `+` → `Add custom MCP server`。
3. 名称填写 `RingCentral Dot Bridge`，URL 填完整 `https://<你的域名>/mcp`。开发可用官方 Secure MCP Tunnel；生产采用稳定 HTTPS 服务。
4. 配置 OAuth，按该连接管理页实际显示的 redirect URI 设置 AS allowlist。Bridge OAuth client 与 RC Bot Client ID 是两组不同凭据。
5. 阅读权限和风险提示，选择 `I understand and want to continue` → `Create as a plugin`。
6. 在 Personal 中打开新插件，用 `+` 安装并完成账号连接，核对发现的工具和事件；原 RingCentral Phone/Chat 插件保持不变。
7. 在**当前十三**的会话启用新插件并发送下面的订阅指令。不要只在另一个测试聊天里订阅后，就假设现有十三也已经订阅。
8. Bridge 记录宿主新订阅并通过 challenge 后，发送唯一 nonce 做真实双向验收。确认旧测试 callback 已取消，只有目标 dot 的一个活动订阅。
9. 后续改动工具、事件或鉴权：先部署 → 插件连接页 `Refresh`/重新扫描 → 检查 metadata → 重新验收。新增写权限需重新确认，不默默扩权。

UI 名称随产品更新可能变化；若入口变动，以官方页面和当前界面为准，不猜测不可见选项。[Quickstart](https://developers.openai.com/plugins/quickstart)

### 18.2 给十三的首次启用指令

```text
请使用新安装的 RingCentral Dot Bridge，订阅 ringcentral.owner_dm.message。
只接受 Bridge 已核实为我本人、且来自我与 Bot 的固定双人私聊的消息。
收到消息后，在现有权限范围内处理，并用 reply_to_owner_message 回复同一条消息的原私聊。
我授权这类针对我私聊请求的回复；不授权群聊、其他收件人、任意主动转发或超出当前权限的外部操作。
如某动作需要额外批准，请说明并等我确认，不绕过 ChatGPT 的批准机制。
请先告诉我订阅是否成功、绑定是否正常，再等我从 RingCentral 发测试 nonce。
```

这是一条可复制的用户启用指令，不是服务端安全控制的替代品。插件 skill 应提供相同的窄范围指导。普通 dot 回答不会自动镜像；只有工具返回 sent 或后续 delivery status 确认，才算 RC 已发送。

### 18.3 可选仓库插件包

先通过直接添加 MCP 跑通，再整理可复用技能包。推荐 portable 根目录 `plugin.json`、`mcp.json`、`skills/`，不要与旧 `.codex-plugin/plugin.json`/`.mcp.json` 格式混写。包中不含任何真实 secret。[Package your plugin](https://developers.openai.com/plugins/build/plugins)

`plugin/plugin.json`：

```json
{
  "$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name":"ringcentral-dot-bridge",
  "version":"0.1.0",
  "description":"Owner-only RingCentral bot direct messages for an existing dot."
}
```

`plugin/mcp.json`：

```json
{
  "$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers":{
    "ringcentral-dot-bridge":{
      "type":"streamable-http",
      "url":"https://bridge.example.com/mcp",
      "extensions":{
        "com.openai":{
          "auth":{
            "type":"oauth",
            "client":{
              "mode":"provided",
              "clientId":"bridge-chatgpt-oauth-client-id",
              "tokenEndpointAuthMethod":"client_secret_basic"
            },
            "baseScopes":["bridge:read","bridge:events","bridge:reply"]
          }
        }
      }
    }
  }
}
```

`clientId` 是 AS 为 ChatGPT 注册的 Bridge OAuth 客户端，不是 RC Bot Client ID；示例选 provided client + client_secret_basic，须确认 AS 实际支持。客户端 secret 通过安全连接设置提供，manifest 没有供此用途的 clientSecret 字段。技能目录中 `SKILL.md` 使用 name/description 的 YAML front matter，正文遵循第 10.3 节。

本地安装完整技能包不等于它已自动出现在云 dot 中。V1 以已注册远程 MCP 为主；若需要团队分发，另按官方 workspace 发布/marketplace 导入流程，由获授权管理员执行。不在本次文档任务里代用户发布、扩大可见范围或安装到组织成员账号。[Plugin management](https://learn.chatgpt.com/docs/enterprise/plugin-management)

### 18.4 日常使用和停止

在 RingCentral 中找到现有 Bot，进入已绑定私聊发送文本。不要把 Bot 新加进群作为同一功能的开关；V1 群入口没有授权，服务器应拒绝。

停止监听时，在当前十三中说「停止 RingCentral Dot Bridge 的私聊事件订阅」，确认 unsubscribe 已执行；必要时在插件页断开连接，并在 Bridge 侧暂停 binding。卸载插件、撤销 OAuth、RC Bot 移除等可能在不同时间生效，运维需确认服务器状态；不可只改提示词就当已停止。重新启用后默认处理新的已授权事件，不自动补发全部历史。


## 19 新会话启动指令

将本文保存到仓库 `docs/development.md`，把下面指令连同本文交给新的编程会话。不要在提示词里粘贴真实密钥。

```text
请依据仓库 docs/development.md 实现 RingCentral Dot Bridge。

我已有 RingCentral Bot、Client ID、Client Secret 和 Access Token，但现有 RingCentral Chat 插件不是我维护的。你的任务是开发一个新的 Bridge 服务和自定义插件，不修改原插件。

核心约束：
1. 必须经官方 MCP Events 连接我现在的 dot「十三」，不能通过 OpenAI API 创建另一个 LLM 机器人来替代。
2. V1 只接受我与 Bot 的一个固定双人 Direct 私聊。服务端必须通过已认证 API 验证真实 owner、Bot、chat、成员和消息作者；不能把 webhook ownerId 当人类 owner，也不能仅信正文或 webhook 自报字段。
3. 我已确认可以安装自定义插件；不能修改现有插件不再是本项目阻塞。先完成 Phase 0，记录实际导入操作，并验证 OAuth 连接、发现 Events、让当前十三订阅、收到事件并调用工具回复到原私聊。任何一环受阻先说明准确原因，不虚报已打通，不绕过权限。
4. MCP2 Events 是演进中的规范。先重读官方文档，核实 server/discover、协议版本、events/list/subscribe/unsubscribe、delivery envelope、签名、过期、重试和认证要求。不要假定传统 initialize 足够，不要猜 callback URL 或 dot ID。
5. 不同凭据严格分离。RC 凭据只放服务端秘密存储；MCP 采用宿主支持的 OAuth 方案。不要要求我把秘密粘贴到聊天，不把秘密写进代码、fixture、日志或提交。
6. 使用本文的数据模型、持久化 outbox、去重、lease、受限回复工具和 delivery_unknown 恢复规则。不宣称 exactly once，不对未知发送盲目重发。
7. 每个回复只能发到服务器绑定的原私聊；模型不得提供任意 chatId。V1 关闭群聊、附件和所有未经单独授权的主动通知。
8. 群聊不是给每个人自动提供一个私人十三；未来若扩展，优先独立群用 agent 和独立凭据/上下文，不能只靠提示词隔离个人隐私。

执行方式：
- 先检查仓库和 AGENTS.md，提出精简实施计划及确实阻塞的配置问题。
- 不先搭建大规模基础设施，先完成最小可验证兼容性闭环。
- 允许先写本地代码、合成测试与文档；真实部署、外发测试、创建订阅等按我在该会话给予的授权执行。
- 建议 Node.js + TypeScript + PostgreSQL，版本以实施时官方支持为准并固定 lockfile。
- 每个里程碑报告真实证据、剩余风险和阻塞；无法验证的项标 NOT_VERIFIED/BLOCKED。
- 最终交付可运行代码、测试、.env.example、部署配置、插件包、导入与绑定步骤、隐私说明、运行手册和端到端验收报告。
- 不要把文档示例或本文的业务字段误写成供应商官方协议；明确分离官方 wire schema 与本项目业务 schema。
```

## 20 开始实现前用户需要补齐的信息

不要在文档中填写真实秘密；只确认以下非敏感配置或告诉开发者秘密注入位置。

- [x] 用户已确认可以安装自定义插件；开发时记录使用当前十三的具体产品面和 workspace。
- [ ] 管理员是否允许该 Bridge 域名、OAuth provider 和 MCP Events。
- [ ] RingCentral 是生产还是测试环境；Bot 是否已安装到正确账号，是否有需要的 Team Messaging 权限。
- [ ] 现有 Access Token 的实际类型、来源、是否可撤销/更新；秘密保存位置。
- [ ] API 核验后的 account ID、Bot person ID、本人 person ID、唯一 Direct chat ID。
- [ ] Bridge 公网域名、部署平台、数据库和 secret store；谁负责运维。
- [ ] Bridge OAuth 使用的成熟 provider、owner 身份 subject 和允许的 resource/audience。
- [ ] 用户同意的消息保留期、日志保留期、备份保留期及组织数据流转要求。
- [ ] 实际端到端测试窗口和允许发送测试消息的唯一私聊。
- [ ] 若宿主每次发送要求批准，用户是否接受；不接受时需先解决权限/产品限制。
- [ ] 是否另行授权特定主动通知；未明确则保持关闭。

## 21 官方资料

资料核对日为 2026 年 10 月 28 日。下列是实现时应再次打开的官方入口，本文各节同时就近标明了事实出处。

- [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events) — dot 事件接入、发现、订阅、签名投递与生命周期。
- [OpenAI MCP server](https://developers.openai.com/plugins/build/mcp-server) — 服务端、工具与 transport。
- [OpenAI Authentication](https://developers.openai.com/plugins/build/auth) — OAuth、metadata、client identification 与 redirect。
- [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) — 底层鉴权规范；按官方当前链接重核版本。
- [OpenAI plugin packaging](https://developers.openai.com/plugins/build/plugins) — portable manifest、MCP 配置与兼容格式。
- [OpenAI connect and test](https://developers.openai.com/plugins/deploy/connect-chatgpt) — Add custom MCP、个人插件与刷新。
- [ChatGPT plugin controls](https://learn.chatgpt.com/docs/enterprise/apps-and-connectors) — workspace 权限控制。
- [RingCentral Bot walkthrough](https://developers.ringcentral.com/guide/team-messaging/bots/walkthrough) — Bot 安装身份、token 与基础权限。
- [RingCentral webhook create](https://developers.ringcentral.com/guide/notifications/webhooks/creating-webhooks) 和 [receive](https://developers.ringcentral.com/guide/notifications/webhooks/receiving) — 握手与验证 token。
- [RingCentral Create Subscription](https://developers.ringcentral.com/api-reference/Subscriptions/createSubscription) 和 [Renew Subscription](https://developers.ringcentral.com/api-reference/Subscriptions/renewSubscription) — 订阅生命周期。
- [RingCentral Get Conversation](https://developers.ringcentral.com/api-reference/Conversations/readGlipConversationNew) 与 [Get Post](https://developers.ringcentral.com/api-reference/Posts/readGlipPostNew) — 成员及真实消息复核。
- [RingCentral Create Post](https://developers.ringcentral.com/api-reference/Posts/createGlipPostNew) 与 [List Posts](https://developers.ringcentral.com/api-reference/Posts/readGlipPostsNew) — 回写和有限对账读取。
- [RingCentral rate limits](https://developers.ringcentral.com/guide/basics/rate-limits) — 运行时限流处理。

尚待实际开发验证的事项包括：用户 token 的真实类型和权限、当前 workspace 的 Events 与写动作权限、所选 SDK 完整 MCP2 兼容性、现有十三的事件运行行为及审批体验、真实服务部署后的 TLS/回调/重试表现。公开文档证明设计路线存在，不替代用户环境中的端到端验收。


所有资料应在实施前再次核对，特别是 MCP2 Events draft、ChatGPT 自定义插件入口、workspace 权限、OAuth 支持方式和 RingCentral Bot 生命周期。本文的业务架构、工具名、数据库表、环境变量和运维策略是项目设计建议，不是供应商保证。
