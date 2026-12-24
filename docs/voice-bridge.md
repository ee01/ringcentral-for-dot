# 语音 Bridge 最终方案稿

版本：0.4 方案稿  
资料来源：issue E-403 线程截至 2026-12-19 的调研与实测。本文不新增外部调查。  
交付性质：可行性核验到此结束，本文待评审。音频通道定为纯扩展。页内注入与取回是部分通过。仓库里还没有语音功能代码，评审通过前不写。

文本私聊桥仍以 [development.md](development.md) 为准。语音桥不替代文本桥，也不把文本 Phase 0 标成已通过。

## 1 已定架构

手机拨 `Delegate` 分机。Chrome 扩展在隐藏的 offscreen document 里用 `ringcentral-web-phone` 注册并接听。同一个 Chrome、默认 profile 里保持一个已登录的 Web Dots 标签页。扩展在该页的主世界里拨打和挂断。服务工作线程只做唤醒、巡检和恢复。

音频走纯扩展：offscreen 与 Dots 页之间用本地 `RTCPeerConnection` 回环，不装虚拟声卡。依据见第 3 节。拨号和挂断在 Shadow DOM 里按 `aria-label` 查找。

```mermaid
flowchart LR
  P[手机] -->|拨 Delegate| RC[RingCentral]
  RC -->|INVITE over WSS| O[offscreen：WebPhone]
  O -->|本地 PeerConnection 信令| S[service worker]
  S -->|只转发信令与控制| M[Dots 页 MAIN 脚本]
  M -->|远端轨或 getUserMedia| D[Web Dots 标签页]
  U[本机 CLI] -->|SSH| H[172 上的 voice 命令]
  H -->|native messaging| S
```

| 层 | 决定 |
| --- | --- |
| 电话入口 | `Delegate`。JWT 换 access token，再 `POST /restapi/v1.0/client-info/sip-provision`，body 为 `{"sipInfo":[{"transport":"WSS"}]}`。SIP 信息只进入 offscreen |
| 运行位置 | 源码在本机仓库。扩展和 CLI 安装在 `esone.qiu@10.32.62.172` 的默认 Chrome profile。这台机器是测试机，不参与日常开会 |
| 音频 | 纯扩展，本地 `RTCPeerConnection` 回环。不安装 BlackHole |
| 界面 | 无自建网页。状态和紧急挂断走 CLI |
| 凭据 | Delegate 凭据留在 172 的 600 权限文件；已加载扩展在启动/重载后经本机 Native Messaging host 自动恢复注册 |

M1 只验证 offscreen 注册和 INVITE 准入；它还没有连接 Dots。测试接听只发送静音占位轨，并静音 WebPhone 的远端播放，既不采集实体麦克风，也不播放到系统扬声器。M4/M5 完成前不把它当作双向语音桥。

`Delegate` 的分机类型是 `User`，`VoipCalling`、`WebPhone`、`SoftPhones` 可用。WSS `sip-provision` 返回 WebPhone 和 1 条 phone line，浏览器里的 `start()` 可以 REGISTER。这些是 2026-12-18 在生产域 `https://platform.ringcentral.com` 上的结果。沙箱没有测过。

门户来电规则保持现状：全天、Desktop 与 Mobile 一起振铃、无人接再进语音信箱。「Add number or coworker」不能把电话送进扩展。`answering-rule` 返回 `CMN-468`，所以上面是门户截图的解读。聊天列表里的灰色图标可以保持灰色：2026-12-19 只读 presence 已是 Available / TakeAllCalls，图标仍是灰的，同时电话能振铃。正常路径不写 presence。

172 只读摸底（2026-12-19，当时未安装、未改配置）：SSH 免密可达；Apple M1 Pro，16 GB；macOS 27.2.1（Build 26B131），arm64；主机名 Esone’s MacBook Pro；接电时 `sleep=0`、`displaysleep=0`；Chrome 159.0.8154.59，只有 Default profile；9222/9229 未监听。没有 Node、Homebrew、BlackHole。随后用户在该默认 profile 用开发者模式加载了 `~/dots-audio-probe`，并确认 Dots 已登录。媒体栈和脚本拨号见第 7.1 节，页内注入见第 7.3 节。BlackHole 仍然不装。

## 2 组件、消息与状态机

### 2.1 职责

| 组件 | 做什么 | 不做什么 |
| --- | --- | --- |
| offscreen document | 加载打包后的 `ringcentral-web-phone`；WSS 注册和约 100 秒续期；读取 INVITE 主叫；按服务工作线程的决定接听或拒绝；持有 RC 侧与本地回环的媒体轨；声明用途 `WEB_RTC`，采集时另加 `USER_MEDIA` | 不把 JWT、client secret、SIP 密码发给 Dots 页；不用单独的 `AUDIO_PLAYBACK` 理由保活（静音约 30 秒会被关掉）；不把注册状态只放在服务工作线程的内存里 |
| service worker | 响应启动、offscreen 消息和周期 `alarms`；用 `runtime.getContexts` 确认只有一个 offscreen；注册快过期或上下文丢失时重建；把拨号/挂断命令发给已绑定的那个 Dots 标签；经 native messaging 回答 `status` / `hangup` / `unlock` | 不在自己的全局变量里保存通话；不靠 offscreen 的 WSS 给自己续命（Chrome 116+ 只有 worker 自己的 WebSocket 收发才重置空闲计时，约 100 秒的续期太慢）；不只开 Port 当保活；闹钟只巡检，不能代替到期前最后 3 秒的续期 |
| Dots 页 MAIN 脚本 | `document_start` 注入已绑定的通话页及其全部 frame；穿透 Shadow DOM，按 `aria-label="Start call"` 拨号、按 `aria-label="Hang up"` 挂断；在页面脚本启动前覆盖 `getUserMedia`；读取远端 `track` 并参与本地回环 | 不读取凭据；不接管默认 profile 里其他 Dots 页；不记录音频、消息正文或 cookie；找不到按钮时不改用别的选择器去点无关控件 |
| 172 上的 `voice` 命令 | 经 native messaging 做状态、紧急挂断、解锁 | 不把凭据打印到 stdout，不监听局域网 |

offscreen 在 Chrome 109+ 可用，只有 `runtime` 扩展 API，普通 DOM 和 WebRTC 可用。`WEB_RTC` / `USER_MEDIA` 在当前 Chromium 生命周期实现里没有固定超时。服务工作线程空闲约 30 秒可以停，这不会自动关掉 offscreen。睡眠、更新或崩溃之后：先挂断残留的 Dots 通话，再重建 offscreen 并重新注册。不自动重拨十三。

`ringcentral-web-phone` 会取流、立刻 stop、再按设备取流，并创建自动播放元素。offscreen 和 Dots 页两边都要适配，不能只改 Dots。浏览器里直接 import 未打包的库会因 `blueimp-md5` 加载失败而根本不注册，扩展里必须使用打包后的单文件。

### 2.2 消息协议

扩展消息只传控制和 SDP/ICE。音频采样不进 `chrome.runtime` 消息。

每通电话在准入通过后由服务工作线程生成 `bridgeSessionId`。Dots 侧消息还必须带上绑定的 `tabId` 和 `documentId`。三者任一不符就丢弃。来自其他标签页的拨号、信令或音轨通知一律忽略。

