import { matchSubmission } from "./chat-dots.mjs";
import { collectDotsTab, submitDotsTab } from "./dots-messaging.mjs";
import {
  applySnapshot,
  collectDecision,
  markQueueState,
  migrateState,
  pendingWork,
  redactForPopup,
  summarize,
} from "./sync-queue.mjs";

const CHAT_HOST = "com.ringcentral.chat_bridge";
const ALARM = "chat-dots-sync";
const STATE_KEY = "chatDotsState";
const ENABLED_KEY = "chatPopupEnabled";
const SYNC_KEY = "chatPopupSync";
const MAX_FORWARD = 5;

let port;
let ticking = false;
const pending = new Map();

export async function setChatEnabled(enabled) {
  const on = enabled === true;
  await chrome.storage.local.set({ [ENABLED_KEY]: on });
  if (!on) {
    await rememberSync({ host: "disconnected", dots: "idle" });
    return { ok: true };
  }
  await rememberSync({ host: "connecting", dots: "syncing" });
  void tick();
  return { ok: true };
}

export async function chatPopupStatus() {
  const stored = await chrome.storage.local.get([ENABLED_KEY, SYNC_KEY]);
  const enabled = stored?.[ENABLED_KEY] !== false;
  const sync = stored?.[SYNC_KEY] && typeof stored[SYNC_KEY] === "object" ? stored[SYNC_KEY] : {};
  const state = !enabled ? "disconnected"
    : sync.host === "connected" ? "connected"
    : sync.host === "error" ? "error"
    : sync.host === "disconnected" ? "disconnected"
    : "connecting";
  const dotsState = enabled && ["synced", "syncing", "idle", "error"].includes(sync.dots) ? sync.dots : "idle";
  const counts = summarize((await loadState()).queue);
  return {
    enabled,
    state,
    dots: {
      state: dotsState,
      pending: counts.pending,
      synced: counts.synced,
      ...(typeof sync.lastSyncAt === "number" ? { lastSyncAt: sync.lastSyncAt } : {}),
    },
  };
}

async function chatEnabled() {
  const stored = await chrome.storage.local.get(ENABLED_KEY);
  return stored?.[ENABLED_KEY] !== false;
}

async function rememberSync(patch) {
  try {
    const stored = await chrome.storage.local.get(SYNC_KEY);
    const prev = stored?.[SYNC_KEY] && typeof stored[SYNC_KEY] === "object" ? stored[SYNC_KEY] : {};
    const next = { ...prev };
    if (patch.host) next.host = patch.host;
    if (patch.dots) next.dots = patch.dots;
    if (typeof patch.lastSyncAt === "number") next.lastSyncAt = patch.lastSyncAt;
    await chrome.storage.local.set({ [SYNC_KEY]: next });
  } catch {
    // Status display must not stop a sync tick.
  }
}

export function start() {
  void chrome.alarms.create(ALARM, { periodInMinutes: 0.5 }).catch(() => {});
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM) void tick();
  });
  void tick();
}

function connect() {
  if (port) return true;
  try {
    const next = chrome.runtime.connectNative(CHAT_HOST);
    port = next;
    next.onMessage.addListener((message) => {
      const requestId = message?.requestId;
      const resolve = pending.get(requestId);
      if (!resolve) return;
      pending.delete(requestId);
      resolve(message);
    });
    next.onDisconnect.addListener(() => {
      if (port === next) port = undefined;
      for (const resolve of pending.values()) resolve({ ok: false, error: "chat_host_disconnected" });
      pending.clear();
    });
    return true;
  } catch {
    port = undefined;
    return false;
  }
}

function request(payload) {
  if (!connect()) return Promise.resolve({ ok: false, error: "chat_host_unavailable" });
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    pending.set(requestId, resolve);
    port.postMessage({ ...payload, requestId });
    setTimeout(() => {
      if (!pending.has(requestId)) return;
      pending.delete(requestId);
      resolve({ ok: false, error: "chat_host_timeout" });
    }, 8000);
  });
}

async function loadState() {
  const stored = await chrome.storage.local.get(STATE_KEY);
  return migrateState(stored?.[STATE_KEY]);
}

async function saveState(state) {
  await chrome.storage.local.set({
    [STATE_KEY]: {
      seeded: state.seeded === true,
      queue: state.queue,
    },
  });
}

function queueView(queue) {
  return (queue || []).map(redactForPopup);
}

export async function readDotsQueue() {
  const state = await loadState();
  return { ok: true, queue: queueView(state.queue), summary: summarize(state.queue) };
}

