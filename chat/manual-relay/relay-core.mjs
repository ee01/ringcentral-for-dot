// Local manual relay decisions. No network, clipboard, page, or credential access.

const DIRECTIONS = new Set(["from-dot", "from-rc"]);
const ID_RE = /^local-[0-9a-f-]{8,80}$/i;

export const DIRECTION_LABELS = {
  "from-dot": "来源：你从 Dot 复制后粘贴",
  "from-rc": "来源：你从 RingCentral 复制后粘贴",
};

export function createState() {
  return {
    enabled: false,
    draft: null,
    consumedToken: null,
    queue: [],
  };
}

export function setEnabled(state, enabled) {
  state.enabled = enabled === true;
  return { ok: true, status: state.enabled ? "enabled" : "disabled" };
}

export function setDraft(state, input = {}) {
  const direction = normalizeDirection(input.direction);
  state.draft = {
    token: createToken(),
    direction,
    text: typeof input.text === "string" ? input.text : "",
  };
  state.consumedToken = null;
  return preview(state);
}

export function preview(state) {
  if (!state.draft) return { ready: false, status: "no-draft", direction: null, text: "" };
  if (!state.draft.direction) {
    return { ready: false, status: "invalid-direction", direction: null, text: state.draft.text };
  }
  const text = state.draft.text.trim();
  if (!text) {
    return { ready: false, status: "empty", direction: state.draft.direction, text: "" };
  }
  return {
    ready: true,
    status: "preview",
    direction: state.draft.direction,
    label: DIRECTION_LABELS[state.draft.direction],
    text,
  };
}

export function confirm(state) {
  if (!state.enabled) return { ok: false, status: "disabled" };
  if (!state.draft) return { ok: false, status: "no-draft" };
  if (state.draft.token === state.consumedToken) return { ok: false, status: "duplicate" };
  const shown = preview(state);
  if (!shown.ready) return { ok: false, status: shown.status };
  const item = {
    id: createId(),
    direction: shown.direction,
    text: shown.text,
    status: "local-mock",
  };
  state.queue.push(item);
  state.consumedToken = state.draft.token;
  return { ok: true, status: "queued", item };
}

export function cancel(state) {
  state.draft = null;
  state.consumedToken = null;
  return { ok: true, status: "cancelled", queued: state.queue.length };
}

export function selectForCopy(state, id) {
  const item = state.queue.find((entry) => entry.id === id);
  if (!item) return { ok: false, status: "missing" };
  return { ok: true, status: "copy", id: item.id, text: item.text, direction: item.direction };
}

export function serialize(state) {
  return {
    enabled: state.enabled === true,
    queue: state.queue.map((item) => ({
      id: item.id,
      direction: item.direction,
      text: item.text,
      status: "local-mock",
    })),
  };
}

export function hydrate(raw) {
  const state = createState();
  if (!raw || typeof raw !== "object") return state;
  state.enabled = raw.enabled === true;
  if (!Array.isArray(raw.queue)) return state;
  const seen = new Set();
  for (const item of raw.queue) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.id !== "string" || !ID_RE.test(item.id) || seen.has(item.id)) continue;
    const direction = normalizeDirection(item.direction);
    if (!direction || typeof item.text !== "string" || item.text.trim() === "") continue;
    seen.add(item.id);
    state.queue.push({
      id: item.id,
      direction,
      text: item.text.trim(),
      status: "local-mock",
    });
  }
  return state;
}

export function reopen(raw) {
  const state = hydrate(raw);
  return {
    state,
    result: { ok: true, status: "reopened", queued: state.queue.length, sent: 0 },
  };
}

function normalizeDirection(value) {
  return DIRECTIONS.has(value) ? value : null;
}

function createId() {
  return `local-${crypto.randomUUID()}`;
}

function createToken() {
  return `draft-${crypto.randomUUID()}`;
}