| 方向 | 消息 | 载荷 |
| --- | --- | --- |
| offscreen → worker | `registered` / `registration-lost` | 注册是否有效、距过期的秒数。不含 SIP 用户名和密码 |
| offscreen → worker | `invite` | `bridge` 尚未建立。只含主叫分机或号码是否匹配配置的结果，以及一个内部 call id |
| worker → offscreen | `answer` / `reject` / `hangup` | call id |
| worker → content | `dial` / `hangup` | `bridgeSessionId`、`tabId`、`documentId` |
| content → worker | `dots-state` | `logged-out` / `idle` / `dialing` / `in-call` / `button-missing` / `autoplay-blocked` |
| content ↔ offscreen | `signal` | 经 worker 转发的 SDP 或 ICE，带 `bridgeSessionId`。worker 不解释媒体 |
| native host → worker | `status` / `hangup` / `unlock` | `unlock` 的凭据只进入 offscreen 内存。不写入 `storage.sync`、`storage.local`，也不发给 content script |

`storage.session` 可以暂存解锁后的会话标记，默认不暴露给内容脚本，但浏览器重启或扩展更新会清空。清空之后回到未解锁，不接听。

### 2.3 一通电话

下面是规格。已有的拨测发生在普通页面里，不是这个扩展，也不能当成扩展时序已经测过。

```mermaid
stateDiagram-v2
  [*] --> Locked
  Locked --> Registering: unlock 成功且音频自检通过
  Registering --> Ready: REGISTERED
  Registering --> Locked: 凭据失效
  Ready --> Screening: INVITE
  Screening --> Ready: 非 owner，不接听
  Screening --> Connecting: owner
  Connecting --> Bridged: WebPhone 已接听且 Dots 进入通话
  Connecting --> Ready: 拨号失败或超时，两侧清理
  Bridged --> Draining: 任一侧挂断、标签关闭、页面崩溃或 WSS 断开
  Draining --> Ready: 全部 PeerConnection 已关闭且无存活音轨
  Draining --> Registering: offscreen 或注册丢失
  Ready --> Locked: 浏览器重启清空会话
```

1. **Locked。** 没有解锁前不注册。避免分机振铃却接不起来（2026-12-19 08:55 曾因没有 live 音轨收到 INVITE 但接听失败，用户侧响完进语音信箱）。
2. **Registering。** 自检通过才 `start()`。不写 presence。
3. **Screening。** 主叫分机或号码与配置不符：不接听，不向 Dots 发 `dial`。来电继续按门户规则走。
4. **Connecting。** 是 owner：向已绑定标签发 `dial`，随即让 offscreen 接听，以便赶在无人接听转入语音信箱之前。09:22 在没有 Dots 时，INVITE 到接听约 1.49 秒，这个数字不能外推到含按钮点击的路径。`dial` 在全部 frame 里穿透 Shadow DOM，只点击 `aria-label="Start call"` 的按钮。2026-12-19 的两次成功点击都发生在主 frame（`chatgpt.com/dots/...`）。按钮找不到或页面未登录：不接听；若已经接听则进入 Draining。2026-12-19 扩展 0.0.3 已点到 `aria-label="Hang up"`，点击成功不等于连接已经关闭。
5. **Bridged。** 本地回环已接通。先放稳定的静音占位轨，避免双方都等对端出声。未就绪时不改用实体麦克风。页内替换麦克风和取回远端能量已部分通过，见第 7.3 节。远端有能量还不能写成十三听懂了提示。
6. **超时。** Dots 在配置的 `VOICE_DOTS_CONNECT_TIMEOUT_MS` 内没有进入通话：进入 Draining。这个毫秒数是配置，不是已测时限。
7. **Draining。** WebPhone 挂断、Dots 挂断、标签关闭、MAIN 脚本所在文档被卸载、WSS 断开，任一发生都先让另一侧挂断。然后主动关闭这一通里的全部 `RTCPeerConnection`，包括 Dots 页面上按钮没有关掉的连接，以及 offscreen 上的回环连接。关闭后再复核：没有未进入 `closed` 的连接，也没有 `readyState` 仍为 `live` 的音轨。复核通过才回 Ready。0.0.3 在点击挂断后立刻采样，`receiversLiveAfterHangup` 为 0，但 `pcsNotClosed` 为 1。不能把那一次点击当成清理完成，也不能只靠多等一会儿碰运气。offscreen 丢失时同样先做这套关闭和复核，再单实例重建并重新注册，期间不接听，也不自动重拨。
8. **紧急挂断。** `voice hangup` 走 native messaging，两侧都进入第 7 步的 Draining：点击挂断，再主动关闭全部 `RTCPeerConnection` 并复核无存活音轨。默认不退出 Chrome、不注销，以便下一通还能进。操作者明确要求停止时才 dispose。

2026-12-19 两次脚本拨号都进入了通话，音频栈和手动拨打相同。若以后某次被自动播放策略拦截，状态记为 `autoplay-blocked` 并停止这一通。不用虚拟声卡去绕过这个限制。

## 3 音频通道

定为纯扩展。不安装虚拟声卡。

### 3.1 已看到的 Dots 媒体栈

两次探测都只记录元数据，不录音、不读对话。手动通话报告是 `dots-audio-probe-2026-12-19T02-07-11-157Z.json`。脚本拨号复测是 `dots-audio-probe-2026-12-19T02-14-18-189Z.json`。第一次脚本点击失败（`no_button_found`）不影响手动通话那段的有效性。

| 观察 | 手动通话 | 脚本拨号复测 |
| --- | --- | --- |
| 传输 | `RTCPeerConnection`，音频 transceiver `sendrecv` | 新建 5 次，音频 transceiver 仍是 `sendrecv` |
| 采集 | `getUserMedia({ audio })`，轨道标签为内置麦克风 | `getUserMedia(audio)` 2 次，仍是内置麦 |
| 出声 | `AudioContext` + `createMediaStreamDestination`。没有带 `srcObject` 的 `<audio>` / `<video>` | 相同，仍然没有 `<audio>` / `<video>` |
| 编解码 | 连通时 `audio/opus` 48 kHz | 相同 |
| 信令 | 通话期有 `ws.chatgpt.com` | 相同 |
| 远端轨 | `PC_ONTRACK` audio，初态常见 `muted: true` | 两轮都有 `PC_ONTRACK` audio。`PC_STATS` 里 `inboundRtp` 为空，更像连通瞬间采样偏早，不能据此写成没有下行包 |

拨号定位：按钮在 Shadow DOM 内。只查 light DOM 时结果是 `clicked: false`、`selector: null`、`no_button_found`。探测扩展 0.0.2 改为穿透 Shadow DOM，并对所有 frame 查找之后，两次 `SCRIPT_DIAL_CLICK` 都在主 frame 命中 `aria-label="Start call"`，通话音频栈与手动拨打相同。子 frame 只有尝试标记，没有误点。

挂断定位用 `aria-label="Hang up"`，同样在 Shadow DOM 内，查找方式和 `Start call` 相同。0.0.3 的页内桥接自测已经点到这个按钮。点击成功之后仍有 1 个连接没关闭，所以产品实现不能停在点击，还要按第 2.3 节主动关闭并复核。

