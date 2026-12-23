const injectedTabs = new Set();

export async function injectDotsFallback(tabId) {
  if (injectedTabs.has(tabId)) return { ok: true, already: true };
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["chat-inject-fallback.js"],
      injectImmediately: true,
    });
    injectedTabs.add(tabId);
    return { ok: true, already: false };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function isNoContentScriptError(error) {
  const text = String(error || "");
  return text.includes("Receiving end does not exist")
    || text.includes("Could not establish connection");
}