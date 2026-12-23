import { isBridgeSignal } from "./bridge-protocol.js";
import { chatPopupStatus, readDotsQueue, refreshDotsQueue, setChatEnabled, start as startChatDotsSync } from "./chat-dots-worker.js";
import { handlePopupDebug } from "./debug-popup.js";

const OFFSCREEN_URL = "offscreen.html";
const POLL_ALARM = "voice-bridge-health";
const NATIVE_HOST = "com.ringcentral.voice_bridge";
let creatingOffscreen;
let nativePort;
let reconnectTimer;
let dotsTabCreation;
let maintenancePromise;
let bootstrapRequestId;
let autoUnlockFailures = 0;
let autoUnlockRetryAt = 0;
const DOTS_URL_PATTERN = "https://chatgpt.com/dots/*";
const DOTS_PAGE_URL = "https://chatgpt.com/dots/";
const DOTS_BINDING_KEY = "activeDotsCall";
const DOTS_CLEANUP_KEY = "lastDotsCleanup";
const REFRESH_DOTS_AFTER_RELOAD_KEY = "refreshDotsAfterExtensionReload";
const CALL_RECORD_KEY = "voiceBridgeCallRecord";
let refreshingDotsPromise;
let callRecord = null;
let callRecordEpoch = 0;
let callRecordReady;

function sanitizeCallRecord(record) {
  if (!record || typeof record !== "object") return null;
  const end = typeof record.end === "string" && /^[a-z0-9_]{1,64}$/.test(record.end) ? record.end : null;
  return {
    phase: record.phase === "in_call" ? "in_call" : "ended",
    end,
    refreshCode: Number.isInteger(record.refreshCode) && record.refreshCode >= 0 && record.refreshCode <= 699
      ? record.refreshCode
      : null,
    refreshCount: Number.isInteger(record.refreshCount) && record.refreshCount >= 0 && record.refreshCount <= 100000
      ? record.refreshCount
      : 0,
    sessionExpires: Number.isInteger(record.sessionExpires) && record.sessionExpires > 0 && record.sessionExpires <= 86400
      ? record.sessionExpires
      : null,
    startedAt: Number.isInteger(record.startedAt) && record.startedAt > 0 ? record.startedAt : null,
    endedAt: Number.isInteger(record.endedAt) && record.endedAt > 0 ? record.endedAt : null,
  };
}

function ensureCallRecord() {
  if (!chrome.storage?.local) return Promise.resolve();
  callRecordReady ??= chrome.storage.local.get(CALL_RECORD_KEY).then((stored) => {
    if (callRecordEpoch > 0) return;
    const record = sanitizeCallRecord(stored?.[CALL_RECORD_KEY]);
    if (record?.phase === "in_call") {
      callRecord = { ...record, phase: "ended", end: "offscreen_restarted", endedAt: Date.now() };
      return chrome.storage.local.set({ [CALL_RECORD_KEY]: callRecord });
    }
    callRecord = record;
    return undefined;
  }).catch(() => {
    callRecordReady = undefined;
  });
  return callRecordReady;
}

