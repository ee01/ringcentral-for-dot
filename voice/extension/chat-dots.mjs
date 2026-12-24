import { plainText, rcMarkup } from "./rc-markup.mjs";

export const MESSAGE_ID_RE = /^[A-Za-z0-9_~-]{20,200}$/;

export function storageSentAt(value) {
  if (!value || typeof value !== "object") return "";
  for (const name of ["createdAt", "created_at", "messageAt", "sentAt", "timestamp", "updatedAt"]) {
    const raw = value[name];
    if (typeof raw === "string" && raw.trim() && Number.isFinite(Date.parse(raw.trim()))) return raw.trim();
    if (typeof raw === "number" && Number.isFinite(raw)) return new Date(raw).toISOString();
  }
  return "";
}

export function requestActionBlock(article) {
  if (!article?.querySelectorAll) return "";
  const labels = [];
  for (const button of article.querySelectorAll('[data-dot-request-action="true"]')) {
    const label = (button.textContent || "").replace(/\s+/g, " ").trim();
    if (label) labels.push(label);
  }
  if (!labels.length) return "";
  return `\n\n[可选操作]\n${labels.map((label) => `• ${label}`).join("\n")}`;
}

export function appendRequestActions(text, article) {
  const block = requestActionBlock(article);
  if (!block) return text;
  if (!text) return block.trim();
  if (text.includes("[可选操作]")) return text;
  return `${text}${block}`;
}

