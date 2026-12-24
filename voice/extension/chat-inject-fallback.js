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

  function requestActionBlock(article) {
    const labels = [];
    for (const button of article.querySelectorAll('[data-dot-request-action="true"]')) {
      const label = (button.textContent || "").replace(/\s+/g, " ").trim();
      if (label) labels.push(label);
    }
    if (!labels.length) return "";
    return `\n\n[可选操作]\n${labels.map((label) => `• ${label}`).join("\n")}`;
  }

  function appendRequestActions(text, article) {
    const block = requestActionBlock(article);
    if (!block) return text;
    if (!text) return block.trim();
    if (text.includes("[可选操作]")) return text;
    return `${text}${block}`;
  }

  function articleSentAt(article) {
    const fromTime = article.querySelector("time[datetime]")?.getAttribute("datetime") || "";
    if (fromTime) return fromTime;
    for (const name of ["data-sent-at", "data-created-at", "data-message-at"]) {
      const value = article.getAttribute(name);
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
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
      const requestCard = article.getAttribute("data-dot-request-card") === "true";
      const roots = [];
      const textRoot = article.querySelector(".message-text");
      if (textRoot) roots.push(textRoot);
      if (requestCard) {
        const cardRoot = article.querySelector('[data-dot-request-card="true"]');
        if (cardRoot) roots.push(cardRoot);
        roots.push(article);
      } else if (textRoot) {
        roots.push(textRoot);
      }
      let body = "";
      for (const root of roots) {
        const copy = root.cloneNode(true);
        for (const el of copy.querySelectorAll('[data-dot-request-action="true"], button, [data-markdown-copy="exclude"]')) el.remove();
        let part = rcMarkup(copy);
        if (!part) part = plainText(copy);
        if ((part || "").trim().length > body.length) body = (part || "").trim();
      }
      const text = appendRequestActions(body, article);
      if (!text) continue;
      seen.add(id);
      messages.push({
        id,
        origin,
        text,
        plain: textRoot ? plainText(textRoot) : text,
        sentAt: articleSentAt(article),
        ...(requestCard ? { requestCard: true } : {}),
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

  const SKIPPED = new Set(["SCRIPT", "STYLE", "SVG", "BUTTON", "TIME", "NOSCRIPT"]);

  function rcMarkup(node) {
    return tidy(render(node));
  }

  function plainText(node) {
    return raw(node).replace(/\s+/g, " ").trim();
  }

  function render(node) {
    if (!node) return "";
    if (node.nodeType === 3) return String(node.nodeValue || "").replace(/\s+/g, " ");
    if (node.nodeType !== 1) return renderChildren(node);
    if (skipped(node)) return "";
    const tag = node.tagName;
    if (tag === "BR") return "\n";
    if (tag === "HR") return "\n----\n";
    if (tag === "A") return link(node);
    if (tag === "STRONG" || tag === "B") return wrap(node, "**");
    if (tag === "U" || tag === "INS") return wrap(node, "__");
    if (underlined(node)) return wrap(node, "__");
    if (tag === "CODE" || tag === "KBD" || tag === "SAMP") return ticks(raw(node));
    if (tag === "PRE") return pre(node);
    if (tag === "BLOCKQUOTE") return quote(node);
    if (isList(node)) return list(node, tag === "OL" ? "ol" : "ul");
    if (tag === "P" || /^H[1-6]$/.test(tag)) {
      const inner = tidyInline(renderChildren(node));
      if (!inner) return "";
      return /^H[1-6]$/.test(tag) ? `**${inner}**` : inner;
    }
    if (hasBlock(node)) return joinBlocks(node);
    return renderChildren(node);
  }

  function renderChildren(node) {
    return [...(node.childNodes || [])].map((child) => render(child)).join("");
  }

  function joinBlocks(node) {
    const pieces = [];
    let inline = "";
    const flush = () => {
      const text = tidyInline(inline);
      if (text) pieces.push(text);
      inline = "";
    };
    for (const child of node.childNodes || []) {
      if (child.nodeType === 1 && isBlock(child)) {
        flush();
        const block = tidy(render(child));
        if (block) pieces.push(block);
      } else {
        inline += render(child);
      }
    }
    flush();
    return pieces.join("\n");
  }

  function list(node, kind) {
    const items = elementChildren(node).filter((child) => child.tagName === "LI" || child.getAttribute("role") === "listitem");
    if (!items.length) return joinBlocks(node);
    const lines = [];
    items.forEach((item, index) => {
      const nested = elementChildren(item).filter((child) => isList(child));
      const own = {
        nodeType: 1,
        tagName: "DIV",
        childNodes: [...(item.childNodes || [])].filter((child) => !nested.includes(child)),
        getAttribute() { return null; },
      };
      const body = tidyInline(render(own)).replace(/^[•·▪‣]\s*/, "");
      const marker = kind === "ol" ? `${index + 1}. ` : "* ";
      if (body) lines.push(/^(?:\*\s|\d+\.\s)/.test(body) ? body : marker + body);
      for (const child of nested) {
        const block = tidy(render(child));
        if (block) lines.push(block.split("\n").map((line) => `  ${line}`).join("\n"));
      }
    });
    return lines.join("\n");
  }

  function quote(node) {
    const inner = tidy(hasBlock(node) ? joinBlocks(node) : renderChildren(node));
    if (!inner) return "";
    return inner.split("\n").map((line) => (line.startsWith("> ") ? line : `> ${line}`)).join("\n");
  }

  function pre(node) {
    const inner = raw(node).replace(/\s+$/g, "").replace(/^\s+/g, "");
    if (!inner) return "";
    return inner.split("\n").map((line) => ticks(line)).filter(Boolean).join("\n");
  }

  function link(node) {
    const href = String(node.getAttribute("href") || "").trim();
    const label = plainText(node) || href;
    if (/^(https?:\/\/|mailto:)/i.test(href)) return `[${label.replace(/[\[\]]/g, "")}](${href})`;
    return renderChildren(node);
  }

  function wrap(node, marker) {
    const inner = tidyInline(renderChildren(node));
    return inner ? `${marker}${inner}${marker}` : "";
  }

  function ticks(value) {
    const inner = String(value || "").replace(/\s+/g, " ").trim().replace(/`/g, "'");
    return inner ? `\`${inner}\`` : "";
  }

  function raw(node) {
    if (!node) return "";
    if (node.nodeType === 3) return String(node.nodeValue || "");
    if (node.nodeType !== 1 || skipped(node)) return "";
    if (node.tagName === "BR") return "\n";
    return [...(node.childNodes || [])].map((child) => raw(child)).join("");
  }

  function skipped(node) {
    return SKIPPED.has(node.tagName) || node.getAttribute("data-markdown-copy") === "exclude";
  }

  function underlined(node) {
    if (node.tagName !== "SPAN") return false;
    return /text-decoration(?:-line)?\s*:\s*[^;]*underline/i.test(node.getAttribute("style") || "");
  }

  function isList(node) {
    return node?.nodeType === 1 && (node.tagName === "UL" || node.tagName === "OL" || node.getAttribute("role") === "list");
  }

  function isBlock(node) {
    if (node?.nodeType !== 1 || skipped(node)) return false;
    const tag = node.tagName;
    return isList(node) || ["P", "DIV", "BLOCKQUOTE", "PRE", "HR", "TABLE", "SECTION", "H1", "H2", "H3", "H4", "H5", "H6"].includes(tag);
  }

  function hasBlock(node) {
    return elementChildren(node).some((child) => isBlock(child) || hasBlock(child));
  }

  function elementChildren(node) {
    return [...(node.childNodes || [])].filter((child) => child.nodeType === 1);
  }

  function tidyInline(value) {
    return String(value || "").replace(/\s*\n\s*/g, " ").replace(/[ \t]{2,}/g, " ").trim();
  }

  function tidy(value) {
    return String(value || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }
})();