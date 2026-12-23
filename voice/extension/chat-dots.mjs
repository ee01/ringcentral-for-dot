export const MESSAGE_ID_RE = /^[A-Za-z0-9_~-]{20,200}$/;

export function storageMessageFromRecord(key, value) {
  const keyText = typeof key === "string" ? key : "";
  if (/draft/i.test(keyText)) return null;
  const id = typeof value?.id === "string" ? value.id : keyText.includes("CalpicoMessage") ? keyText : "";
  if (!id.includes("CalpicoMessage") || /draft/i.test(id) || !MESSAGE_ID_RE.test(id)) return null;
  const text = typeof value?.text === "string" ? value.text.trim() : "";
  if (!text) return null;
  const origin = value?.origin === "dot" || value?.role === "assistant" || value?.dot === true
    ? "dot"
    : value?.origin === "user" || value?.role === "user" || value?.self === true
      ? "user"
      : "unknown";
  if (origin === "unknown") return null;
  return { id, origin, author: typeof value?.author === "string" ? value.author : "", text, sentAt: "" };
}

export function readDotsRoot(root) {
  const messages = [];
  const seen = new Set();
  if (!root?.querySelectorAll) return messages;
  for (const article of root.querySelectorAll("article.message-row")) {
    const id = article.getAttribute("data-message-id") || "";
    if (!MESSAGE_ID_RE.test(id) || seen.has(id)) continue;
    const self = article.classList.contains("self");
    const dot = article.getAttribute("data-dot-message") === "true";
    const origin = self && !dot ? "user" : dot && !self ? "dot" : "unknown";
    if (origin === "unknown") continue;
    const text = articleText(article);
    if (!text) continue;
    seen.add(id);
    messages.push({
      id,
      origin,
      author: article.getAttribute("data-dot-quote-author") || "",
      text,
      sentAt: article.querySelector("time[datetime]")?.getAttribute("datetime") || "",
    });
  }
  return messages;
}

function articleText(article) {
  const textRoot = article.querySelector(".message-text");
  if (!textRoot) return "";
  const lines = [...textRoot.querySelectorAll("[data-fit-line]")];
  const nodes = lines.length ? lines : [textRoot];
  const parts = [];
  for (const node of nodes) {
    const copy = node.cloneNode(true);
    for (const excluded of copy.querySelectorAll('[data-markdown-copy="exclude"], time')) excluded.remove();
    const text = (copy.textContent || "").replace(/\s+/g, " ").trim();
    if (text) parts.push(text);
  }
  return parts.join("\n");
}

export function mergeReads(storageMessages, domMessages) {
  const byId = new Map();
  for (const item of domMessages || []) {
    if (item?.id) byId.set(item.id, { ...item, source: "dom" });
  }
  for (const item of storageMessages || []) {
    if (!item?.id) continue;
    const existing = byId.get(item.id);
    byId.set(item.id, existing ? { ...existing, ...item, source: "storage" } : { ...item, source: "storage" });
  }
  return [...byId.values()];
}

export function freshMessages(messages, seen) {
  const known = new Set(seen || []);
  return (messages || []).filter((item) => item?.id && !known.has(item.id));
}

export function matchSubmission(beforeIds, afterMessages, text) {
  const before = new Set(beforeIds || []);
  const created = (afterMessages || []).filter((item) => item.origin === "user" && !before.has(item.id) && item.text === text);
  if (created.length === 1) return { ok: true, id: created[0].id };
  if (created.length === 0) return { ok: false, error: "submit-unconfirmed" };
  return { ok: false, error: "submit-ambiguous" };
}