172 的默认 profile 可以在开发者模式下加载这个未上架扩展。这是一次实际加载，不是推断。

### 3.2 纯扩展怎么接音频

产品实现按下面接。替换麦克风和取回远端能量已在第 7.3 节部分通过；语义是否听懂、挂断后是否每个连接都关闭，还没有证明：

- offscreen 与 Dots 页各建一个本地 `RTCPeerConnection`。协商走第 2.2 节的 `signal`。
- 手机 → Dots：RC 远端轨送进本地连接，Dots 页的 `getUserMedia` 返回这条轨的独立克隆。未播放时用静音占位轨。探测时页面拿到的是内置麦克风；产品路径不得回落到那条真实麦克风。
- Dots → 手机：页面主世界在 `PC_ONTRACK` 上拿到的远端 audio 轨送回 RC 的 sender。出声走 Web Audio 的 `createMediaStreamDestination`，不依赖 `<audio>`。
- 钩子排除桥自己的那条连接，避免自回声。阻止把桥的声音播到实体扬声器，也禁止重复注入。
- `tabCapture` 不作为无人值守的主路径。普通安装下它要用户对目标标签授权，采集后本地默认不再播放，而且会带上整个标签的声音。

0.3.3 原先在触发 `Start call` 前等待桥连接和 live inbound audio track。实测 `dots_audio_bridge_track_timeout` 后发现：offscreen 只有在 `Start call` 已触发并且 WebPhone 接听后，才能取得来电远端音轨；但旧流程等待该音轨才触发按钮，形成启动顺序死锁，来电因此在 `session.answer()` 前被拒绝/错过。0.3.6 改为只等待本地桥连接，然后按原样点击 `Start call`；成功返回后立即接听来电，Dots 的 `getUserMedia` 钩子继续有限等待桥接音轨，音轨在接听后到达即可继续，不会因轨道尚未来而在接听前拒绝来电。15 秒等待仍 fail-closed，不回落到实体麦克风；按钮定位/点击逻辑未改。加入回归测试确保无 inbound track 时连接就绪仍会触发原按钮流程。真实音频到达与双向听感仍需现场验证，M5 未通过。

0.3.8 修正两处让 0.3.7 在桥已经 `connected` 时仍然无声并自动挂断的问题。应答端如果在 `setRemoteDescription(offer)` 之前自己 `addTransceiver`，Chrome 会多出一条 m-line，answer 变成 `recvonly`，页面 `connectionState` 仍能到 `connected`，但 `ontrack` 不触发；`getUserMedia` 因此空等 15 秒并让扩展挂断。0.3.8 先应用 offer，再把静音占位轨挂到对上的 transceiver，并且页面在 `createOffer` 前也挂上本地静音轨。另一处：远端轨直接 `clone()` 再送进下一路 `RTCPeerConnection` 时 `bytesSent` 仍是 0；同一条远端轨经过 `AudioContext` 的 `createMediaStreamDestination` 后才会出包。送给 Dots 麦克风和送回 RingCentral 的都改成这种本地轨。本机 Chrome 复现了这两点。M5 人耳验收仍未通过。

0.3.9 处理「能听见 Dots，但开口之后 Dots 不再回复、电话也不挂」的现场现象。本地轨改成单声道，避免立体声目的地里空着的另一声道变成持续杂音。送给 Dots 的上行再经过噪声门：电平平稳的杂音保持数字静音，有起伏的人声才打开，句间停顿保留约 600 ms。Dots 正在出声时，以及出声结束后约 600 ms，上行强制关闭，避免手机回声把 Dots 自己的声音送回它的麦克风、让回合检测一直停在「用户还在说」。这条路径在 Dots 出声期间不接收插话。桥本身仍然认为通话健康，所以不会因为 Dots 暂时不说话而自动挂断。M5 人耳验收仍未通过。

0.3.10 处理「Dots 先答一句，安静一会儿之后再也不出声」。远端轨在静音时会变成 `muted`，Chrome 里已经接上的 `MediaStreamAudioSourceNode` 可能在 `unmute` 之后仍然不再出包。0.3.10 在 `unmute` 时重建这个源，并用一个静音的 `<audio>` 元素持续消费原轨，让解码器在停顿之后还能恢复。电话仍然不因 Dots 思考而自动挂断。M5 人耳验收仍未通过。

0.3.11 给已接通的通话周期发送不带 SDP 的 SIP `UPDATE`，带上 `Session-Expires`，在会话计时器到期前刷新。`ringcentral-web-phone` 2.6.0 自己不刷新会话，服务器若把间隔定在大约 5 分钟，就会主动拆线。刷新得到 `481` 或 `408`，或 RingCentral 的 PeerConnection 失败、断开超过 15 秒，才结束这一通。正常的对端挂断记在 `lastCallEnd=remote_bye`，不写成 `lastError`。M5 人耳验收仍未通过。

0.3.13 取消「Dots 出声期间关闭麦克风」。0.3.9 在下行电平达到 0.02 以及其后约 0.6 秒内把上行增益打到 0，人声在这段时间进不了 Dots。平稳噪声门保留。会话刷新改为与库内 BYE 相同的 Request-URI，并声明 `refresher=uac`；一次刷新在途时不叠下一次，8 秒没有响应就记下 `lastRefreshCode=0` 并留到下一轮。`422` 时改用响应里的 `Min-SE` 重排间隔。通话记录由 service worker 写入 `storage.local`（offscreen 文档不能用 `chrome.storage`）。若通话还在记录里、offscreen 却已经换过，下次启动把 `lastCallEnd` 记为 `offscreen_restarted`。M5 人耳验收仍未通过。

0.4.0 版本号对应本次用户现场反馈：约 15 分钟通话没有自动挂断，且多次打断恢复可用。该反馈是实际使用体验记录，不替代 M1–M6 的实验室验收；其余表格中的关卡状态保持原样。

### 3.3 已排除或备选

| 路线 | 处置 |
| --- | --- |
| 分支 B：扩展加两条虚拟声卡（BlackHole 2ch 与 16ch） | 备选，不安装。0.0.3 没有拒绝替换轨，也拿到了远端能量。只有以后的产品实现里替换轨被拒绝，或远端轨始终无声，才重新评估 |
| 可见 WebPhone 页 + 另一个 profile + Playwright | 已排除。Chrome 136 起，正式版对默认用户数据目录忽略 `--remote-debugging-port` 和 `--remote-debugging-pipe`；同一目录里换 profile 仍然无效。172 是 Chrome 159，使用默认 profile。摸底时 9222 未开。扩展注入不依赖这两个开关。未上架扩展不能靠命令行加载，开发者模式加载和重启后解锁仍要人在 172 上做 |
| Team Messaging Bot | 已排除。安装 token 读分机 200，`type: Bot`。设备列表 403 `CMN-408`。WSS `sip-provision` 403 `SPR-112`。`CMN-401`、`SPR-132`、`SPR-131` 没出现，因为请求死在 `SPR-112`。`EsoneAI` JWT 换 token 400 `OAU-251`。用户确认 Bot 应用不能改成 JWT auth flow |
| 纯 Node SIP | 已排除。同一 `Delegate` 应用上 WSS `sip-provision` 200，TLS 与 UDP 都是 403 `SPR-112`。门户手动 SIP 五元组没有取过，不作为实现 |

