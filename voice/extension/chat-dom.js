import { mergeReads, readDotsRoot } from "./chat-dots.mjs";

const PAGE_SOURCE = "ringcentral-chat-dots-page";
const EXTENSION_SOURCE = "ringcentral-chat-dots-extension";

function askStorage(conversationId) {
  return new Promise((resolve) => {
    const requestId = crypto.randomUUID();
    const finish = (messages) => {
      window.removeEventListener("message", onMessage);
      resolve(messages);
    };
    const onMessage = (event) => {
      const data = event.data;
      if (
        event.source !== window ||
        event.origin !== location.origin ||
        data?.source !== PAGE_SOURCE ||
        data.requestId !== requestId
      ) return;
      finish(Array.isArray(data.messages) ? data.messages : []);
    };
    window.addEventListener("message", onMessage);
    window.postMessage({
      source: EXTENSION_SOURCE,
      type: "collect",
      requestId,
      conversationId,
    }, location.origin);
    setTimeout(() => finish([]), 800);
  });
}

function frameDocuments() {
  const docs = [];
  for (const frame of document.querySelectorAll("iframe")) {
    try {
      if (frame.contentDocument) docs.push(frame.contentDocument);
    } catch {
      // A cross-origin frame has its own content script.
    }
  }
  return docs;
}

function pageCode() {
  const docs = [document, ...frameDocuments()];
  const rows = docs.flatMap((doc) => [...doc.querySelectorAll("article.message-row")]);
  const identified = rows.filter((row) => /^[A-Za-z0-9_~-]{20,200}$/.test(row.getAttribute("data-message-id") || "")).length;
  const withText = rows.filter((row) => row.querySelector(".message-text")).length;
  const labeled = docs.some((doc) => doc.querySelector('[role="textbox"][aria-label="Message"]')) ? 1 : 0;
  const textbox = docs.some((doc) => doc.querySelector('[role="textbox"]')) ? 1 : 0;
  return `r${Math.min(rows.length, 999)}-id${Math.min(identified, 999)}-tx${Math.min(withText, 999)}-m${labeled}-t${textbox}`;
}

async function collect(conversationId) {
  if (conversationId && !location.pathname.includes(conversationId)) {
    return { ok: false, error: "conversation-mismatch", page: pageCode(), messages: [] };
  }
  const storageMessages = await askStorage(conversationId);
  const docs = [document, ...frameDocuments()];
  const domMessages = docs.flatMap((doc) => readDotsRoot(doc));
  const composer = docs.some((doc) => doc.querySelector('[role="textbox"][aria-label="Message"]'));
  const page = pageCode();
  const ready = Boolean(composer) || domMessages.length > 0;
  return {
    ok: ready,
    error: ready ? "" : page,
    page,
    messages: mergeReads(storageMessages, domMessages),
  };
}

function askPage(type, fields) {
  return new Promise((resolve) => {
    const requestId = crypto.randomUUID();
    const finish = (result) => {
      window.removeEventListener("message", onMessage);
      resolve(result);
    };
    const onMessage = (event) => {
      const data = event.data;
      if (
        event.source !== window ||
        event.origin !== location.origin ||
        data?.source !== PAGE_SOURCE ||
        data.requestId !== requestId
      ) return;
      finish({ ok: data.ok === true, error: typeof data.error === "string" ? data.error : "" });
    };
    window.addEventListener("message", onMessage);
    window.postMessage({ source: EXTENSION_SOURCE, type, requestId, ...fields }, location.origin);
    setTimeout(() => finish({ ok: false, error: "page-timeout" }), 4000);
  });
}

function frameHasComposer(doc) {
  return Boolean(doc.querySelector('[role="textbox"][aria-label="Message"]'));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (message?.type === "CHAT_DOTS_COLLECT" && typeof message.conversationId === "string") {
    const docs = [document, ...frameDocuments()];
    const hasContent = docs.some((doc) => doc.querySelector("article.message-row") || frameHasComposer(doc));
    if (!hasContent && document.querySelector("iframe") && frameDocuments().length === 0) return false;
    void collect(message.conversationId).then(sendResponse);
    return true;
  }
  if (message?.type === "CHAT_DOTS_SUBMIT" && typeof message.text === "string") {
    let parentCanReach = false;
    if (window.top !== window) {
      try { parentCanReach = Boolean(window.top.document); } catch { parentCanReach = false; }
    }
    if (parentCanReach) return false;
    const docs = [document, ...frameDocuments()];
    if (!docs.some((doc) => frameHasComposer(doc))) return false;
    void askPage("submit", { text: message.text }).then(sendResponse);
    return true;
  }
  return false;
});