export function articleSentAt(article) {
  const fromTime = article.querySelector("time[datetime]")?.getAttribute("datetime") || "";
  if (fromTime) return fromTime;
  for (const name of ["data-sent-at", "data-created-at", "data-message-at"]) {
    const value = article.getAttribute(name);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function cloneWithoutActions(root) {
  if (!root?.cloneNode) return root;
  const copy = root.cloneNode(true);
  for (const el of copy.querySelectorAll?.('[data-dot-request-action="true"], button') || []) el.remove();
  for (const el of copy.querySelectorAll?.('[data-markdown-copy="exclude"]') || []) el.remove();
  return copy;
}

function fitLineText(root) {
  if (!root?.querySelectorAll) return "";
  const lines = [];
  for (const line of root.querySelectorAll("[data-fit-line]")) {
    if (line.closest?.('[data-dot-request-action="true"], button')) continue;
    const copy = line.cloneNode(true);
    for (const excluded of copy.querySelectorAll?.('[data-markdown-copy="exclude"]') || []) excluded.remove();
    const text = (copy.textContent || "").replace(/\s+/g, " ").trim();
    if (text) lines.push(text);
  }
  return lines.join("\n");
}

function markupFromRoot(root) {
  if (!root) return "";
  const stripped = cloneWithoutActions(root);
  let text = rcMarkup(stripped);
  if (!text) text = plainText(stripped);
  const fit = fitLineText(stripped);
  if (fit.length > text.length) text = fit;
  return text.trim();
}

function articleFitLineBody(article) {
  return fitLineText(cloneWithoutActions(article));
}

function articleBodyText(article) {
  const requestCard = article.getAttribute("data-dot-request-card") === "true";
  const candidates = [];
  const textRoot = article.querySelector(".message-text");
  if (textRoot) candidates.push(textRoot);
  if (requestCard) {
    for (const sel of [
      "[data-dot-request-prompt]",
      "[data-dot-request-body]",
      "[data-dot-request-card-body]",
      "[data-dot-message-body]",
    ]) {
      const node = article.querySelector(sel);
      if (node) candidates.push(node);
    }
    if (article.matches?.('[data-dot-request-card="true"]')) candidates.push(article);
    const cardRoot = article.querySelector('[data-dot-request-card="true"]');
    if (cardRoot && cardRoot !== article) candidates.push(cardRoot);
    for (const child of article.children || []) {
      if (child.tagName === "TIME") continue;
      candidates.push(child);
    }
    candidates.push(article);
  }
  let best = "";
  for (const root of candidates) {
    const text = markupFromRoot(root);
    if (text.length > best.length) best = text;
  }
  const fit = articleFitLineBody(article);
  if (fit.length > best.length) best = fit;
  return best;
}

function articleMessageText(article) {
  const body = articleBodyText(article);
  return appendRequestActions(body, article);
}

export function splitRequestActions(text) {
  const raw = String(text || "").trim();
  const marker = "[可选操作]";
  const index = raw.indexOf(marker);
  if (index === -1) return { body: raw, actions: "" };
  return { body: raw.slice(0, index).trim(), actions: raw.slice(index).trim() };
}

export function mergeMessageText(domText, storageText) {
  const dom = splitRequestActions(domText);
  const stored = splitRequestActions(storageText);
  const body = richerBody(dom.body, stored.body);
  const actions = dom.actions || stored.actions;
  if (!body) return actions;
  if (!actions) return body;
  const actionBody = actions.replace(/^\[可选操作\]\n?/, "").trim();
  return actionBody ? `${body}\n\n[可选操作]\n${actionBody}` : body;
}

function richerBody(domBody, storageBody) {
  const dom = typeof domBody === "string" ? domBody : "";
  const stored = typeof storageBody === "string" ? storageBody : "";
  if (isActionOnlyText(dom) && stored && !isActionOnlyText(stored)) return stored;
  if (isActionOnlyText(stored) && dom && !isActionOnlyText(dom)) return dom;
  if (!dom) return stored;
  if (!stored) return dom;
  const domScore = markupScore(dom);
  const storedScore = markupScore(stored);
  if (domScore !== storedScore) return domScore > storedScore ? dom : stored;
  return stored.length >= dom.length ? stored : dom;
}

function textFromPartList(list) {
  if (!Array.isArray(list)) return "";
  const chunks = [];
  for (const part of list) {
    if (!part || typeof part !== "object") continue;
    const type = String(part.type || part.kind || part.content_type || "").toLowerCase();
    if (/action|button|choice/.test(type)) continue;
    if (part.actions || part.buttons) continue;
    for (const key of ["text", "markdown", "content", "body", "value"]) {
      if (typeof part[key] === "string" && part[key].trim()) {
        chunks.push(part[key].trim());
        break;
      }
    }
  }
  return chunks.join("\n\n");
}

export function isActionOnlyText(text) {
  const { body, actions } = splitRequestActions(text);
  if (body && body.length >= 48 && !actions) return false;
  if (!body && actions) return true;
  if (!body) return !text?.trim();
  if (actions && body.length < 40) return true;
  const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return Boolean(actions);
  return lines.every((line) => /^[•*-]\s/.test(line) && line.length < 80);
}

export function storageTextFromValue(value) {
  if (!value || typeof value !== "object") return "";
  const candidates = [];
  for (const list of [value.parts, value.content, value.blocks, value.message?.parts, value.message?.content]) {
    const text = textFromPartList(list);
    if (text) candidates.push(text);
  }
  for (const field of [
    value.text,
    value.markdown,
    value.body,
    value.displayText,
    value.message?.text,
    value.message?.markdown,
  ]) {
    if (typeof field === "string" && field.trim()) candidates.push(field.trim());
  }
  if (typeof value.content === "string" && value.content.trim()) candidates.push(value.content.trim());
  const usable = candidates.filter((item) => item && !isActionOnlyText(item));
  const pool = usable.length ? usable : candidates.filter(Boolean);
  if (!pool.length) return "";
  return pool.reduce((best, item) => (item.length > best.length ? item : best), "");
}

export function storageMessageFromRecord(key, value) {
  const keyText = typeof key === "string" ? key : "";
  if (/draft/i.test(keyText)) return null;
  const id = typeof value?.id === "string" ? value.id : keyText.includes("CalpicoMessage") ? keyText : "";
  if (!id.includes("CalpicoMessage") || /draft/i.test(id) || !MESSAGE_ID_RE.test(id)) return null;
  const text = storageTextFromValue(value);
  if (!text) return null;
  const origin = value?.origin === "dot" || value?.role === "assistant" || value?.dot === true
    ? "dot"
    : value?.origin === "user" || value?.role === "user" || value?.self === true
      ? "user"
      : "unknown";
  if (origin === "unknown") return null;
  const requestCard = value?.requestCard === true
    || value?.request_card === true
    || [value?.parts, value?.content, value?.blocks].some((list) => Array.isArray(list)
      && list.some((part) => part && typeof part === "object" && (part.actions || part.buttons)));
  return {
    id,
    origin,
    author: typeof value?.author === "string" ? value.author : "",
    text,
    sentAt: storageSentAt(value),
    ...(requestCard ? { requestCard: true } : {}),
  };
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
    const textRoot = article.querySelector(".message-text");
    const text = articleMessageText(article);
    if (!text) continue;
    const requestCard = article.getAttribute("data-dot-request-card") === "true";
    seen.add(id);
    messages.push({
      id,
      origin,
      author: article.getAttribute("data-dot-quote-author") || "",
      text,
      plain: textRoot ? plainText(textRoot) : text,
      sentAt: articleSentAt(article),
      ...(requestCard ? { requestCard: true } : {}),
    });
  }
  return messages;
}

export function richerText(domText, storageText) {
  const dom = typeof domText === "string" ? domText : "";
  const stored = typeof storageText === "string" ? storageText : "";
  if (!dom) return stored;
  if (!stored) return dom;
  const domScore = markupScore(dom);
  const storedScore = markupScore(stored);
  if (domScore !== storedScore) return domScore > storedScore ? dom : stored;
  return stored.length >= dom.length ? stored : dom;
}

function markupScore(text) {
  let score = 0;
  if (/\[[^\]]+\]\((?:https?:\/\/|mailto:)/.test(text)) score += 4;
  if (/(^|\n)\* /.test(text)) score += 3;
  if (/(^|\n)\d+\. /.test(text)) score += 3;
  if (/\*\*[^*\n]+\*\*/.test(text)) score += 2;
  if (/__[^_\n]+__/.test(text)) score += 2;
  if (/(^|\n)> /.test(text)) score += 2;
  if (/(^|\n)----(?:\n|$)/.test(text)) score += 2;
  if (/`[^`\n]+`/.test(text)) score += 1;
  return score;
}

export function mergeReads(storageMessages, domMessages) {
  const byId = new Map();
  for (const item of domMessages || []) {
    if (item?.id) byId.set(item.id, { ...item, source: "dom" });
  }
  for (const item of storageMessages || []) {
    if (!item?.id) continue;
    const existing = byId.get(item.id);
    if (!existing) {
      byId.set(item.id, { ...item, source: "storage" });
      continue;
    }
    const text = mergeMessageText(existing.text, item.text);
    byId.set(item.id, {
      ...existing,
      ...item,
      text,
      plain: existing.plain || item.plain || "",
      sentAt: existing.sentAt || item.sentAt || "",
      author: existing.author || item.author || "",
      requestCard: Boolean(existing.requestCard || item.requestCard),
      source: text === item.text && text !== existing.text ? "storage" : existing.source,
    });
  }
  return [...byId.values()];
}

export function freshMessages(messages, seen) {
  const known = new Set(seen || []);
  return (messages || []).filter((item) => item?.id && !known.has(item.id));
}

export function matchSubmission(beforeIds, afterMessages, text) {
  const before = new Set(beforeIds || []);
  const created = (afterMessages || []).filter((item) => item.origin === "user" && !before.has(item.id) && (item.text === text || item.plain === text));
  if (created.length === 1) return { ok: true, id: created[0].id };
  if (created.length === 0) return { ok: false, error: "submit-unconfirmed" };
  return { ok: false, error: "submit-ambiguous" };
}