function installDotsPeerTracking() {
  const key = Symbol.for("ringcentral.voiceBridge.m4");
  if (window[key]) return { ready: true, startCallButtons: findButtons("Start call").length };

  const state = {
    callId: null,
    pcs: new Set(),
    tracks: new Set(),
    lastCleanup: null,
    bridgeClosing: false,
    audioContexts: new Set(),
    playbackElements: new Set(),
  };
  state.tapRemoteTrack = (track) => {
    const context = new AudioContext({ latencyHint: "interactive" });
    state.audioContexts.add(context);
    const keepalive = context.createGain();
    keepalive.gain.value = 0;
    const oscillator = context.createOscillator();
    oscillator.connect(keepalive);
    keepalive.connect(context.destination);
    oscillator.start();
    const destination = context.createMediaStreamDestination();
    destination.channelCount = 1;
    destination.channelCountMode = "explicit";
    const connect = () => {
      const source = context.createMediaStreamSource(new MediaStream([track]));
      source.connect(destination);
      return source;
    };
    let source = connect();
    const onUnmute = () => {
      try {
        source.disconnect();
      } catch {
        // The previous source is already disconnected.
      }
      source = connect();
    };
    track.addEventListener?.("unmute", onUnmute);
    if (typeof document.createElement === "function") {
      const element = document.createElement("audio");
      element.autoplay = true;
      element.muted = true;
      element.volume = 0;
      element.srcObject = new MediaStream([track]);
      const played = element.play?.();
      if (played && typeof played.catch === "function") played.catch(() => {});
      state.playbackElements.add(element);
    }
    context.addEventListener?.("statechange", () => {
      if (context.state === "suspended") void context.resume();
    });
    void context.resume();
    const tapped = destination.stream.getAudioTracks()[0];
    state.tracks.add(tapped);
    return tapped;
  };
  Object.defineProperty(window, key, { value: state, configurable: false });

  const OriginalPeerConnection = window.RTCPeerConnection;
  if (typeof OriginalPeerConnection !== "function") {
    return { ready: false, startCallButtons: findButtons("Start call").length };
  }
  window.RTCPeerConnection = new Proxy(OriginalPeerConnection, {
    construct(target, args, newTarget) {
      const peerConnection = Reflect.construct(target, args, newTarget);
      state.pcs.add(peerConnection);
      peerConnection.addEventListener("track", (event) => {
        if (event.track) state.tracks.add(event.track);
        if (
          event.track?.kind === "audio" &&
          peerConnection !== state.bridgePc &&
          state.bridgeSender &&
          state.callId
        ) {
          void (async () => {
            try {
              const local = state.tapRemoteTrack(event.track);
              await state.bridgeSender.replaceTrack(local);
            } catch {
              state.bridgeFailure = "dots_audio_track_replace_failed";
              state.reportBridgeFailure?.(state.bridgeFailure);
            }
          })();
        }
      });
      return peerConnection;
    },
  });

  document.addEventListener("click", (event) => {
    const path = event.composedPath?.() ?? [event.target];
    const isHangup = path.some((node) =>
      node instanceof Element &&
      node.tagName.toLowerCase() === "button" &&
      node.getAttribute("aria-label") === "Hang up"
    );
    if (isHangup && state.callId) {
      setTimeout(() => void closeAllPeerConnections(state), 0);
    }
  }, true);

  return { ready: true, startCallButtons: findButtons("Start call").length };

  function findButtons(label) {
    const matches = [];
    const roots = [document];
    while (roots.length > 0) {
      const root = roots.pop();
      for (const element of root.querySelectorAll("button[aria-label]")) {
        if (element.getAttribute("aria-label") === label) matches.push(element);
      }
      for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    return matches;
  }

  function releasePlayback(currentState) {
    for (const element of currentState.playbackElements ?? []) {
      try {
        element.pause?.();
        element.srcObject = null;
      } catch {
        // The element may already be detached.
      }
    }
    currentState.playbackElements?.clear?.();
  }

  async function closeAllPeerConnections(currentState) {
    currentState.bridgeClosing = true;
    releasePlayback(currentState);
    for (const context of currentState.audioContexts ?? []) {
      try {
        await context.close?.();
      } catch {
        // The context may already be closed by the page.
      }
    }
    currentState.audioContexts?.clear?.();
    const tracks = new Set(currentState.tracks);
    for (const peerConnection of currentState.pcs) {
      for (const sender of peerConnection.getSenders()) {
        if (sender.track) tracks.add(sender.track);
      }
      for (const receiver of peerConnection.getReceivers()) {
        if (receiver.track) tracks.add(receiver.track);
      }
      for (const transceiver of peerConnection.getTransceivers()) {
        if (transceiver.sender.track) tracks.add(transceiver.sender.track);
        if (transceiver.receiver.track) tracks.add(transceiver.receiver.track);
      }
    }
    for (const track of tracks) track.stop();
    for (const peerConnection of currentState.pcs) {
      if (peerConnection.connectionState !== "closed") peerConnection.close();
    }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const openConnections = [...currentState.pcs].filter((pc) => pc.connectionState !== "closed");
      const liveTracks = [...tracks].filter((track) => track.readyState === "live");
      if (openConnections.length === 0 && liveTracks.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    currentState.lastCleanup = {
      peerConnections: currentState.pcs.size,
      peerConnectionsNotClosed: [...currentState.pcs].filter((pc) => pc.connectionState !== "closed").length,
      liveTracks: [...tracks].filter((track) => track.readyState === "live").length,
    };
    currentState.pcs.clear();
    currentState.tracks.clear();
    if (currentState.bridgeSignalListener) {
      window.removeEventListener("message", currentState.bridgeSignalListener);
      currentState.bridgeSignalListener = undefined;
    }
    currentState.bridgePc = undefined;
    currentState.bridgeSender = undefined;
    currentState.bridgeInboundTrack = undefined;
    currentState.bridgeActive = currentState.lastCleanup.peerConnectionsNotClosed > 0 ||
      currentState.lastCleanup.liveTracks > 0;
    return currentState.lastCleanup;
  }
}

function clickDotsCallButton(label) {
  const roots = [document];
  const matches = [];
  while (roots.length > 0) {
    const root = roots.pop();
    for (const element of root.querySelectorAll("button[aria-label]")) {
      if (element.getAttribute("aria-label") === label) matches.push(element);
    }
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
  if (matches.length !== 1 || matches[0].disabled) return { clicked: false, count: matches.length };
  matches[0].click();
  return { clicked: true, count: 1 };
}

async function closeDotsPeerConnections(callId) {
  const state = window[Symbol.for("ringcentral.voiceBridge.m4")];
  if (!state || state.callId !== callId) {
    return { peerConnections: 0, peerConnectionsNotClosed: 0, liveTracks: 0, tracked: false };
  }
  if (state.pcs.size === 0 && state.lastCleanup) {
    return { ...state.lastCleanup, alreadyCleaned: true, tracked: true };
  }
  state.bridgeClosing = true;
  for (const element of state.playbackElements ?? []) {
    try {
      element.pause?.();
      element.srcObject = null;
    } catch {
      // The element may already be detached.
    }
  }
  state.playbackElements?.clear?.();
  for (const context of state.audioContexts ?? []) {
    try {
      await context.close?.();
    } catch {
      // The context may already be closed by the page.
    }
  }
  state.audioContexts?.clear?.();
  const tracks = new Set(state.tracks);
  for (const peerConnection of state.pcs) {
    for (const sender of peerConnection.getSenders()) if (sender.track) tracks.add(sender.track);
    for (const receiver of peerConnection.getReceivers()) if (receiver.track) tracks.add(receiver.track);
    for (const transceiver of peerConnection.getTransceivers()) {
      if (transceiver.sender.track) tracks.add(transceiver.sender.track);
      if (transceiver.receiver.track) tracks.add(transceiver.receiver.track);
    }
  }
  for (const track of tracks) track.stop();
  for (const peerConnection of state.pcs) {
    if (peerConnection.connectionState !== "closed") peerConnection.close();
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const open = [...state.pcs].some((peerConnection) => peerConnection.connectionState !== "closed");
    const live = [...tracks].some((track) => track.readyState === "live");
    if (!open && !live) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  state.lastCleanup = {
    peerConnections: state.pcs.size,
    peerConnectionsNotClosed: [...state.pcs].filter((peerConnection) => peerConnection.connectionState !== "closed").length,
    liveTracks: [...tracks].filter((track) => track.readyState === "live").length,
    tracked: true,
  };
  state.pcs.clear();
  state.tracks.clear();
  if (state.bridgeSignalListener) {
    window.removeEventListener("message", state.bridgeSignalListener);
    state.bridgeSignalListener = undefined;
  }
  state.bridgePc = undefined;
  state.bridgeSender = undefined;
  state.bridgeInboundTrack = undefined;
  state.bridgeActive = state.lastCleanup.peerConnectionsNotClosed > 0 || state.lastCleanup.liveTracks > 0;
  return state.lastCleanup;
}

async function initializeDotsAudioBridge(callId) {
  const state = window[Symbol.for("ringcentral.voiceBridge.m4")];
  if (!state || state.callId !== callId) return { ok: false, error: "dots_call_binding_missing" };
  if (state.mediaCaptureHookInstalled !== true) {
    return { ok: false, error: "dots_media_capture_hook_missing" };
  }
  if (state.bridgePc) return { ok: false, error: "dots_audio_bridge_already_active" };
  state.bridgeFailure = null;
  state.bridgeActive = true;
  state.reportBridgeFailure = (reason) => {
    if (state.reportedFailureCallId === callId) return;
    state.reportedFailureCallId = callId;
    window.postMessage({
      source: "ringcentral-voice-bridge-page",
      type: "state",
      callId,
      reason,
    }, location.origin);
  };

  const peerConnection = new RTCPeerConnection();
  state.bridgePc = peerConnection;
  state.pcs.add(peerConnection);
  state.bridgeCandidates = [];
  state.bridgeRemoteDescriptionReady = false;
  state.bridgeSender = peerConnection.addTransceiver("audio", { direction: "sendrecv" }).sender;
  peerConnection.addEventListener("track", (event) => {
    if (event.track.kind !== "audio") return;
    state.tracks.add(event.track);
    state.bridgeInboundTrack = event.track;
  });
  peerConnection.addEventListener("icecandidate", (event) => {
    if (event.candidate) {
      window.postMessage({
        source: "ringcentral-voice-bridge-page",
        type: "signal",
        callId,
        signal: { candidate: event.candidate.toJSON() },
      }, location.origin);
    }
  });
  if (state.bridgeSignalListener) window.removeEventListener("message", state.bridgeSignalListener);
  state.bridgeSignalListener = async (event) => {
    const message = event.data;
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      message?.source !== "ringcentral-voice-bridge-extension" ||
      message.type !== "signal" ||
      message.callId !== callId ||
      !message.signal ||
      state.bridgePc !== peerConnection
    ) return;
    try {
      if (message.signal.description) {
        await peerConnection.setRemoteDescription(message.signal.description);
        state.bridgeRemoteDescriptionReady = true;
        for (const candidate of state.bridgeCandidates.splice(0)) {
          await peerConnection.addIceCandidate(candidate);
        }
      } else if (message.signal.candidate) {
        if (state.bridgeRemoteDescriptionReady) {
          await peerConnection.addIceCandidate(message.signal.candidate);
        } else {
          state.bridgeCandidates.push(message.signal.candidate);
        }
      } else {
        state.bridgeFailure = "dots_audio_bridge_signal_invalid";
        state.reportBridgeFailure(state.bridgeFailure);
      }
    } catch {
      state.bridgeFailure = "dots_audio_bridge_signal_failed";
      state.reportBridgeFailure(state.bridgeFailure);
    }
  };
  window.addEventListener("message", state.bridgeSignalListener);
  peerConnection.addEventListener("connectionstatechange", () => {
    if (state.bridgePc !== peerConnection || state.bridgeClosing) return;
    if (peerConnection.connectionState === "failed" || peerConnection.connectionState === "closed") {
      state.bridgeFailure = `audio_bridge_${peerConnection.connectionState}`;
      state.reportBridgeFailure(state.bridgeFailure);
    }
  });
  try {
    const silentContext = new AudioContext();
    state.audioContexts ??= new Set();
    state.audioContexts.add(silentContext);
    await silentContext.resume?.();
    const destination = silentContext.createMediaStreamDestination();
    const oscillator = silentContext.createOscillator();
    const gain = silentContext.createGain();
    gain.gain.value = 0;
    oscillator.connect(gain);
    gain.connect(destination);
    oscillator.start();
    const silent = destination.stream.getAudioTracks()[0];
    state.tracks.add(silent);
    await state.bridgeSender.replaceTrack(silent);
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    window.postMessage({
      source: "ringcentral-voice-bridge-page",
      type: "signal",
      callId,
      signal: { description: peerConnection.localDescription.toJSON() },
    }, location.origin);
  } catch {
    return { ok: false, error: "dots_audio_bridge_offer_failed" };
  }

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (peerConnection.connectionState === "connected") return { ok: true };
    if (state.bridgeFailure) return { ok: false, error: "dots_audio_bridge_connection_failed" };
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { ok: false, error: "dots_audio_bridge_timeout" };
}

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (contexts.length === 0) {
    creatingOffscreen ??= chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["WEB_RTC"],
      justification: "Maintain the RingCentral WebPhone registration and its isolated audio context.",
    }).finally(() => {
      creatingOffscreen = undefined;
    });
    await creatingOffscreen;
  }
}

