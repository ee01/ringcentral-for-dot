const PAGE_SIGNAL_SOURCE = "ringcentral-voice-bridge-page";
const EXTENSION_SIGNAL_SOURCE = "ringcentral-voice-bridge-extension";

window.addEventListener("message", (event) => {
  const message = event.data;
  if (
    event.source !== window ||
    event.origin !== location.origin ||
    message?.source !== PAGE_SIGNAL_SOURCE ||
    !["signal", "state"].includes(message.type) ||
    typeof message.callId !== "string" ||
    (message.type === "signal" && !message.signal) ||
    (message.type === "state" && typeof message.reason !== "string")
  ) return;
  void chrome.runtime.sendMessage({
    type: message.type === "signal" ? "VOICE_DOTS_SIGNAL" : "VOICE_DOTS_STATE",
    callId: message.callId,
    ...(message.type === "signal" ? { signal: message.signal } : { reason: message.reason }),
  }).catch((error) => {
    console.error("voice_bridge_dots_message_send_failed", error instanceof Error ? error.message : String(error));
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    message?.type !== "VOICE_DOTS_SIGNAL" ||
    typeof message.callId !== "string" ||
    !message.signal ||
    sender.id !== chrome.runtime.id
  ) return false;
  window.postMessage({
    source: EXTENSION_SIGNAL_SOURCE,
    type: "signal",
    callId: message.callId,
    signal: message.signal,
  }, location.origin);
  sendResponse({ ok: true });
  return false;
});
