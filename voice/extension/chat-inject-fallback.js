// Classic fallback listener injected when manifest module scripts are missing on a tab.
(function chatInjectFallback() {
  if (globalThis.__rcDotsInjectFallback) return;
  globalThis.__rcDotsInjectFallback = true;

  const ID_RE = /^[A-Za-z0-9_~-]{20,200}$/;
  const BOX_SELECTORS = [
    "[data-composer-input] [role=\"textbox\"][aria-label=\"Message\"]",
    ".ProseMirror[aria-label=\"Message\"]",
    '[role="textbox"][aria-label="Message"]',
  ];

  function frameDocs() {
    const docs = [document];
    for (const frame of document.querySelectorAll("iframe")) {
      try {
        if (frame.contentDocument) docs.push(frame.contentDocument);
      } catch {
        // cross-origin
      }
    }
    return docs;
  }

  function findBox(doc) {
    for (const sel of BOX_SELECTORS) {
      const box = doc.querySelector(sel);
      if (box && box.getClientRects().length > 0) return box;
    }
    return null;
  }

  function findSend(doc) {
    const list = [
      ...doc.querySelectorAll('button[data-composer-primary-action][aria-label="Send"]'),
      ...doc.querySelectorAll('button[aria-label="Send"]'),
    ];
    return list.find((el) => !el.disabled && el.getAttribute("aria-disabled") !== "true" && el.getClientRects().length > 0) || null;
  }

  function readRoot(root) {
    const messages = [];
    const seen = new Set();
    if (!root?.querySelectorAll) return messages;
    for (const article of root.querySelectorAll("article.message-row")) {
      const id = article.getAttribute("data-message-id") || "";
      if (!ID_RE.test(id) || seen.has(id)) continue;
      const self = article.classList.contains("self");
      const dot = article.getAttribute("data-dot-message") === "true";
      const origin = self && !dot ? "user" : dot && !self ? "dot" : "unknown";
      if (origin === "unknown") continue;
      const textRoot = article.querySelector(".message-text");
      let text = "";
      if (textRoot) {
        const lines = textRoot.querySelectorAll("[data-fit-line]");
        const nodes = lines.length ? lines : [textRoot];
        text = [...nodes].map((node) => (node.textContent || "").replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
      }
      if (!text) continue;
      seen.add(id);
      messages.push({
        id,
        origin,
        text,
        sentAt: article.querySelector("time[datetime]")?.getAttribute("datetime") || "",
        source: "dom",
      });
    }
    return messages;
  }

  function pageCode() {
    const docs = frameDocs();
    const rows = docs.flatMap((doc) => [...doc.querySelectorAll("article.message-row")]);
    const identified = rows.filter((row) => ID_RE.test(row.getAttribute("data-message-id") || "")).length;
    const withText = rows.filter((row) => row.querySelector(".message-text")).length;
    const labeled = docs.some((doc) => findBox(doc)) ? 1 : 0;
    return `r${Math.min(rows.length, 999)}-id${Math.min(identified, 999)}-tx${Math.min(withText, 999)}-m${labeled}-fb`;
  }

  function collect(conversationId) {
    if (conversationId && !location.pathname.includes(conversationId)) {
      return { ok: false, error: "conversation-mismatch", page: pageCode(), messages: [] };
    }
    const docs = frameDocs();
    const messages = docs.flatMap((doc) => readRoot(doc));
    const ready = docs.some((doc) => findBox(doc)) || messages.length > 0;
    return {
      ok: ready,
      error: ready ? "" : "page-not-ready",
      page: pageCode(),
      messages,
      injected: true,
    };
  }

  async function submitText(text) {
    let target = null;
    for (const doc of frameDocs()) {
      const box = findBox(doc);
      if (box) {
        target = { doc, box, view: doc.defaultView || window };
        break;
      }
    }
    if (!target) return { ok: false, error: "composer-unavailable" };
    target.box.focus();
    const selection = target.view.getSelection();
    if (!selection) return { ok: false, error: "composer-unavailable" };
    const range = target.doc.createRange();
    range.selectNodeContents(target.box);
    selection.removeAllRanges();
    selection.addRange(range);
    if (!target.doc.execCommand("insertText", false, text)) return { ok: false, error: "composer-unavailable" };
    const deadline = Date.now() + 2000;
    let button = null;
    while (Date.now() < deadline) {
      button = findSend(target.doc);
      if (button) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!button) return { ok: false, error: "send-button-unavailable" };
    button.click();
    return { ok: true, injected: true };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!location.pathname.startsWith("/dots/")) return false;
    if (message?.type === "CHAT_DOTS_PING") {
      sendResponse({ ok: true, href: location.href, page: pageCode(), injected: true });
      return true;
    }
    if (message?.type === "CHAT_DOTS_COLLECT" && typeof message.conversationId === "string") {
      sendResponse(collect(message.conversationId));
      return true;
    }
    if (message?.type === "CHAT_DOTS_SUBMIT" && typeof message.text === "string") {
      void submitText(message.text).then(sendResponse);
      return true;
    }
    return false;
  });
})();