async function ensureDotsTab() {
  const tabs = await chrome.tabs.query({ url: [DOTS_URL_PATTERN] });
  if (tabs.length > 0) return;
  dotsTabCreation ??= chrome.tabs.create({ url: DOTS_PAGE_URL, active: false }).finally(() => {
    dotsTabCreation = undefined;
  });
  await dotsTabCreation;
}

function startBridge() {
  void ensureCallRecord();
  connectNativeHost();
  void refreshDotsAfterExtensionReload().catch((error) => {
    console.error("voice_bridge_dots_refresh_failed", error instanceof Error ? error.message : String(error));
  });
  void chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 }).catch((error) => {
    console.error("voice_bridge_alarm_create_failed", error instanceof Error ? error.message : String(error));
  });
  void maintainBridge();
}

function refreshDotsAfterExtensionReload() {
  if (refreshingDotsPromise) return refreshingDotsPromise;
  refreshingDotsPromise = (async () => {
    const stored = await chrome.storage.local.get(REFRESH_DOTS_AFTER_RELOAD_KEY);
    if (stored[REFRESH_DOTS_AFTER_RELOAD_KEY] !== true) return;
    await chrome.storage.local.remove(REFRESH_DOTS_AFTER_RELOAD_KEY);
    const tabs = await chrome.tabs.query({ url: [DOTS_URL_PATTERN] });
    await Promise.all(tabs
      .filter((tab) => typeof tab.id === "number")
      .map(async (tab) => {
        await chrome.tabs.reload(tab.id);
        const deadline = Date.now() + 25000;
        while (Date.now() < deadline) {
          try {
            const current = await chrome.tabs.get(tab.id);
            if (current.status === "complete" && !current.discarded) return;
          } catch {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      }));
  })().finally(() => {
    refreshingDotsPromise = undefined;
  });
  return refreshingDotsPromise;
}

async function handleNativeReload(port, request) {
  let response;
  try {
    response = await chrome.runtime.sendMessage({
      type: "VOICE_BRIDGE_CONTROL",
      target: "offscreen",
      request: { command: "status" },
    });
  } catch {
    response = undefined;
  }
  if (response?.status && response.status.callState !== "idle") {
    port.postMessage({
      id: request.id,
      result: { ok: false, error: "call_not_idle", status: response?.status },
    });
    return;
  }
  await chrome.storage.local.set({ [REFRESH_DOTS_AFTER_RELOAD_KEY]: true });
  port.postMessage({
    id: request.id,
    result: { ok: true, reloadScheduled: true, status: response.status },
  });
  setTimeout(() => chrome.runtime.reload(), 100);
}

function maintainBridge() {
  if (maintenancePromise) return maintenancePromise;
  maintenancePromise = (async () => {
    await ensureOffscreen();
    void ensureDotsTab().catch(() => {
      console.error("voice_bridge_dots_tab_open_failed");
    });
    const response = await chrome.runtime.sendMessage({
      type: "VOICE_BRIDGE_CONTROL",
      target: "offscreen",
      request: { command: "status" },
    });
    if (response?.status?.registration === "registered") {
      autoUnlockFailures = 0;
      autoUnlockRetryAt = 0;
      return;
    }
    if (
      response?.status?.callState !== "idle" &&
      response?.status?.callState !== "locked"
    ) return;
    if (Date.now() < autoUnlockRetryAt || bootstrapRequestId) return;
    if (!nativePort) connectNativeHost();
    if (!nativePort) return;
    bootstrapRequestId = crypto.randomUUID();
    nativePort.postMessage({
      type: "voice-bridge-bootstrap",
      id: bootstrapRequestId,
    });
  })().catch((error) => {
    console.error("voice_bridge_maintenance_failed", error instanceof Error ? error.message : String(error));
  }).finally(() => {
    maintenancePromise = undefined;
  });
  return maintenancePromise;
}

function scheduleAutoUnlockRetry() {
  autoUnlockFailures += 1;
  autoUnlockRetryAt = Date.now() + Math.min(300000, 30000 * (2 ** Math.min(autoUnlockFailures - 1, 4)));
}

async function handleBootstrapResult(port, message) {
  if (port !== nativePort || message.id !== bootstrapRequestId) return;
  bootstrapRequestId = undefined;
  const result = message.result;
  if (!result?.ok || !result.credentials || !result.config) {
    scheduleAutoUnlockRetry();
    console.error("voice_bridge_auto_unlock_credentials_unavailable", result?.error ?? "bootstrap_invalid");
    return;
  }
  try {
    await ensureOffscreen();
    const response = await chrome.runtime.sendMessage({
      type: "VOICE_BRIDGE_CONTROL",
      target: "offscreen",
      request: {
        command: "unlock",
        credentials: result.credentials,
        config: result.config,
      },
    });
    if (response?.ok && response.status?.registration === "registered") {
      autoUnlockFailures = 0;
      autoUnlockRetryAt = 0;
      return;
    }
    scheduleAutoUnlockRetry();
    console.error("voice_bridge_auto_unlock_failed", response?.error ?? "registration_failed");
  } catch (error) {
    scheduleAutoUnlockRetry();
    console.error("voice_bridge_auto_unlock_failed", error instanceof Error ? error.message : "control_failed");
  } finally {
    result.credentials = undefined;
    result.config = undefined;
  }
}

function scheduleNativeReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connectNativeHost();
  }, 5000);
}