## 4 部署

源码留在本机仓库，不把 172 当成开发机。172 当前没有 Node，部署物自带可执行文件，不要求先装 Homebrew。

### 4.1 仓库目录

语音代码与文本桥的 `src/` 分开，避免打进现有 Fastify 服务：

```text
voice/extension/          MV3 源码：manifest、service worker、offscreen、dots MAIN 脚本、消息类型
voice/cli/                本机构建，并生成放到 172 上运行的 voice 命令
voice/native-host/        172 上的 native messaging 宿主清单与入口
```

文本桥的根目录 `package.json` 继续只服务私聊桥。语音的依赖锁在 `voice/` 下面。

### 4.2 172 上的安装布局

```text
~/voice-bridge/extension/     解压后的扩展目录，供开发者模式加载
~/voice-bridge/bin/voice      状态、挂断、解锁
~/voice-bridge/native-host/   只接受本机用户的 native messaging
~/.config/voice-bridge/credentials   模式 600，不在扩展目录里
```

`~/dots-audio-probe` 是一次性探测扩展，不是产品目录，部署时不要覆盖或删掉它。

### 4.3 从本机到 172

1. 在本机仓库执行 `npm --prefix voice run build`，得到 `voice/dist/extension` 和 172 能直接运行的 `voice` 可执行文件。构建产物里的 manifest 带公钥，扩展 ID 使用本机忽略目录中的身份文件保持稳定。电话和 Chat 只有这一份扩展源码：`voice/extension`。Dot 回传到 Service Account 用扩展本地队列 `chatDotsState`。只转发上海时区当天、且带发送时间的 Dot 消息；当天没有就不转发。更早的、没有时间的、用户自己发的，以及从 Service Account 写进页面的，都不回传。桥确认发出后标成「已同步」并丢掉正文。Service Account 发往 DOTS 的监听起点 `sa_listen_from` 只在第一次运行时写下，重启或中断不会把它往后推，因此中断期间的新消息仍会补发，起点之前的收件箱不会补发。发现新消息仍要读页面，发送只走队列里仍待回传的项。读到的正文按 RingCentral 聊天源码保留加粗、下划线、列表、分割线、反引号、引用和链接，不再压成纯文本。
2. 执行 `./voice/dist/voice deploy`，通过已摸底成功的 `ssh esone.qiu@10.32.62.172`（BatchMode 免密）创建安装目录并同步扩展、CLI、Native Messaging manifest 和 macOS LaunchAgent watchdog。只在配置文件不存在时写入默认非机密配置（分机 `121`、号码 `+8613489991340`）；不同步凭据，不改 Chrome 偏好，不使用调试端口，也不碰 `~/dots-audio-probe`。若 172 上已经加载的 manifest 没有公钥，部署会去掉产物里的公钥再同步，避免换掉当前正在用的扩展身份；Native Messaging 的 `allowed_origins` 只追加、不缩成单个来源。首次安装 LaunchAgent 后若 Chrome 未运行，watchdog 会启动默认 Chrome。
3. 确认 172 的 `~/.config/voice-bridge/credentials` 已由用户安全配置且权限为 600；部署不会复制或覆盖它。凭据缺失或权限不正确时，自动解锁失败且分机保持 Locked。
4. 用户在 172 的 `chrome://extensions` 打开开发者模式，加载 `~/voice-bridge/extension`。命令行做不到这一步。扩展启动时会经 Native Messaging host 按需读取凭据并在 offscreen 自动注册。
5. 扩展负责确保 offscreen 存在，并在缺少 Dots 标签时于默认 profile 创建一个 `https://chatgpt.com/dots/` 后台标签。它不会自动登录、点击 UI 授权或处理多个已有 Dots 标签；用户仍需预先登录并完成必要授权。
6. 部署脚本安装并启动 macOS LaunchAgent watchdog，只在 Chrome 未运行时启动默认 `Google Chrome`。登录后若 Chrome 已退出，watchdog 会在下一轮检查时重启它；扩展随后负责 offscreen、Dots 标签和凭据文件注册恢复。
7. 本机执行 `./voice/dist/voice status`。它 SSH 到 172 调用本机 IPC，再由扩展直接转发到 offscreen。输出只有：是否解锁、offscreen 是否在、注册是否有效、状态机节点、Dots 状态、最后一次错误类别。
8. 更新后可执行 `./voice/dist/voice reload` 请求扩展重载。扩展先检查 offscreen 的 `callState` 必须为 `idle`；通话中或状态不可确认时拒绝重载。扩展重启后按持久的非敏感标记刷新已有 Dots 标签，并从凭据文件自动恢复注册。
9. `./voice/dist/voice hangup` 同样经 SSH 调 172 上的命令，结束当前 WebPhone 通话。

升级时先执行 `voice deploy` 同步扩展、CLI 和 Native Messaging host，再执行 `voice reload` 让当前扩展加载更新后的文件。仅在空闲时重载。重载会清空 `storage.session`，随后自动恢复注册。

**部署／重载验收（电话注册是硬门槛）**

- 172 上只要重新部署或重载共用扩展，即使只改 Chat，也必须保证电话在操作结束后恢复并保持注册。操作前先用 `voice status` 确认电话已注册且通话空闲；通话中或无法确认状态时，不重载。
- 操作后复查 `voice status`（在 172 本机可用 `~/voice-bridge/bin/voice host status`），确认 `registration=registered`、`state=Ready`、`lastError=null`，并在稳定后再查一次。只有注册保持正常，才算部署／重载通过。命令返回成功或 Chat 显示 Ready 都不能替代这项检查。
- 如果电话未恢复或反复掉注册，视为验收失败。停止后续 Chat 部署或重载，优先恢复上一个已验证的电话配置并复查注册。注册正常与实际通话、音频验收分别记录。


0.3.7 加入 `voice reload`。2026-12-20 在 172 上完成第一次换入：当时 Chrome 仍执行缓存的 0.3.3 service worker，`voice reload` 返回 `unsupported_command`；只重启 Chrome 也不会改读磁盘上的新脚本。清掉该 service worker 缓存并重新打开 Chrome 后，脚本缓存出现 0.3.7 的 reload 处理，Secure Preferences 中的 service worker 版本为 0.3.7。随后 `voice reload` 返回 `reloadScheduled`，重载后自动恢复为 `registered / Ready`、`callState=idle`、`lastError=null`。此后升级用 `voice deploy` + `voice reload`。reload 检查 offscreen `callState` 必须为 `idle`，否则拒绝且不重载；重载后用非敏感的一次性标记刷新所有已有 Dots 标签，然后由启动恢复路径自动注册。

2026-12-20 用同一条路径把 0.3.8 换入 172。`voice reload` 返回 `reloadScheduled`。重载后状态为 `registered / Ready`、`callState=idle`、`dots=unknown`、`lastError=null`。Secure Preferences 里的 service worker 版本是 0.3.8。

2026-12-20 把 0.3.9 换入 172。当时有一通已接通、`lastError=null` 的通话，`voice reload` 返回 `call_not_idle` 并拒绝重载。挂断后清理为两侧连接均关闭、无 live 音轨。随后 `voice reload` 返回 `reloadScheduled`。重载后状态为 `registered / Ready`、`callState=idle`、`dots=unknown`、`lastError=null`。Secure Preferences 里的 service worker 版本是 0.3.9。

