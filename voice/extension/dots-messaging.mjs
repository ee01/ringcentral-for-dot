import { injectDotsFallback, isNoContentScriptError } from "./dots-inject.mjs";

const RETRY_MS = 12000;
const RETRY_INTERVAL_MS = 350;

async function listFrames(tabId) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    if (frames?.length) return frames;
  } catch {
    // webNavigation may be unavailable in tests.
  }
  return [{ frameId: 0 }];
}

export async function messageDotsTab(tabId, payload, { requireOk = false } = {}) {
  const deadline = Date.now() + RETRY_MS;
  let last;
  let injected = false;
  let injectError;
  while (Date.now() < deadline) {
    const frames = await listFrames(tabId);
    for (const frame of frames) {
      try {
        const response = await chrome.tabs.sendMessage(tabId, payload, { frameId: frame.frameId });
        if (response === undefined) continue;
        if (response.ok === true) return response;
        last = response;
        if (requireOk) continue;
        if (response.messages?.length) return response;
      } catch (error) {
        last = { ok: false, error: error instanceof Error ? error.message : String(error) };
        if (!injected && isNoContentScriptError(last.error)) {
          const result = await injectDotsFallback(tabId);
          injected = true;
          if (!result.ok) injectError = result.error;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS));
  }
  if (last) {
    if (injectError) last.injectError = injectError;
    return last;
  }
  return { ok: false, error: "content-script-unavailable-refresh-tab", page: "" };
}

export async function collectDotsTab(tabId, conversationId) {
  return messageDotsTab(tabId, { type: "CHAT_DOTS_COLLECT", conversationId });
}

export async function submitDotsTab(tabId, text) {
  return messageDotsTab(tabId, { type: "CHAT_DOTS_SUBMIT", text }, { requireOk: true });
}