function connectNativeHost() {
  if (nativePort) return;
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST);
    nativePort = port;
    port.onMessage.addListener((request) => {
      if (request?.command === "reload" && typeof request.id === "string") {
        void handleNativeReload(port, request).catch(() => {
          port.postMessage({ id: request.id, result: { ok: false, error: "reload_request_failed" } });
        });
        return;
      }
      if (request?.type === "voice-bridge-bootstrap-result") {
        void handleBootstrapResult(port, request);
        return;
      }
      if (!request || typeof request.id !== "string") return;
      void chrome.runtime.sendMessage({
        type: "VOICE_BRIDGE_CONTROL",
        target: "offscreen",
        request,
      }).then((result) => {
        port.postMessage({ id: request.id, result: result ?? { ok: false, error: "offscreen_unavailable" } });
      }).catch(() => {
        port.postMessage({ id: request.id, result: { ok: false, error: "offscreen_unavailable" } });
      });
    });
    port.onDisconnect.addListener(() => {
      const errorMessage = chrome.runtime.lastError?.message ?? "unknown native messaging disconnect";
      console.error("voice_bridge_native_host_disconnected", errorMessage);
      if (nativePort === port) nativePort = undefined;
      if (bootstrapRequestId) {
        bootstrapRequestId = undefined;
        scheduleAutoUnlockRetry();
      }
      scheduleNativeReconnect();
    });
  } catch {
    const errorMessage = chrome.runtime.lastError?.message ?? "unknown native messaging connect error";
    console.error("voice_bridge_native_host_connect_failed", errorMessage);
    nativePort = undefined;
    scheduleNativeReconnect();
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL(OFFSCREEN_URL)) return false;
  if (message?.type === "VOICE_BRIDGE_CALL_RECORD") {
    const record = sanitizeCallRecord(message.record);
    if (!record) return false;
    callRecordEpoch += 1;
    callRecord = record;
    void chrome.storage.local.set({ [CALL_RECORD_KEY]: record }).catch(() => {
      console.error("voice_bridge_call_record_write_failed");
    });
    return false;
  }
  if (message?.type !== "VOICE_BRIDGE_CALL_RECORD_GET") return false;
  void ensureCallRecord().then(() => {
    sendResponse(callRecord);
  }).catch(() => {
    sendResponse(null);
  });
  return true;
});