2026-12-20 在线路空闲时把 0.3.10 换入 172。`voice reload` 返回 `reloadScheduled`。重载后状态为 `registered / Ready`、`callState=idle`、`dots=unknown`、`lastError=null`。Secure Preferences 里的 service worker 版本是 0.3.10。

2026-12-20 把 0.3.11 换入 172。换入前一通用户侧已经结束的通话在扩展里仍是 `in_call`、`lastError=null`，本地音频桥仍是 `connected`。挂断后两侧连接均关闭、无 live 音轨。随后 `voice reload` 返回 `reloadScheduled`。重载后状态为 `registered / Ready`、`callState=idle`、`dots=unknown`、`lastError=null`、`lastCallEnd=null`。Secure Preferences 里的 service worker 版本是 0.3.11。

2026-12-20 把 0.3.13 换入 172。中间构建在 offscreen 里调用了 `chrome.storage`，该文档不能用这个 API，页面脚本没有起来，`voice reload` 返回 `reload_request_failed`。退出并重新打开 Chrome 后，service worker 版本是 0.3.13。状态为 `registered / Ready`、`callState=idle`、`dots=unknown`、`lastError=null`、`lastCallEnd=null`。

watchdog 以当前 macOS 用户的 LaunchAgent `com.ringcentral.voice-bridge.watchdog` 运行，只在该用户登录的 GUI session 中有效。它只在没有 `Google Chrome` 进程时打开 Chrome，不重启已经在跑的 Chrome，也不管理 Chat。Chat 桥是另一个 LaunchAgent `com.ringcentral.chat-bridge`，只监听本机 `127.0.0.1`，不并进这个 watchdog，扩展重载也不会重启它。关机、用户未登录、Chrome 无法启动、网络/凭据失效、系统休眠或 RingCentral 服务异常时，不能保证来电不进语音信箱。watchdog 不监控电话、不自动拨号，也不绕过扩展的 owner ACL。

### 4.4 必须用户在 172 上手动做的事

- 开发者模式首次加载未上架扩展。172 的默认 profile 已经加载，当前运行的是 0.3.13。之后的扩展更新由 `voice reload` 完成。
- 首次安装前安全地放置 Delegate 凭据文件，`~/.config/voice-bridge/credentials` 权限为 600；watchdog 和扩展不会生成或拷贝凭据。
- 确认 Dots 已登录并完成浏览器要求的授权；会话掉了要自己登回去。扩展只保持标签打开，不模拟登录或点击授权。
- 授权窗口内用自己的分机拨入，做第 7 节里标明「需用户到场」的关卡。人耳确认十三是否听懂，需要人在 172 旁边。不需要安装虚拟声卡。

## 5 凭据

长期 JWT 和 client secret 不打进扩展包，不进 Dots 页，不进日志，不进 `storage.sync` 或 `storage.local`。

| 步骤 | 做法 |
| --- | --- |
| 存放 | 用户在 172 上把 `RC_VOICE_CLIENT_ID`、`RC_VOICE_CLIENT_SECRET`、`RC_VOICE_JWT` 写入 `~/.config/voice-bridge/credentials`，文件模式 600。不从本机仓库拷贝，不贴进 issue |
| 解锁 | Extension service worker 在 offscreen 未注册时，经 Native Messaging host 请求读取该文件，将内容转发到 offscreen 内存并自动注册；`storage.session` 只留「已解锁」标记 |
| 使用 | offscreen 用 JWT 换 token，再做 WSS `sip-provision`。SIP 字段留在 offscreen |
| 失效 | 浏览器重启、扩展更新或 offscreen 丢失后，会话标记消失；service worker 自动向 Native Messaging host 重新请求凭据并恢复注册。凭据缺失/失效或 Dots 无法登录时，状态保持 Locked/未接通并记录非敏感错误类别 |
| 轮换 | issue 里已经出现过的 Bot token 和两份 JSON 附件视为暴露。实现开始前在开发者控制台作废。语音桥使用轮换后的 `Delegate` 凭据，不使用 Bot token |

`credentials` 使用 `KEY=value` 行格式，文件权限必须为 `600`；缺失、权限过宽或字段不完整时，自动注册明确失败。凭据只在 Native Messaging 的启动恢复请求中从本机 host 短暂传给 service worker 并转发到 offscreen；不写扩展目录、`storage`、日志或 stdout，也不经 SSH 参数返回本机。`voice unlock` 命令仍可供手动恢复使用。

电话侧的系统级进程仍是 voice-bridge watchdog：负责在用户登录期间发现 Chrome 退出后重新打开 Chrome。扩展内的 service worker/offscreen 负责凭据恢复、WebPhone 注册与重试、Dots 标签保持。Chat 桥进程单独存在，不由这个 watchdog 拉起。watchdog 是尽力恢复机制而非可用性保证；关机、用户注销、权限提示、页面登出、凭据撤销、网络故障或服务商转语音信箱规则仍可能使来电无法接听。

配置里还有这些非机密项，放在 172 的配置文件中，不进扩展包：

| 变量 | 用途 |
| --- | --- |
| `RC_VOICE_SERVER_URL` | 只允许 `https://platform.ringcentral.com` |
| `VOICE_OWNER_EXTENSION` | 默认 `121`；允许桥接的主叫分机 |
| `VOICE_OWNER_NUMBER` | 默认 `+8613489991340`；允许桥接的主叫号码 |
| `VOICE_DOTS_URL` | 默认 profile 里要绑定的那一个 Dots 标签 |
| `VOICE_DOTS_CONNECT_TIMEOUT_MS` | 拨号后未进入通话则清理。不是已测 SLA |

## 6 准入、风险与安全

只桥接 owner 的来电。准入同时配置并接受主叫分机 `121` 或主叫号码 `+8613489991340`；来电满足其中一种即可。比较发生在 offscreen / service worker，不发生在页面主世界。对不上：不接听，不发 `dial`，不建立回环。

已有拨测没有做这道判断，来电就被接听了。那几次通过不能当作准入已经实现。非 owner 测试若使用真人，必须事先得到该主叫授权；否则用合成 INVITE 做本地拒绝，并写明不是真实来电。

沿用文本桥已评审的失败关闭习惯：单 owner，身份不符就停（`src/types/domain.ts:48`、`src/workers/worker.ts:35`）。语音桥不增加第二个 owner，也不把电话入口开放给群成员。

风险：

