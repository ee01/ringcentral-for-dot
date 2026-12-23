/** Wait for tab load only — no automatic navigation reload (extension reload already refreshes Dots tabs). */
export async function waitForTabReady(tabId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete" && !tab.discarded) return tab;
    } catch {
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

export async function prepareDotsTabForMessaging(tabId) {
  const tab = await waitForTabReady(tabId);
  if (!tab) return { ok: false, error: "dots-tab-not-found" };
  if (tab.discarded) {
    return { ok: false, error: "dots-tab-discarded", hint: "请手动激活并刷新该 Dots 标签" };
  }
  return { ok: true };
}