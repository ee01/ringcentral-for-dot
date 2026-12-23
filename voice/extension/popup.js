// Popup UI. Shows non-sensitive status only; never renders credentials, message text or chat URLs.
//
// Data contract (to be implemented by the service worker):
//   chrome.runtime.sendMessage({ type: "POPUP_STATUS" }) -> {
//     phone: { state: "registered" | "registering" | "unregistered" | "error" },
//     chat:  { enabled: boolean, state: "connected" | "connecting" | "disconnected" | "error" },
//     dots:  { state: "synced" | "syncing" | "idle" | "error", lastSyncAt?: number /* ms epoch */ },
//   }
//   chrome.runtime.sendMessage({ type: "POPUP_SET_CHAT_ENABLED", enabled }) -> { ok: boolean }
// Preview without the worker: open popup.html#demo=ok|mixed|off|error|slow

const $ = (s) => document.querySelector(s);
const demo = new URLSearchParams(location.hash.slice(1)).get("demo");

const LABELS = {
  phone: { registered: ["ok", "已注册"], registering: ["warn", "注册中"], unregistered: ["off", "未注册"], error: ["err", "异常"] },
  chat: { connected: ["ok", "已连接"], connecting: ["warn", "连接中"], disconnected: ["off", "已断开"], error: ["err", "异常"] },
  dots: { synced: ["ok", "已同步"], syncing: ["warn", "同步中"], idle: ["off", "空闲"], error: ["err", "异常"] },
};
const NAMES = { phone: "电话注册", chat: "Chat 桥", dots: "DOTS 同步" };

const DEMOS = {
  ok: { phone: { state: "registered" }, chat: { enabled: true, state: "connected" }, dots: { state: "synced", lastSyncAt: Date.now() - 12000 } },
  mixed: { phone: { state: "registered" }, chat: { enabled: true, state: "connecting" }, dots: { state: "syncing", lastSyncAt: Date.now() - 95000 } },
  off: { phone: { state: "registered" }, chat: { enabled: false, state: "disconnected" }, dots: { state: "idle" } },
  error: { phone: { state: "unregistered" }, chat: { enabled: true, state: "error" }, dots: { state: "error", lastSyncAt: Date.now() - 3600000 } },
};

async function fetchStatus() {
  if (demo) {
    if (demo === "slow") await new Promise((r) => setTimeout(r, 4000));
    return DEMOS[demo] ?? DEMOS.ok;
  }
  return chrome.runtime.sendMessage({ type: "POPUP_STATUS" });
}

function ago(ts) {
  if (!ts) return "尚未同步";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  return `${Math.round(s / 3600)} 小时前`;
}

function dotsDetail(dots) {
  const when = `上次同步：${ago(dots.lastSyncAt)}`;
  if (typeof dots.pending !== "number") return when;
  return `${when} · 今日待回传 ${dots.pending} · 已同步 ${dots.synced || 0}`;
}

function row(key, st, detail) {
  const [sev, text] = LABELS[key][st] ?? ["off", "未知"];
  const li = document.createElement("li");
  li.className = "row"; li.dataset.s = sev;
  li.innerHTML = '<span class="dot" aria-hidden="true"></span><div><div class="name"></div><div class="detail"></div></div><span class="badge"></span>';
  li.querySelector(".name").textContent = NAMES[key];
  li.querySelector(".detail").textContent = detail;
  li.querySelector(".badge").textContent = text;
  return { li, sev };
}

function render(s) {
  const rows = [
    row("phone", s.phone.state, s.phone.state === "registered" ? "可拨打与接听" : "通话暂不可用"),
    row("chat", s.chat.state, s.chat.enabled ? "本机已开启" : "本机已关闭"),
    row("dots", s.dots.state, dotsDetail(s.dots)),
  ];
  $("#rows").replaceChildren(...rows.map((r) => r.li));
  const sevs = rows.map((r) => r.sev);
  $("#summary").textContent = sevs.includes("err") ? "有项目需要处理"
    : sevs.includes("warn") ? "正在连接…"
    : s.chat.enabled ? "一切正常" : "电话就绪，Chat 已关闭";
  const sw = $("#chat-enabled");
  sw.checked = s.chat.enabled; sw.disabled = false;
  $("#updated").textContent = new Date().toTimeString().slice(0, 8);
  $("main").removeAttribute("aria-busy");
}

function fail() {
  $("#rows").innerHTML = '<li class="row" data-s="err"><span class="dot"></span><div><div class="name">无法读取状态</div><div class="detail">后台服务未响应，稍后重试。</div></div><span class="badge">错误</span></li>';
  $("#summary").textContent = "状态不可用";
  $("main").removeAttribute("aria-busy");
}

async function load() {
  try { const s = await fetchStatus(); s?.phone ? render(s) : fail(); } catch { fail(); }
}

$("#refresh").addEventListener("click", load);
$("#chat-enabled").addEventListener("change", async (e) => {
  const sw = e.target, enabled = sw.checked, msg = $("#switch-msg");
  sw.disabled = true; msg.hidden = true;
  try {
    const r = demo ? { ok: true } : await chrome.runtime.sendMessage({ type: "POPUP_SET_CHAT_ENABLED", enabled });
    if (!r?.ok) throw new Error();
    msg.textContent = enabled ? "已开启，仅本机生效。" : "已关闭，可随时重新开启。";
    msg.dataset.kind = ""; msg.hidden = false;
    if (demo) { sw.disabled = false; return; }
    await load();
  } catch {
    sw.checked = !enabled; sw.disabled = false; // roll back optimistic state
    msg.textContent = "切换失败，请重试。"; msg.dataset.kind = "err"; msg.hidden = false;
  }
});

load();