- **未上架扩展。** 172 这台测试机用开发者模式手动加载。开发者模式可以被企业策略关掉。macOS 上正式的自托管分发要走企业策略；商店外强制安装还要求 MDM、受管域或 Chrome Enterprise Core。策略核准前不能承诺一键安装，也不把强制安装写进首版。
- **服务工作线程会休眠。** 空闲约 30 秒可停。offscreen 的 WSS 不给它续命。巡检靠启动、offscreen 消息和 `alarms`。闹钟兜不住续期前的最后 3 秒，续期定时器必须留在 offscreen 里。实现时要测 worker 睡过之后至少连续 10 次续注册。
- **页面主世界不可信。** MAIN 世界和 chatgpt.com 共享环境。内容脚本只处理已绑定 tab、document 和 `bridgeSessionId` 的媒体信令。凭据、主叫准入和 SIP 信息不进入这个世界。默认 profile 里其他 Dots 页不得被接管。
- **Dots 前端会改。** 拨号和挂断没有稳定的公开合约。实现只穿透 Shadow DOM，查找 `aria-label="Start call"` 和 `aria-label="Hang up"`，并搜索已绑定标签的全部 frame。2026-12-19 只查 light DOM 时找不到按钮。找不到就不要接听，也不要点别的控件。不要为了点到按钮放宽准入。
- **脚本拨号和挂断点击已经发生过。** 两次点击 `Start call` 后的音频栈与手动拨打相同。0.0.3 也点到了 `Hang up`。这不保证以后每次都不会被自动播放策略拦住。被拦截时停止这一通。虚拟声卡不是这个失败的绕过手段。点击挂断之后仍可能留下未关闭的 `RTCPeerConnection`，清理以第 2.3 节的复核为准。
- **条款。** 用扩展点击 Web Dots 的电话按钮是用户已接受的非官方做法。本文不把它写成 OpenAI 的公开接口，也不写成法律意见。未公开的会话注入仍然不用。扩展不读取十三的记忆，不把普通聊天文字发到 RingCentral。
- **不落盘录音，不留 SIP 明文日志。** 没有「调试时先存 WAV」的开关。Phase 0 电平只在内存里算。日志去掉 Authorization、JWT、client secret、SIP 用户名和密码。
- **音频失败就停。** 自检没有 live 轨，或本地回环建不起来：挂断或不注册。禁止改用内置麦克风或系统默认扬声器。探测里看到的内置麦是未替换时的页面行为，不是产品路径。
- **常驻。** 进程或浏览器退出后，注册大约在 103 秒内过期，来电进语音信箱。presence 写接口不能代替注册。

文本桥继续禁止用浏览器代发私聊。语音扩展的按钮操作不能借来收发 Team Messaging。文本桥的 Bot Bearer、webhook 和 MCP 文本事件也不用于这路电话（`src/ringcentral/client.ts:29`、`src/ringcentral/client.ts:145`、`src/mcp/schemas.ts:3`）。

## 7 Phase 0

### 7.1 已实测

这些测量发生在跑 agent 的那台 Mac 上的普通 WebPhone 页面，不是 172，也不是扩展。它们证明 `Delegate` 的 WSS 注册和双向媒体，不证明 offscreen、Dots 或本地回环。

| 项 | 结果 | 状态 |
| --- | --- | --- |
| 不改 presence，只靠注册收到 INVITE | 2026-12-19 09:06:34 `REGISTERED`，09:09:46 INVITE。只读 presence 为 Available / TakeAllCalls | 已实测 |
| 程序 → 手机 | 用户听到测试长音；09:10:03 挂断并注销 | 已实测 |
| 注册续期参数 | 200 Contact `expires` 103 秒；库约每 100 秒按 `(serverExpires - 3)` 续一次。客户端请求里的 `expires` 是 60 秒 | 已实测 |
| 手机 → 程序 | 回声测试，见下表 | 已实测通过 |

回声测试（2026-12-19 09:20–09:25，用户 09:22 拨入并确认有说话）：

| 项 | 值 |
| --- | --- |
| REGISTERED | 09:20:41 |
| INVITE | 09:22:16 |
| INVITE → 接听 | 约 1.49 秒 |
| 提示音 | 2 秒，`PROMPT_DONE` |
| 录音 | 7.98 秒；全段 RMS −39.2 dBFS；峰值 −17.8 dBFS |
| 有声帧 RMS | −29.4 dBFS（绝对值不低于 −45 dBFS 的样本约 10.5%） |
| 通过标准 | 有声帧 RMS 高于 −45 dBFS：通过 |
| 回放 | `replaceTrack` 送出 7.98 秒，`playbackMs` 8180，完整 |
| 远端轨 | `muted: false`，`readyState: live` |
| RTP | Opus 48 kHz；`packetsReceived` 479；`packetsLost` 3 |
| 挂断 | `HANGUP` 后 `dispose` 正常 |
| 人耳 | 用户听到一点点，当时以为是 echo。这是补充观察，不推翻上面的通过判定，也不单独构成「清晰可懂」的通过 |

09:09 那条 14.7 秒录音（峰值 −44.9 dBFS，RMS −80.1 dBFS）是没说话，不再作为上行失败。08:55 的 `NotReadableError` 说明没有 live 音轨就不能接听，实现必须先自检。

更早的未注册轮次（未打包的 `blueimp-md5`、在 `about:blank` 上 evaluate）不记入通过。

172 上的 Dots 探测（默认 profile，开发者模式加载 `~/dots-audio-probe`，用户确认已登录）：

| 项 | 结果 | 状态 |
| --- | --- | --- |
| 默认 profile 加载未上架扩展 | 用户完成加载，随后两次导出报告 | 已实测 |
| 手动通话的媒体栈 | `RTCPeerConnection` 双向，`sendrecv`，Opus 48 kHz；采集是 `getUserMedia` 的内置麦；出声是 Web Audio 的 `createMediaStreamDestination`；没有带 `srcObject` 的 `<audio>` / `<video>`；有 `ws.chatgpt.com`；远端 `PC_ONTRACK` audio | 已实测。报告 `dots-audio-probe-2026-12-19T02-07-11-157Z.json` |
| 脚本拨号 | 0.0.2 穿透 Shadow DOM 后，两次点击 `aria-label="Start call"` 都进入通话，音频栈与手动拨打相同。成功点击在主 frame | 已实测。报告 `dots-audio-probe-2026-12-19T02-14-18-189Z.json` |
| 只查 light DOM 的脚本拨号 | `clicked: false`，`no_button_found` | 已实测的失败。说明按钮在 Shadow DOM 内，不能只查 light DOM |
| 挂断按钮 | 0.0.3 点击 `aria-label="Hang up"` 成功。点击后 `receiversLiveAfterHangup` 为 0，但仍有 1 个连接未关闭 | 点击已实测。干净关闭见第 7.3 节，只是部分通过 |

### 7.2 待验证

