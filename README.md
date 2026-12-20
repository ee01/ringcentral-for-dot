# RingCentral Dot Bridge · 0.1.0

把一个经过核验的 owner/Bot Direct 私聊经官方 MCP Events 接入**现有 dot「十三」**。回复通过受限工具回到原私聊；不使用独立 LLM，不修改现有 RingCentral 插件。默认暂停，无主动通知或群聊。

**当前交付是可本地测试的服务候选版，真实账号 Phase 0 未通过，未正式启用。** `prototype.html` 保留为独立模拟原型，不连接此后端。宿主 MCP2 transport、OAuth、Events 和写动作审批必须在当前十三实测；工具测试与 host ACK 都不能替代真实回信证据。

## 本地准备

需要 Node.js 24、npm、PostgreSQL 17/18。所有外部依赖固定在 lockfile。测试默认启动隔离的 embedded PostgreSQL（真实进程，结束时关闭）；也可用 `TEST_DATABASE_URL` 指定测试实例，测试只创建随机 schema，并在结束时删除自己的 schema。

```sh
npm ci
npm run check
npm run artifacts
npm audit
```

npm 若提示 install scripts 被阻止，按输出允许 `esbuild` 与当前平台的 `@embedded-postgres/*`；这些用于构建及隔离测试，不需要授权真实消息。CI 使用 Postgres 服务，避免平台二进制差异。

复制 `.env.example` 为 `.env`，只在本机/Secret Store 填值。不要把 RC token、Client Secret、OAuth code、callback secret 或加密密钥贴进聊天或 issue。生成独立的随机 webhook verification token、安装路由和 32-byte base64 数据密钥。IdP 由部署者提供，不在本服务中实现登录。

```sh
npm run bridge -- migrate
npm run bridge -- doctor
npm run build
npm start
```

`doctor` 只检查本地数据库/绑定状态，不创建订阅或发送消息；`verify` 会调用 RC 只读身份和成员接口。所有 CLI mutation 除 migrate 都需要 `--apply`。缺少必要配置时仅列出字段名，不打印值。`.env` 可用 Node 原生 env-file 读取。

## 部署与接入

完整步骤见 [接入与测试](docs/connection-guide.md)、[运维](docs/runbook.md)、[隐私](docs/privacy.md)、[验收](docs/acceptance.md)。原需求在 [development.md](docs/development.md)，实现计划在 [implementation-plan.md](docs/implementation-plan.md)。

Docker（本次环境未运行容器，需部署方验证）：

```sh
# .env 里同时提供 POSTGRES_PASSWORD；容器 DATABASE_URL 的 host 必须为 db
 docker compose up -d db
 docker compose build bridge
 docker compose run --rm bridge node dist/cli.js migrate
 docker compose up -d bridge
```

端口仅绑定 loopback，公网入口由受管 HTTPS 反向代理提供。不要把数据库直接暴露到公网。镜像以 node 非 root 用户运行，不自动跑生产迁移。生产 secret 由部署平台注入，稳定域名和持久数据库由运维负责。

## CLI

```text
npm run bridge -- doctor
npm run bridge -- verify
npm run bridge -- bind --apply
npm run bridge -- rc-subscribe --apply
npm run bridge -- subscriptions
npm run bridge -- test-window 300 --apply
npm run bridge -- pause --apply
npm run bridge -- revoke --apply
npm run bridge -- rc-renew --apply
npm run bridge -- rc-unsubscribe --apply
npm run bridge -- reconcile <reply-job-id> --apply
npm run bridge -- resend-part <reply-job-id> <part-index> --apply --confirm-duplicate-risk
npm run bridge -- cancel-message <messageRef> --apply
npm run bridge -- cleanup --apply
npm run bridge -- rotate-data-key --apply
npm run bridge -- activate --apply --phase0-evidence-confirmed
```

bind 对配置中四个身份做 RC API 核验，保存为 paused 并使旧路由失效。首次绑定须 owner 确认这些 ID。test-window 只开放30–1800秒，nonce必须在窗口开启后新发；先完成宿主订阅，再发 nonce。pause 会取消未发送作业、使旧消息失效并撤销 MCP 路由；恢复时重新订阅并开启新窗口，不自动补历史。revoke 还会禁用 binding，需重新绑定。

`activate` 是运维持有真实 Phase0证据后进行的显式确认，不会自行判断验收通过；本轮没有执行。unknown 的手动重发需先 pause、核对原客户端，在当前十三重新订阅后，再用 resend-part 明确承担重复风险并开测试窗口；只重发指定未确定 part，已发 parts 保留 receipt。

## 状态与限制

- `host_acknowledged`：宿主收到了事件，还不等于十三处理完毕。
- `queued`：回复请求已持久化，还不等于 RC 已收到。
- `sent`：全部 parts 的 RC post IDs 已落库；unknown 绝不自动当未发送重试。
- 一个绑定私聊一个在途逻辑消息。dead-letter、unknown 或长期 awaiting_reply 会阻塞后续，需运维对账/取消；本版没有自动超时改写任务。
- 无历史 replay，cursor:null；停机、暂停或授权空窗可能漏信，不承诺 exactly once。
- OAuth access token 限15分钟，断开宿主连接的即时停投依赖 unsubscribe 或运维 revoke；单纯 IdP 撤销不一定即时通知 Bridge。
- MCP2 目前采用按官方合同实现的隔离 JSON-RPC 适配层（无 SSE，GET 返回405），保留旧 initialize 供工具诊断。宿主协议兼容性仍待真实 Phase0，不因 Inspector 成功而承诺云 dot 可用。