chrome.runtime.onStartup.addListener(startBridge);
chrome.runtime.onInstalled.addListener(startBridge);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM) {
    startBridge();
    connectNativeHost();
  }
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (
    message?.type === "VOICE_BRIDGE_SESSION" &&
    sender.url === chrome.runtime.getURL(OFFSCREEN_URL)
  ) {
    void chrome.storage.session.set({ unlocked: message.unlocked === true }).catch(() => {
      console.error("voice_bridge_session_marker_write_failed");
    });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    message?.type !== "VOICE_DOTS_CALL" ||
    sender.id !== chrome.runtime.id ||
    sender.url !== chrome.runtime.getURL(OFFSCREEN_URL) ||
    typeof message.callId !== "string" ||
    !["dial", "hangup"].includes(message.action)
  ) return false;
  void handleDotsCall(message).then(sendResponse).catch((error) => {
    sendResponse({
      ok: false,
      state: "error",
      error: error instanceof Error ? error.message : "dots_action_failed",
    });
  });
  return true;
});

async function handleDotsCall(message) {
  if (message.action === "dial") return startDotsCall(message.callId);
  return hangupDotsCall(message.callId, message.binding);
}

async function relayBridgeSignal(message, sender) {
  if (!isBridgeSignal(message.signal)) return { ok: false, error: "audio_bridge_signal_invalid" };
  const stored = await chrome.storage.session.get(DOTS_BINDING_KEY);
  const binding = stored[DOTS_BINDING_KEY];
  if (!binding || binding.callId !== message.callId) {
    return { ok: false, error: "audio_bridge_binding_missing" };
  }
  if (message.type === "VOICE_DOTS_SIGNAL") {
    if (
      sender.id !== chrome.runtime.id ||
      sender.tab?.id !== binding.tabId ||
      sender.documentId !== binding.documentId ||
      !sender.url?.startsWith("https://chatgpt.com/dots/")
    ) return { ok: false, error: "audio_bridge_sender_rejected" };
    const result = await chrome.runtime.sendMessage({
      type: "VOICE_BRIDGE_SIGNAL",
      callId: binding.callId,
      signal: message.signal,
    });
    return result ?? { ok: false, error: "offscreen_unavailable" };
  }
  if (
    sender.id !== chrome.runtime.id ||
    sender.url !== chrome.runtime.getURL(OFFSCREEN_URL)
  ) return { ok: false, error: "audio_bridge_sender_rejected" };
  const response = await chrome.tabs.sendMessage(binding.tabId, {
    type: "VOICE_DOTS_SIGNAL",
    callId: binding.callId,
    signal: message.signal,
  }, { documentId: binding.documentId });
  return response ?? { ok: false, error: "dots_content_script_unavailable" };
}

