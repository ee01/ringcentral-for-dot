# 第 3 路镜像发送端（第一期）

第一期只做本地隔离的发送端和持久化防回环。开关默认关闭。测试使用合成事件和 mock 的官方 RingCentral 响应。这里的通过不是端到端验收。

用户发言的标注已改成下面的文案。名字仍从配置读取，不写进代码。2026-12-23 22:26 已部署到 172，并刷新了已打开的 DOTS 页面。人类凭据齐全后，DOTS 用户发言改由本人发出，末行带源事件标记；助手回复不变。

## 结论

第一期由 Service Account 发送。只有用户发言加标注。优先读 `VOICE_OWNER_NAME`，没有时读 `CHAT_MIRROR_SENDER_NAME`。代码里不写死名字。配置名是 Ada 时，正文是：

```text
----
__*Ada:*__

原文
----
```

DOTS 转发先看角色和会话。人类凭据齐全时，用户发言由本人发出，并在末行加上源事件标记。凭据缺失时才套上面的标注，由 Service Account 发出。助手回复保持原文，仍以 Service Account 的助手身份发出。来源不明，或会话不是 `CHAT_DOTS_CONVERSATION`，直接拒绝，不发。手动 `/v1/mirror` 仍受 `CHAT_MIRROR_AS_TARGET` 控制。丢失创建响应后不重发；带标记的迟到回声能补上消息 ID。

官方 [Create Post](https://developers.ringcentral.com/api-reference/Posts/createGlipPostNew) 的请求体只有 `text`、`parentPostId`、`threadId`、`attachments`。成功时 201 正文里的 `id` 能对上后来的轮询或 webhook。响应如果丢失，这个 `id` 也一起丢了。后来的帖子上没有创建请求的追踪头。`creatorId`、正文和 `creationTime` 都不能单独确定就是同一次发送。[CMN-304](https://github.com/ringcentral/ringcentral-api-docs/blob/master/docs/basics/errors.md) 只表示并发中的重复请求被拒绝并要求稍后再试，不返回原来的消息 ID。因此没有稳定的官方回执或幂等标识，能在 `unknown` 之后把迟到回声和另一条相同文字的真实消息分开。

本人身份的回声作者就是 Esone。丢掉这条迟到回声，也会丢掉他随后发出的同文消息。模拟里这两条都会进 DOTS。这不满足「不重复、不回投」，所以本人身份第一期不算通过。

`service_attributed` 用 Service Account 现有身份发送，正文用配置名套上分隔线和 `__*名字:*__`。回声作者是 Service Account，轮询和 webhook 本来就丢弃这个作者，不依赖消息 ID，也不按正文去重。目标用户自己发出的同文消息作者不同，仍然进入 DOTS。

## 行为

`CHAT_MIRROR_AS_TARGET` 不是 `true` 时，手动 `/v1/mirror` 不写台账，也不发送。已经在跑的 DOTS 转发不看这个开关。

`POST /v1/mirror` 只接受本人明确确认的事件：

```json
{"sourceEventId":"evt-1","text":"hello","confirmation":"manual"}
```

`sourceEventId` 只能是 1 到 200 位的字母、数字、`.`、`_`、`:`、`-`、`~`。第 1 路注入 ID 和已经转发过的 ID 会拒绝。群、附件、别的 chat id、未绑定会话都会拒绝。

手动 `/v1/mirror` 和 DOTS 用户发言在发送前调用 `GET /team-messaging/v1/persons/~`。对不上已绑定本人就不发。助手回复不调用它。

台账记在 Chat 状态里，字段是源事件 ID、`mirror_out`、chat id、双方 person id、身份、状态、目的消息 ID、正文指纹。不记正文，不记 token。

| 状态 | 同一条源事件再次提交 | 另一条同文源事件 |
| --- | --- | --- |
| `sending` | 不发 | 可以发 |
| `sent` | 不发，返回原来的消息 ID | 再发一次 |
| `unknown` | 不发 | 可以发 |
| `rejected` | 不发 | 可以发 |

发送请求写盘之后才发。进程在结果写回前退出，重启时 `sending` 改成 `unknown`，不再发。4xx 和本地拒绝记 `rejected`，因为请求没有被接受。超时、5xx、2xx 但没有合法 `id`，记 `unknown`。

飞行中的同文、同一作者、同一 chat 会先隔离。拿到的消息 ID 就是回声，不进 DOTS。同一个窗口里对不上 ID 的帖子会放行，所以撞上的真实新消息不会被正文误杀。`unknown` 只封存这个窗口里已经看到的 ID，不按正文封以后的新 ID。

Service Account 普通发送仍走原来的 `/v1/send`。`send(mirror=True)` 不再使用 `RC_TARGET_JWT`。

## 配置

`CHAT_MIRROR_AS_TARGET` 继续保持 `false`。它只挡住手动 `/v1/mirror`，不挡住已经在跑的 DOTS 转发。

名字写在 172 的 `~/.config/voice-bridge/config`，键名 `VOICE_OWNER_NAME`，和 `VOICE_OWNER_EXTENSION` 放在一起。这是显示名，不是凭据。Chat 配置里的 `CHAT_MIRROR_SENDER_NAME` 只在语音配置没有名字时使用。

人类身份不填写 access_token。在 `~/.config/chat-bridge/credentials` 写这三项，程序用官方 JWT 换票自己取得 access_token：

```text
RC_MIRROR_CLIENT_ID=
RC_MIRROR_CLIENT_SECRET=
RC_MIRROR_JWT=
```

这是该人类用户自己的 JWT，加上允许使用它的 REST 应用 Client ID 和 Secret。电话 Service Account 的 JWT 仍只放在语音凭据的 `RC_VOICE_JWT`。

这三项齐全时，手动 `/v1/mirror` 和 DOTS 里的用户发言都用本人身份。发送时用末行 `E419-MIRROR` 加源事件 ID 对上台账，记下消息 ID 后立刻用官方更新接口去掉这行，会话里不再展示。没有这行、也不是刚从 RingCentral 注入的同文消息，仍会进入 DOTS。从 RingCentral 注入 DOTS 的那条，两分钟内不会再复制回 RingCentral。丢失创建响应后不重发；迟到的带标记回声补上消息 ID，不进收件箱，并同样去掉标记。助手回复不读这三项，仍由 Service Account 发送原文。三项缺失时，用户发言退回带配置名的 Service Account 标注。

某条发送停在 `unknown` 时，程序不再重发。第一期的迟到回声作者是 Service Account，不会进 DOTS。确认生产会话之前不要把 `unknown` 改成已发送。Chat 桥已换上这版。电话扩展没有重载，注册保持 `registered / Ready`。

## 仍缺

- 本人身份没有官方幂等字段。末行 `E419-MIRROR` 加源事件 ID 是用来区分迟到回声和随后同文消息的标记，会显示在会话里。人类凭据只接受 Client ID、Secret 和 JWT。
- `unknown` 不能由程序证明生产 Direct 里是否已经有那一条。这要人眼看指定会话，本阶段不代看。
- `rejected` 的同一条源事件不会自动重试。
- 没有接上 DOTS 页面、扩展或自动采集。合成事件不是生产源。
- Create Post 仍标记为 Beta。
- 2026-12-23 已部署到 172。扩展重载并刷新 DOTS 页面后，电话仍是 `registered / Ready`，通话空闲，`lastError` 为空。