| 关卡 | 通过标准 | 状态 | 谁在场 |
| --- | --- | --- | --- |
| offscreen 中软电话长期注册 | 隐藏后台页里 `REGISTERED`；worker 睡眠后连续至少 10 次续注册仍有效；授权的 5 分钟窗口内收到 INVITE 并接听；断网或休眠恢复后先按第 2.3 节关闭全部连接再注册，且不自动重拨 Dots。已有的注册证据来自普通页面，不是扩展 | 部分实测：2026-12-20 00:06–00:23，offscreen 状态共 11 次为 `registered` / `Ready`，间隔约 103 秒、无错误；证明状态跨 10 个续期间隔保持，但未直接计数 REGISTER 应答，且未证明 worker 睡眠/唤醒。00:35:50 状态进入 `TestCall / in_call`，00:36:12 回到 `Ready / idle`；registered 持续且无错误。扩展准入代码只会接听配置分机 121 或号码 +8613489991340，但本次状态未记录来电身份。挂断后只确认状态回到 idle，未观测所有 PeerConnection/live 音轨清理；断网/休眠恢复未测，整体仍待验证 | 用户授权来电期间观察状态；未主动拨号。人耳确认与连接清理仍需另行验收 |
| 十三语义回应的人耳确认 | 人在 172 旁边再跑一次页内桥接自测，听清十三是否在数数，或作出可辨认的回应。电平、发包和远端 RMS 不能代替这一条 | 待验证 | 用户在 172 |
| 挂断后无残留音轨 | 每次挂断都主动关闭全部 `RTCPeerConnection`，复核没有未 `closed` 的连接，也没有 `live` 音轨。连续 10 次，下一通听不到上一通。0.0.3 的 `pcsNotClosed: 1` 不算通过 | M4 控制实现已部署。2026-12-20 02:37:53–02:47:54 UTC 的上一轮授权来电清理计数见本行之前记录。04:04:38–04:09:28 UTC 窗口没有采到 `in_call` 或 `dialing`，初始 Dots `peerConnections=3`、RingCentral `peerConnections=2`，各自未关闭连接和 live 音轨均为 0；04:08:05 起 Dots 计数变为 2，无法归因于来电。04:17:47–04:28:02 UTC 另一个约 10 分钟窗口中，04:27:00 采到 `TestCall / in_call`、`dots=dialing`、`audioBridge=connected`；04:27:31 已回 `Ready / idle`。挂断后 Dots `peerConnections=4, peerConnectionsNotClosed=0, liveTracks=0, errors=0`，RingCentral `peerConnections=2, peerConnectionsNotClosed=0, liveTracks=0`。窗口仅验证一通的清理数值，不满足连续 10 次验收。整体仍待验证 | 用户授权来电期间观察；未主动拨号 |
| 页内双向音频桥 | RC 远端音轨进入 Dots `getUserMedia`；Dots 远端音轨进入 RC sender；不采集真实麦克风；有声 RTP、低于 100 ms 桥内单向新增延迟、无自回声；挂断符合 M4 清理标准 | 0.3.3 曾在桥 `connected` 后继续等 inbound track 才点击按钮；04:43–04:53 UTC 观察多数报 `dots_audio_bridge_track_timeout`，且 `callState` 未到 `in_call`。复核时序后判定存在环：旧流程等来电远端音轨才点击 Dots，而 offscreen 仅在接听后获取该来电轨。0.3.6 已将按钮触发提前到桥连接就绪后，offscreen 随后接听；Dots 的 `getUserMedia` 仍在有限等待远端轨，轨道未到不再阻止接听前的拨号/接听。测试覆盖无 inbound track 时依旧触发按钮流程。10 项测试通过并已部署到 172。2026-12-20 Chrome 已载入包含该时序修复的 0.3.7，现场音频仍未验证。过去的状态记录：04:43:48 曾见 `connecting / dots=dialing / audioBridge=connected`，未采到 `in_call`；多数其它采样回 idle 且 `lastError=dots_audio_bridge_track_timeout`。挂断清理曾报告 Dots `1/0/0/0`、RingCentral `1/0/0`，但出现过 `dots_call_binding_missing` 的 cleanup-unverified。M5 未通过 | 用户在 172；授权真实来电 |
| 端到端可懂与延迟 | 手机与十三互相听到约定短句。桥内单向新增延迟 p95 < 100 ms（不含 PSTN 和模型）。记录端到端 p50/p95，10 分钟通话没有越来越慢。1.49 秒是信令接听时间，不是音频延迟 | 待验证。只能在功能代码里把两段接起来之后测 | 用户在场 |
| 非 owner 不接听 | 不匹配的主叫不接听，Dots 页不收到 `dial` | 待验证 | 无第二人授权时用合成 INVITE，不算真实来电 |
| 重启后自动恢复注册 | Chrome/扩展重启后清空 `storage.session`；已加载扩展通过 Native Messaging host 读取既有 600 权限凭据，自动让 offscreen 回到 `registered / Ready`；凭据无效时保持不接听 | 2026-12-20 扩展换入 0.3.7 并执行 `voice reload` 后，未再手动 unlock，状态回到 `registered / Ready`。凭据失效路径仍未现场测 | 用户在 172 |
| 部署命令 | 本机 `voice deploy` 后，172 上的扩展目录和 `voice status` / `voice hangup` 可用，凭据未出现在扩展目录中 | 待验证 | 用户加载扩展并解锁 |

2026-12-20 06:15:52–06:26:25 UTC（14:15:52–14:26:25 +08:00），在 172 以约 10 秒间隔只读轮询 `voice host status`。开始时为 `registered / Ready`、`callState=idle`、`dots=unknown`、`audioBridge=idle`、`lastError=null`。06:23:36 采到 `callState=connecting`、`dots=dialing`、`audioBridge=connected`；06:23:47 为 `state=TestCall`、`callState=in_call`，Dots 仍为 `dialing`，桥为 `connected`，错误为空。06:23:57 已回到 `Ready / idle`，`dots=idle`、`audioBridge=idle`，`lastError=dots_audio_bridge_failed`。挂断后 Dots cleanup 为 `peerConnections=2, peerConnectionsNotClosed=0, liveTracks=0, errors=0`；RingCentral cleanup 为 `peerConnections=2, peerConnectionsNotClosed=0, liveTracks=0`。之后直到观察结束维持 idle，错误仍为 `dots_audio_bridge_failed`。这次采样观察到通话状态和干净清理，但无法从 status 确认电话两端实际听到的声音，也无法确认页面是否显示 “Couldn't connect the call”；M5/M6 与人耳验收仍未通过。

这次 `dots=dialing` 只表示 `Start call` 已经点下去，状态机在挂断前不会改成已接通。清理时 Dots 页面有 2 个 PeerConnection，说明除本地桥之外 Dots 自己也建过连接，但没有证据表明这路 Dots 通话进入了 `connected`。`dots_audio_bridge_failed` 是扩展收到桥失败后自己挂断时写的笼统错误，0.3.7 会把具体原因盖掉。时间落在接通后约 10 到 20 秒，和第 3.2 节里页面收不到 `ontrack`、`getUserMedia` 空等 15 秒的路径一致。0.3.8 会保留具体原因。

2026-12-20 06:46:42–06:57:09 UTC（14:46:42–14:57:09 +08:00），再以约 10 秒间隔只读轮询 172 的 `voice host status`。窗口内 61 次采样均为 `callState=idle`、`dots=unknown`、`audioBridge=idle`、`lastError=null`；`dotsCleanup` 与 `ringcentralCleanup` 全程均为 `null`。没有采到来电、拨号、通话或挂断清理事件。本轮没有用户通话体验可记录，不代表音频路径通过；M5/M6 仍待真实来电和人在 172 旁听确认。

2026-12-20 06:58:49–07:09:24 UTC（14:58:49–15:09:24 +08:00），再以约 10 秒间隔只读轮询 172 的 `voice host status`。61 次采样均为 `callState=idle`、`dots=unknown`、`audioBridge=idle`、`lastError=null`；`dotsCleanup` 与 `ringcentralCleanup` 全程为 `null`。没有采到来电、拨号、通话或清理事件，也未出现 SSH 主机校验错误。本轮没有通话体验可报告，不代表音频路径通过；M5/M6 仍待真实来电和人在 172 旁听确认。