async function relayDotsBridgeState(message, sender) {
  const stored = await chrome.storage.session.get(DOTS_BINDING_KEY);
  const binding = stored[DOTS_BINDING_KEY];
  if (
    !binding ||
    binding.callId !== message.callId ||
    typeof message.reason !== "string" ||
    sender.id !== chrome.runtime.id ||
    sender.tab?.id !== binding.tabId ||
    sender.documentId !== binding.documentId ||
    !sender.url?.startsWith("https://chatgpt.com/dots/")
  ) return { ok: false, error: "audio_bridge_sender_rejected" };
  const response = await chrome.runtime.sendMessage({
    type: "VOICE_DOTS_BRIDGE_STATE",
    callId: binding.callId,
    reason: message.reason,
  });
  return response ?? { ok: false, error: "offscreen_unavailable" };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!["VOICE_DOTS_SIGNAL", "VOICE_BRIDGE_SIGNAL", "VOICE_DOTS_STATE"].includes(message?.type)) return false;
  const relay = message.type === "VOICE_DOTS_STATE"
    ? relayDotsBridgeState(message, sender)
    : relayBridgeSignal(message, sender);
  void relay.then(sendResponse).catch(() => {
    sendResponse({ ok: false, error: "audio_bridge_signal_relay_failed" });
  });
  return true;
});