async function discoverAndForward() {
  if (!await chatEnabled()) {
    await rememberSync({ host: "disconnected", dots: "idle" });
    return { ok: false, error: "disabled", queue: (await loadState()).queue };
  }
  const config = await request({ type: "config" });
  if (!config?.ok || config.enabled !== true || typeof config.conversationId !== "string" || !config.conversationId) {
    await rememberSync({ host: config?.ok ? "disconnected" : "error", dots: "idle" });
    return { ok: false, error: "config", queue: (await loadState()).queue };
  }
  await rememberSync({ host: "connected", dots: "syncing" });
  await request({ type: "trace", code: "rev2" });
  const tabs = await chrome.tabs.query({ url: ["https://chatgpt.com/dots/*"] });
  let candidates = tabs.filter((item) => typeof item.id === "number" && String(item.url || "").includes(config.conversationId));
  if (!candidates.length && typeof config.pageUrl === "string" && config.pageUrl.startsWith("https://chatgpt.com/dots/")) {
    const created = await chrome.tabs.create({ url: config.pageUrl, active: false });
    await request({ type: "trace", code: "open-tab" });
    const opened = await waitForTab(created.id);
    candidates = opened ? [opened] : [];
  }
  let tab = null;
  let snapshot = null;
  let traceCode = "";
  for (const candidate of candidates) {
    let current = candidate;
    if (current.discarded || current.status === "unloaded" || current.status !== "complete") {
      if (current.discarded || current.status === "unloaded") await chrome.tabs.reload(current.id);
      current = await waitForTab(current.id);
    }
    if (!current) continue;
    try {
      const result = await collectDotsTab(current.id, config.conversationId);
      const decision = collectDecision(result);
      if (!decision.use) {
        traceCode = decision.code;
        continue;
      }
      snapshot = { ok: true, messages: decision.messages, page: result?.page || "", error: "" };
      tab = current;
      if (decision.messages.length) break;
    } catch {
      traceCode = "collect-throw";
    }
  }
  if (!tab) {
    await rememberSync({ dots: "idle" });
    await request({ type: "trace", code: traceCode || (candidates.length ? "collect-empty" : "no-tab") });
    return { ok: false, error: "no-tab", queue: (await loadState()).queue };
  }
  if (!snapshot?.ok || !Array.isArray(snapshot.messages)) {
    const page = typeof snapshot?.page === "string" ? snapshot.page : "";
    await rememberSync({ dots: "error" });
    await request({ type: "trace", code: snapshot?.error || page || "collect-not-ok" });
    return { ok: false, error: "collect", queue: (await loadState()).queue };
  }
  const state = await loadState();
  const observed = applySnapshot(state.queue, snapshot.messages, { seeded: state.seeded });
  state.seeded = observed.seeded;
  state.queue = observed.queue;
  if (observed.justSeeded) await request({ type: "trace", code: "seeded" });
  for (const message of pendingWork(state.queue).slice(0, MAX_FORWARD)) {
    const forwarded = await request({
      type: "forward",
      dotsId: message.id,
      origin: message.origin,
      conversationId: config.conversationId || "",
      text: message.text,
    });
    if (forwarded?.status === "refused") {
      state.queue = markQueueState(state.queue, message.id, "skipped");
    } else if (forwarded?.ok && (forwarded.status === "sent" || forwarded.status === "skip")) {
      state.queue = markQueueState(state.queue, message.id, "synced");
    }
  }
  await saveState(state);
  await rememberSync({ dots: "synced", lastSyncAt: Date.now() });
  return { ok: true, queue: state.queue, tab, snapshot, config, state };
}

export async function refreshDotsQueue() {
  if (ticking) {
    const state = await loadState();
    return { ok: true, busy: true, queue: queueView(state.queue) };
  }
  ticking = true;
  try {
    const found = await discoverAndForward();
    return {
      ok: Boolean(found?.ok),
      error: found?.ok ? "" : (found?.error || "sync-failed"),
      queue: queueView(found?.queue),
    };
  } catch {
    return { ok: false, error: "sync-failed", queue: [] };
  } finally {
    ticking = false;
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const found = await discoverAndForward();
    if (!found?.ok || !found.tab || !found.state || !found.snapshot || !found.config) return;
    const state = found.state;
    const pendingResult = await request({ type: "pending" });
    const item = Array.isArray(pendingResult?.messages) ? pendingResult.messages[0] : null;
    if (!item?.id || !item.text) {
      await request({ type: "trace", code: pendingResult?.ok ? "inbox-empty" : "pending-failed" });
      return;
    }
    const claim = await request({ type: "claim", inboxId: item.id });
    if (!claim?.ok || claim.status !== "ok") return;
    const before = found.snapshot.messages.map((entry) => entry.id);
    const submitted = await submitDotsTab(found.tab.id, item.text);
    if (!submitted?.ok) {
      await request({ type: "trace", code: submitted?.error || "submit-failed" });
      await request({ type: "release", inboxId: item.id });
      return;
    }
    const confirmed = await confirmSubmission(found.tab.id, found.config.conversationId, before, item.text);
    if (!confirmed.ok) {
      await request({ type: "trace", code: confirmed.error || "submit-unconfirmed" });
      await request({ type: "release", inboxId: item.id });
      return;
    }
    const marked = await request({ type: "injected", dotsId: confirmed.id, inboxId: item.id });
    if (marked?.ok) {
      state.queue = markQueueState(state.queue, confirmed.id, "echo");
      await saveState(state);
      await request({ type: "trace", code: "injected" });
    }
  } catch {
    // Chat sync stays quiet when the page or host is unavailable. Voice keeps its own connection.
  } finally {
    ticking = false;
  }
}

async function waitForTab(tabId) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const current = await chrome.tabs.get(tabId);
      if (current?.status === "complete" && !current.discarded) return current;
    } catch {
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return null;
}

async function confirmSubmission(tabId, conversationId, before, text) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const snapshot = await collectDotsTab(tabId, conversationId);
    const matched = matchSubmission(before, snapshot?.messages || [], text);
    if (matched.ok) return matched;
    if (matched.error === "submit-ambiguous") return matched;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { ok: false, error: "submit-unconfirmed" };
}