2026-12-20 07:28:49–07:39:18 UTC（15:28:49–15:39:18 +08:00），再以约 10 秒间隔只读轮询 172 的 `voice host status`。开始状态为 `registered / Ready`、`callState=idle`、`dots=unknown`、`audioBridge=idle`、`lastError=null`。其后 60 次采样均保持 `callState=idle`、`dots=unknown`、`audioBridge=idle`、`lastError=null`；`dotsCleanup` 与 `ringcentralCleanup` 全程为 `null`。没有采到来电、拨号、通话或挂断清理事件，也未出现 SSH 主机校验错误。本轮没有通话体验可报告，不代表音频路径通过；M5/M6 仍待真实来电和人在 172 旁听确认。

### 7.3 部分通过：页内音频注入与取回

2026-12-19，172 默认 profile，探测扩展 0.0.3，报告 `dots-audio-probe-2026-12-19T02-25-03-791Z.json`。不涉及 RingCentral，不保存音频。用户当时不在电脑旁。合成语音长 7.35 秒、48 kHz，已 `speech_played_to_mic`。`Start call` 成功，PC#0 进入 `connected`。

| 项 | 结果 | 判定 |
| --- | --- | --- |
| Dots 用了替换音轨，没有用真实麦克风 | `GET_USER_MEDIA_OK` 且 `synthetic: true` | 通过 |
| 替换的声音发了出去 | 发送端 `outbound-rtp`：`packetsSent` 392，`bytesSent` 20786。这次 `getStats` 没有 `audioLevel` 字段 | 通过。能证明有音频包出去，不能单靠电平断言包里是可识别语音 |
| 远端有声音回来 | 合成语音播完约 8.78 秒后出现有声帧。20 秒窗口内有声部分 RMS 约 −24.2 dBFS，高于 −45 dBFS。`remoteTrackMuted: false`，`readyState: live` | 通过。只说明对面有音频能量 |
| 脚本挂断和清理 | `Hang up` 点击成功。`receiversLiveAfterHangup: 0`。`pcsNotClosed: 1`，脚本结果 `ok: false` | 部分通过 |

还不能从这次数据得出的两点：

- **十三是否听懂。** 远端能量不能区分是在数数、提示音、噪声，还是会话里原有的声音。没有人耳佐证。补证方式写在第 7.2 节，需要人在 172 旁边再听一次。
- **挂断是否干净。** 剩下的那一个连接可能是采样太早，也可能确实要主动 `close()`。开发时按第 2.3 节的 Draining 处理，并按第 7.2 节连续复核，不把这一次点击写成已清理完成。

这次没有把方案打回虚拟声卡。可行性核验到此结束。软电话放进 offscreen 并长期注册、以及手机到十三的整段通话，要等功能代码才能测。

## 8 与文本桥的关系

可沿用的只有控制面习惯：

- 单 owner、不符就停（`src/types/domain.ts:48`、`src/workers/worker.ts:35`）。
- 管理走 CLI，不新开公开管理 HTTP（`docs/architecture-decisions.md:11`）。
- 缺配置只报字段名（`src/config.ts:121`）。语音用第 5 节的新变量，不复用文本桥的 Bot 变量。`RC_CLIENT_ID` / `RC_CLIENT_SECRET` 在文本桥里不参与换 token（`src/config.ts:36`）。

不能沿用：

- 静态 Bot Bearer（`src/ringcentral/client.ts:29`）和 team-messaging 订阅过滤器（`src/ringcentral/client.ts:145`）。
- 只收文本、拒绝附件的准入（`src/policy/admission.ts:5`、`src/policy/admission.ts:27`）。
- 文本事件和 `reply_to_owner_message`（`src/mcp/schemas.ts:3`、`src/mcp/schemas.ts:14`、`src/mcp/schemas.ts:36`）。MCP 方法是 `server/discover` 与 `events/list|subscribe|unsubscribe`（`src/bridge.ts:358`、`src/bridge.ts:371`）。
- dot 侧 OAuth 与 `Delegate` JWT 不是同一套（`src/auth/oauth.ts:25`、`src/server.ts:63`）。
- 约 1 秒一轮的文本 worker（`src/main.ts:18`、`src/config.ts:89`、`src/workers/worker.ts:265`）不是音频时钟。
- 文本 `phase0` 仍是 `NOT_VERIFIED`（`src/mcp/schemas.ts:91`）。

## 9 开发任务拆分

评审通过后再写功能代码。顺序按能独立验收排列。第一个里程碑就是 offscreen 里的长期注册；在它通过之前不把后面的里程碑标成完成。

| 里程碑 | 内容 | 验收标准 |
| --- | --- | --- |
| M1 offscreen 长期注册 | 最小 MV3：offscreen 加载打包后的 WebPhone。unlock 之后注册。worker 休眠不影响续期。这一步还不打开 Dots，也不做页内桥 | 隐藏后台页 `REGISTERED`。worker 睡过之后连续至少 10 次续注册。授权的 5 分钟窗口内收到 INVITE 并接听。不写 presence。日志无 JWT 和 SIP 密码。断线恢复时按第 2.3 节先关闭残留连接 |
| M2 控制通道与自恢复 | Native Messaging 提供 `status`、`hangup`、手动 `unlock`，以及 `voice build` 产出的 172 可执行文件；service worker 能在重启后从 host 获取凭据并恢复 offscreen 注册 | 凭据只经 Native Messaging 短暂传给扩展运行时并转发给 offscreen，不落盘到扩展存储。Chrome/扩展重启后自动恢复注册；`hangup` 结束测试通话并复核连接/音轨清理 |
| M3 准入 | INVITE 主叫与 `VOICE_OWNER_EXTENSION=121` 或 `VOICE_OWNER_NUMBER=+8613489991340` 比较 | 任一匹配的主叫可以接听。不匹配的不接听，且没有 `dial` 消息。合成用例在开发机完成 |
| M4 Dots 拨挂与清理 | MAIN 世界脚本只绑定一个标签。穿透 Shadow DOM 和全部 frame，只点 `aria-label="Start call"` 与 `aria-label="Hang up"`。挂断后主动关闭全部 `RTCPeerConnection` | 拨号沿用第 7.1 节。`Hang up` 点击成功之后复核 `pcsNotClosed` 为 0，且没有 `live` 音轨。连续多次都如此。0.0.3 那种点到了但还剩 1 个连接的结果不算通过。其他 Dots 标签不响应。被自动播放拦截则本里程碑失败 |
| M5 页内音频注入与取回 | 按第 3.2 节把 RC 远端轨送进 `getUserMedia`，并把 Dots 远端 audio 轨送回 RC。不装虚拟声卡 | 替换轨不回落真实麦克风。发送端有音频包出去。远端轨出现有声帧。这两项的探测证据在第 7.3 节，产品里还要用 RC 的真实远端轨再测一次。挂断清理达到 M4 的标准。桥内单向 p95 < 100 ms。桥自身的 PeerConnection 被排除，没有自回声 |
| M6 部署与端到端 | `voice deploy` 到 172，再跑一次真实来电 | 扩展目录和 CLI 在 172。凭据文件不在扩展目录。用户解锁后，手机拨 `Delegate` 能和十三双向说话。人在 172 旁边听清十三的回应，补上第 7.2 节的人耳确认。挂断两侧都干净，连接全部关闭。非 owner 不桥接。通过后才把第 7.2 节对应行改成已实测 |