async function startDotsCall(callId) {
  const stored = await chrome.storage.session.get(DOTS_BINDING_KEY);
  if (stored[DOTS_BINDING_KEY]) {
    return { ok: false, state: "busy", error: "dots_call_already_bound" };
  }
  const tabs = await chrome.tabs.query({ url: [DOTS_URL_PATTERN] });
  if (tabs.length !== 1 || typeof tabs[0]?.id !== "number") {
    return { ok: false, state: tabs.length === 0 ? "logged-out" : "ambiguous-tab", error: "dots_tab_not_unique" };
  }
  const tabId = tabs[0].id;
  const instrumentation = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: installDotsPeerTracking,
  });
  const candidates = instrumentation
    .filter((entry) => entry.result?.ready && entry.result?.startCallButtons === 1 && typeof entry.documentId === "string")
    .map((entry) => ({ documentId: entry.documentId, frameId: entry.frameId }));
  const buttonsFound = instrumentation.reduce((sum, entry) => sum + (entry.result?.startCallButtons ?? 0), 0);
  if (buttonsFound !== 1 || candidates.length !== 1) {
    return {
      ok: false,
      state: buttonsFound === 0 ? "button-missing" : "ambiguous-button",
      error: buttonsFound === 0 ? "start_call_button_missing" : "start_call_button_not_unique",
    };
  }
  const candidate = candidates[0];
  const binding = {
    callId,
    tabId,
    documentId: candidate.documentId,
    frameId: candidate.frameId,
    documentIds: [...new Set(instrumentation.map((entry) => entry.documentId).filter(Boolean))],
  };
  await chrome.storage.session.set({ [DOTS_BINDING_KEY]: binding });
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: (id) => {
        const state = window[Symbol.for("ringcentral.voiceBridge.m4")];
        if (state) {
          state.callId = id;
          state.lastCleanup = null;
        }
      },
      args: [callId],
    });
    const bridgeReady = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [candidate.documentId] },
      world: "MAIN",
      func: initializeDotsAudioBridge,
      args: [callId],
    });
    if (!bridgeReady[0]?.result?.ok) {
      const cleanupResult = await hangupDotsCall(callId, binding);
      return {
        ok: false,
        state: "audio-bridge-failed",
        error: bridgeReady[0]?.result?.error ?? "dots_audio_bridge_failed",
        ...(cleanupResult.ok ? {} : { binding }),
        cleanup: cleanupResult.cleanup,
      };
    }
    const clicked = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [candidate.documentId] },
      world: "MAIN",
      func: clickDotsCallButton,
      args: ["Start call"],
    });
    if (clicked[0]?.result?.clicked) {
      return {
        ok: true,
        state: "dialing",
        binding,
        cleanup: { peerConnections: 0, peerConnectionsNotClosed: 0, liveTracks: 0 },
      };
    }
    const cleanupResult = await hangupDotsCall(callId, binding);
    return {
      ok: false,
      state: "button-missing",
      error: "start_call_click_failed",
      ...(cleanupResult.ok ? {} : { binding }),
      cleanup: cleanupResult.cleanup,
    };
  } catch {
    const cleanupResult = await hangupDotsCall(callId, binding);
    return {
      ok: false,
      state: "error",
      error: "start_call_injection_failed",
      ...(cleanupResult.ok ? {} : { binding }),
      cleanup: cleanupResult.cleanup,
    };
  }
}

