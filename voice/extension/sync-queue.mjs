export const QUEUE_CAP = 500;

const SHANGHAI_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function shanghaiDay(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  return SHANGHAI_DAY.format(new Date(ms));
}

export function isShanghaiToday(sentAt, nowIso) {
  const day = shanghaiDay(sentAt);
  const today = shanghaiDay(nowIso);
  return Boolean(day && today && day === today);
}

export function dotSyncSentAt(message, seenAt) {
  const sentAt = stamp(message?.sentAt);
  if (sentAt) return sentAt;
  if (message?.origin !== "dot" || !message?.requestCard) return "";
  return stamp(seenAt);
}

const STATES = new Set(["pending", "synced", "skipped", "local", "echo"]);

function nowIso() {
  return new Date().toISOString();
}

function preview(text) {
  return String(text || "").slice(0, 120);
}

function cleanState(state) {
  return STATES.has(state) ? state : "skipped";
}

function stamp(value) {
  return typeof value === "string" ? value : "";
}

export function normalizeQueue(raw) {
  if (!Array.isArray(raw)) return [];
  const byId = new Map();
  for (const item of raw) {
    if (!item || typeof item.id !== "string" || !item.id) continue;
    const state = cleanState(item.state);
    byId.set(item.id, {
      id: item.id,
      origin: item.origin === "user" || item.origin === "dot" ? item.origin : "unknown",
      state,
      sentAt: stamp(item.sentAt),
      text: state === "pending" ? String(item.text || "") : "",
      textPreview: preview(item.textPreview || (state === "pending" ? item.text : "")),
      firstSeenAt: stamp(item.firstSeenAt),
      lastSeenAt: stamp(item.lastSeenAt),
      syncedAt: state === "synced" ? stamp(item.syncedAt) : "",
    });
  }
  return capQueue([...byId.values()]);
}

function byTime(item) {
  return Date.parse(item.lastSeenAt || item.firstSeenAt || "") || 0;
}

export function capQueue(queue) {
  const pending = queue.filter((item) => item.state === "pending");
  const rest = queue.filter((item) => item.state !== "pending").sort(byTime);
  const room = Math.max(0, QUEUE_CAP - pending.length);
  return [...rest.slice(-room), ...pending].sort((a, b) => byTime(a) - byTime(b));
}

function entry(message, state, seenAt, previous) {
  return {
    id: message.id,
    origin: message.origin === "user" || message.origin === "dot" ? message.origin : "unknown",
    state,
    sentAt: stamp(message.sentAt || previous?.sentAt),
    text: state === "pending" ? String(message.text || previous?.text || "") : "",
    textPreview: preview(message.text || previous?.textPreview),
    firstSeenAt: previous?.firstSeenAt || seenAt,
    lastSeenAt: seenAt,
    syncedAt: state === "synced" ? stamp(previous?.syncedAt) : "",
  };
}

export function applySnapshot(queue, messages, options = {}) {
  const seeded = options.seeded === true;
  const seenAt = typeof options.now === "string" ? options.now : nowIso();
  const byId = new Map(normalizeQueue(queue).map((item) => [item.id, item]));
  const incoming = (messages || []).filter((item) => item?.id);
  for (const message of incoming) {
    const existing = byId.get(message.id);
    if (message.origin === "user") {
      if (existing?.state === "echo") {
        existing.lastSeenAt = seenAt;
        if (message.sentAt) existing.sentAt = message.sentAt;
        continue;
      }
      if (existing?.state === "synced") {
        existing.lastSeenAt = seenAt;
        if (message.sentAt) existing.sentAt = message.sentAt;
        existing.text = "";
        continue;
      }
      const state = isShanghaiToday(message.sentAt, seenAt) ? "pending" : "skipped";
      byId.set(message.id, entry(message, state, seenAt, existing));
      continue;
    }
    if (message.origin !== "dot") {
      continue;
    }
    if (existing?.state === "synced") {
      existing.lastSeenAt = seenAt;
      if (message.sentAt) existing.sentAt = message.sentAt;
      existing.text = "";
      continue;
    }
    const syncSentAt = message.origin === "dot" ? dotSyncSentAt(message, seenAt) : stamp(message.sentAt);
    const queued = { ...message, sentAt: syncSentAt || message.sentAt };
    const state = isShanghaiToday(syncSentAt, seenAt) ? "pending" : "skipped";
    byId.set(message.id, entry(queued, state, seenAt, existing));
  }
  for (const item of byId.values()) {
    if (item.state === "pending" && !isShanghaiToday(item.sentAt, seenAt)) {
      item.state = "skipped";
      item.text = "";
    }
  }
  return {
    queue: capQueue([...byId.values()]),
    seeded: seeded || incoming.length > 0,
    justSeeded: !seeded && incoming.length > 0,
  };
}

export function markQueueState(queue, id, state) {
  const nextState = cleanState(state);
  const seenAt = nowIso();
  return normalizeQueue(queue).map((item) => {
    if (item.id !== id) return item;
    return {
      ...item,
      state: nextState,
      sentAt: stamp(item.sentAt),
      text: nextState === "pending" ? item.text : "",
      lastSeenAt: seenAt,
      syncedAt: nextState === "synced" ? seenAt : "",
    };
  });
}

const PAGE_CODE = /^r\d{1,3}-id\d{1,3}-tx\d{1,3}-m\d-t\d$/;

export function collectDecision(result) {
  if (!result || typeof result !== "object") return { use: false, code: "collect-failed" };
  if (result.error === "conversation-mismatch") return { use: false, code: "conversation-mismatch" };
  const messages = Array.isArray(result.messages) ? result.messages : null;
  if (result.ok === true && messages) return { use: true, messages };
  if (messages && messages.length > 0) return { use: true, messages };
  const page = typeof result.page === "string" ? result.page : "";
  if (PAGE_CODE.test(page)) return { use: false, code: page };
  return { use: false, code: "collect-empty" };
}

export function pendingWork(queue) {
  return normalizeQueue(queue).filter((item) => item.state === "pending" && (item.origin === "user" || item.origin === "dot") && item.text);
}

export function summarize(queue) {
  const counts = { pending: 0, synced: 0, skipped: 0, local: 0, echo: 0 };
  for (const item of normalizeQueue(queue)) counts[item.state] += 1;
  return counts;
}

export function redactForPopup(entry) {
  return {
    messageId: entry.id,
    origin: entry.origin,
    state: entry.state,
    textPreview: entry.textPreview || "",
    lastSeenAt: entry.lastSeenAt || "",
  };
}

export function migrateState(stored) {
  if (Array.isArray(stored?.queue)) {
    return { seeded: stored.seeded === true, queue: normalizeQueue(stored.queue) };
  }
  const seen = Array.isArray(stored?.seen) ? stored.seen.filter((id) => typeof id === "string" && id) : [];
  const injected = new Set(Array.isArray(stored?.injected) ? stored.injected.filter((id) => typeof id === "string") : []);
  if (stored?.seeded !== true) return { seeded: false, queue: [] };
  return {
    seeded: true,
    queue: normalizeQueue(seen.map((id) => ({
      id,
      origin: injected.has(id) ? "user" : "dot",
      state: injected.has(id) ? "echo" : "skipped",
      text: "",
      textPreview: "",
      firstSeenAt: "",
      lastSeenAt: "",
      syncedAt: "",
    }))),
  };
}
