import { latestMessage } from "./debug-read.mjs";
import { conversationIdFromUrl } from "./debug-queue.mjs";
import { collectDotsTab, submitDotsTab } from "./dots-messaging.mjs";
import { isNoContentScriptError } from "./dots-inject.mjs";
import { prepareDotsTabForMessaging } from "./dots-tab-prep.mjs";

const DOTS_PREFIX = "https://chatgpt.com/dots/";

async function findDotsTab(preferredTabId) {
  if (Number.isInteger(preferredTabId)) {
    try {
      const tab = await chrome.tabs.get(preferredTabId);
      if (String(tab.url || "").startsWith(DOTS_PREFIX)) return tab;
    } catch {
      // The active tab may have closed. Fall through to any Dots tab.
    }
  }
  const tabs = await chrome.tabs.query({ url: `${DOTS_PREFIX}*` });
  return tabs.find((tab) => tab.active) || tabs[0] || null;
}

function collectHint(error) {
  if (isNoContentScriptError(error) || error === "content-script-unavailable-refresh-tab") {
    return "Dots 标签需手动 F5 一次（扩展 reload 后）；确认 URL 为 chatgpt.com/dots/… 且标签未 discarded";
  }
  return "";
}

async function collectFromTab(tab) {
  const conversationId = conversationIdFromUrl(tab.url || "");
  const prep = await prepareDotsTabForMessaging(tab.id);
  if (!prep.ok) {
    return {
      ok: false,
      error: prep.error || "collect-failed",
      page: "",
      hint: prep.hint || collectHint(prep.error),
      messages: [],
      conversationId,
    };
  }
  const responses = await collectDotsTab(tab.id, conversationId);
  if (!responses?.ok) {
    return {
      ok: false,
      error: responses?.error || "collect-failed",
      page: responses?.page || "",
      hint: responses?.injectError
        ? `程序化注入失败：${responses.injectError}`
        : collectHint(responses?.error),
      messages: [],
      conversationId,
    };
  }
  return {
    ok: true,
    conversationId,
    page: responses.page || "",
    messages: responses.messages,
  };
}

async function submitOnTab(tab, text) {
  const before = await collectFromTab(tab);
  if (!before.ok) {
    return {
      ok: false,
      error: before.error || "collect-before-submit-failed",
      phase: "precheck",
      page: before.page,
      hint: before.hint || "",
      tabId: tab.id,
    };
  }
  const beforeIds = new Set((before.messages || []).map((item) => item.id));
  const submit = await submitDotsTab(tab.id, text);
  if (!submit?.ok) {
    return {
      ok: false,
      error: submit?.error || "submit-failed",
      phase: "submit",
      page: before.page,
    };
  }
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const after = await collectFromTab(tab);
  const created = (after.messages || []).filter(
    (item) => item.origin === "user" && !beforeIds.has(item.id) && item.text === text,
  );
  if (created.length === 1) {
    return { ok: true, messageId: created[0].id, page: after.page };
  }
  if (created.length === 0) {
    return { ok: false, error: "submit-unconfirmed", phase: "confirm", page: after.page };
  }
  return { ok: false, error: "submit-ambiguous", phase: "confirm", page: after.page };
}

export async function handlePopupDebug(message) {
  const tab = await findDotsTab(message.tabId);
  if (!tab) return { ok: false, error: "no-dots-tab" };

  if (message.action === "send-greeting") {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const text = `你好，E-423 调试 ${stamp}`;
    const result = await submitOnTab(tab, text);
    return { ok: result.ok, action: message.action, text, ...result };
  }

  if (message.action === "read-latest-in" || message.action === "read-latest-out") {
    const collected = await collectFromTab(tab);
    if (!collected.ok) {
      return { ok: false, error: collected.error, page: collected.page, hint: collected.hint || "" };
    }
    const origin = message.action === "read-latest-in" ? "dot" : "user";
    const picked = latestMessage(collected.messages, origin);
    return {
      ok: Boolean(picked),
      action: message.action,
      error: picked ? "" : "no-message",
      message: picked
        ? {
            id: picked.id,
            origin: picked.origin,
            source: picked.source,
            sentAt: picked.sentAt,
            textPreview: String(picked.text || "").slice(0, 200),
          }
        : null,
      page: collected.page,
    };
  }

  return { ok: false, error: "unknown-action" };
}