async function hangupDotsCall(callId, suppliedBinding) {
  const stored = await chrome.storage.session.get(DOTS_BINDING_KEY);
  const binding = stored[DOTS_BINDING_KEY];
  if (
    !binding ||
    binding.callId !== callId ||
    suppliedBinding?.callId !== binding.callId ||
    suppliedBinding?.tabId !== binding.tabId ||
    suppliedBinding?.documentId !== binding.documentId
  ) {
    return { ok: false, state: "cleanup-unverified", error: "dots_call_binding_mismatch" };
  }
  let tab;
  try {
    tab = await chrome.tabs.get(binding.tabId);
  } catch {
    return { ok: false, state: "cleanup-unverified", error: "dots_tab_closed" };
  }
  if (typeof tab.url !== "string" || !tab.url.startsWith("https://chatgpt.com/dots/")) {
    return { ok: false, state: "cleanup-unverified", error: "dots_tab_url_changed" };
  }
  const documentCheck = await chrome.scripting.executeScript({
    target: { tabId: binding.tabId, documentIds: [binding.documentId] },
    world: "MAIN",
    func: (callId) => window[Symbol.for("ringcentral.voiceBridge.m4")]?.callId === callId,
    args: [callId],
  });
  if (documentCheck[0]?.result !== true) {
    return { ok: false, state: "cleanup-unverified", error: "dots_document_changed" };
  }

  let hangupClicked = false;
  let hangupCount = 0;
  const found = await chrome.scripting.executeScript({
    target: { tabId: binding.tabId, documentIds: binding.documentIds },
    world: "MAIN",
    func: () => {
      const roots = [document];
      let count = 0;
      while (roots.length > 0) {
        const root = roots.pop();
        count += [...root.querySelectorAll('button[aria-label="Hang up"]')].length;
        for (const element of root.querySelectorAll("*")) {
          if (element.shadowRoot) roots.push(element.shadowRoot);
        }
      }
      return count;
    },
  });
  hangupCount = found.reduce((sum, entry) => sum + (entry.result ?? 0), 0);
  if (hangupCount === 1) {
    const target = found.find((entry) => entry.result === 1 && typeof entry.documentId === "string");
    if (target) {
      const clicked = await chrome.scripting.executeScript({
        target: { tabId: binding.tabId, documentIds: [target.documentId] },
        world: "MAIN",
        func: clickDotsCallButton,
        args: ["Hang up"],
      });
      hangupClicked = clicked[0]?.result?.clicked === true;
    }
  }

  const cleanupResults = await chrome.scripting.executeScript({
    target: { tabId: binding.tabId, documentIds: binding.documentIds },
    world: "MAIN",
    func: closeDotsPeerConnections,
    args: [callId],
  });
  const cleanup = cleanupResults.reduce((total, entry) => {
    const result = entry.result;
    if (!result || result.error || result.tracked === false) {
      total.errors += 1;
      return total;
    }
    total.peerConnections += result.peerConnections;
    total.peerConnectionsNotClosed += result.peerConnectionsNotClosed;
    total.liveTracks += result.liveTracks;
    return total;
  }, { peerConnections: 0, peerConnectionsNotClosed: 0, liveTracks: 0, errors: 0 });
  if (cleanupResults.length !== binding.documentIds.length) {
    cleanup.errors += Math.max(1, Math.abs(binding.documentIds.length - cleanupResults.length));
  }
  const verified = cleanup.errors === 0 &&
    cleanup.peerConnectionsNotClosed === 0 &&
    cleanup.liveTracks === 0;
  const result = {
    ok: verified,
    state: verified ? "idle" : "cleanup-unverified",
    hangupClicked,
    hangupButtonsFound: hangupCount,
    cleanup,
    error: verified ? null : "dots_cleanup_not_verified",
  };
  await chrome.storage.session.set({ [DOTS_CLEANUP_KEY]: result });
  if (verified) await chrome.storage.session.remove(DOTS_BINDING_KEY);
  return result;
}

async function phonePopupState() {
  try {
    const response = await chrome.runtime.sendMessage({
      type: "VOICE_BRIDGE_CONTROL",
      target: "offscreen",
      request: { command: "status" },
    });
    const status = response?.status;
    if (status?.registration === "registered") return "registered";
    if (status?.callState === "registering") return "registering";
    if (status?.lastError) return "error";
  } catch {
    // The popup can open before the phone document is ready.
  }
  return "unregistered";
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id || sender?.url !== chrome.runtime.getURL("popup.html")) return false;
  if (message?.type === "POPUP_STATUS") {
    void phonePopupState().then(async (phone) => {
      const chat = await chatPopupStatus();
      sendResponse({
        phone: { state: phone },
        chat: { enabled: chat.enabled, state: chat.state },
        dots: chat.dots,
      });
    }).catch(() => sendResponse(null));
    return true;
  }
  if (message?.type === "POPUP_SET_CHAT_ENABLED" && typeof message.enabled === "boolean") {
    void setChatEnabled(message.enabled).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "POPUP_DEBUG" && (message.action === "sync-queue" || message.action === "queue-status")) {
    const run = message.action === "sync-queue" ? refreshDotsQueue : readDotsQueue;
    void run().then(sendResponse).catch(() => sendResponse({ ok: false, error: "debug-failed" }));
    return true;
  }
  if (message?.type === "POPUP_DEBUG" && typeof message.action === "string") {
    void handlePopupDebug(message).then(async (result) => {
      if (message.action === "send-greeting" && result?.ok) {
        const refreshed = await refreshDotsQueue().catch(() => null);
        if (Array.isArray(refreshed?.queue)) result.queue = refreshed.queue;
      }
      sendResponse(result);
    }).catch((error) => {
      const text = error instanceof Error ? error.message : String(error);
      const noReceiver = text.includes("Receiving end does not exist");
      sendResponse({ ok: false, error: noReceiver ? "content-script-unavailable-refresh-tab" : "debug-failed" });
    });
    return true;
  }
  return false;
});

function startChatDots() {
  let chatPort = null;
  if (chrome.runtime?.getURL?.("offscreen.html") !== "chrome-extension://test/offscreen.html") {
    try {
      chatPort = chrome.runtime.connectNative("com.ringcentral.chat_bridge");
      chatPort.onDisconnect.addListener(() => {});
      chatPort.postMessage({ requestId: "boot", type: "trace", code: "sw-start" });
    } catch {
      // The chat host is separate from the voice host. A missing host must not affect registration.
    }
  }
  try {
    startChatDotsSync();
  } catch {
    // Voice tests evaluate this file without a module loader. Chat must not block registration.
  }
}

startBridge();
startChatDots();
