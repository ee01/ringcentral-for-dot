import WebPhone from "ringcentral-web-phone";
import RequestMessage from "ringcentral-web-phone/sip-message/outbound/request";
import { branch, fakeDomain } from "ringcentral-web-phone/utils";
import { isOwnerCaller } from "../src/admission.mjs";
import { createBridgeAudio } from "../src/bridge-audio.mjs";
import { sessionExpiresSeconds, sessionRefreshDelayMs, sipStatusCode } from "../src/session-refresh.mjs";

const SERVER_URL = "https://platform.ringcentral.com";
const TOKEN_URL = `${SERVER_URL}/restapi/oauth/token`;
const PROVISION_URL = `${SERVER_URL}/restapi/v1.0/client-info/sip-provision`;
const state = {
  unlocked: false,
  registered: false,
  callState: "idle",
  dotsState: "unknown",
  dotsCleanup: null,
  ringcentralCleanup: null,
  lastError: null,
};
let webPhone;
let activeCall;
let silentContext;
let silentTrack;
let ownerConfig;
let sipInfoMemory;
let retryTimer;
let activeCallId;
let audioBridge;
let sessionRefreshTimer;
let peerWatchTimer;
let refreshInFlight = false;
let endingCallId;
let callEndReason = "remote_bye";
let pendingAudioBridgeCandidates = [];
const mediaCleanupPromises = new WeakMap();
const callBridgeIds = new WeakMap();

function publicStatus() {
  const lifecycle = state.callState === "registering"
    ? "Registering"
    : state.registered
      ? state.callState === "in_call" ? "TestCall" : "Ready"
      : "Locked";
  return {
    unlocked: state.unlocked,
    offscreen: true,
    registration: state.registered ? "registered" : "not_registered",
    state: lifecycle,
    dots: state.dotsState,
    audioBridge: audioBridge?.peerConnection.connectionState ?? "idle",
    dotsCleanup: state.dotsCleanup,
    ringcentralCleanup: state.ringcentralCleanup,
    callState: state.callState,
    lastError: state.lastError,
    lastCallEnd: state.lastCallEnd ?? null,
    lastRefreshCode: state.callRecord?.refreshCode ?? null,
    refreshCount: state.callRecord?.refreshCount ?? 0,
  };
}

function rememberCall(patch) {
  state.callRecord = {
    phase: "ended",
    end: null,
    refreshCode: null,
    refreshCount: 0,
    sessionExpires: null,
    startedAt: null,
    endedAt: null,
    ...state.callRecord,
    ...patch,
  };
  void chrome.runtime.sendMessage({
    type: "VOICE_BRIDGE_CALL_RECORD",
    record: state.callRecord,
  }).catch(() => {});
}

void chrome.runtime.sendMessage({ type: "VOICE_BRIDGE_CALL_RECORD_GET" }).then((record) => {
  if (activeCall || state.callState === "in_call" || !record || typeof record !== "object") return;
  if (record.phase === "in_call") {
    state.lastCallEnd = "offscreen_restarted";
    rememberCall({ ...record, phase: "ended", end: "offscreen_restarted", endedAt: Date.now() });
    return;
  }
  state.callRecord = record;
  if (typeof record.end === "string") state.lastCallEnd = record.end;
}).catch(() => {});

function setError(category) {
  state.lastError = category;
}

const BRIDGE_FAILURE_REASONS = new Set([
  "audio_bridge_track_timeout",
  "audio_bridge_failed",
  "audio_bridge_closed",
  "audio_bridge_tap_failed",
  "dots_audio_track_replace_failed",
  "dots_audio_bridge_signal_invalid",
  "dots_audio_bridge_signal_failed",
  "ringcentral_audio_track_replace_failed",
  "ringcentral_audio_sender_missing",
  "ringcentral_peer_failed",
  "ringcentral_peer_disconnected",
  "session_gone",
]);

function bridgeFailureReason(reason) {
  return BRIDGE_FAILURE_REASONS.has(reason) ? reason : "dots_audio_bridge_failed";
}

function makeSilentTrack() {
  if (!silentContext) {
    silentContext = new AudioContext();
    const destination = silentContext.createMediaStreamDestination();
    const oscillator = silentContext.createOscillator();
    const gain = silentContext.createGain();
    gain.gain.value = 0;
    oscillator.connect(gain).connect(destination);
    oscillator.start();
    silentTrack = destination.stream.getAudioTracks()[0];
  }
  return silentTrack.clone();
}

function preventPhysicalAudio() {
  const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  const originalCreateElement = document.createElement.bind(document);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (constraints?.audio) return new MediaStream([makeSilentTrack()]);
    throw new Error("video_capture_disabled");
  };
  document.createElement = (name, options) => {
    const element = originalCreateElement(name, options);
    if (String(name).toLowerCase() === "audio") element.muted = true;
    return element;
  };
  return () => {
    navigator.mediaDevices.getUserMedia = originalGetUserMedia;
    document.createElement = originalCreateElement;
  };
}

async function getSipInfo(credentials) {
  const basic = btoa(`${credentials.clientId}:${credentials.clientSecret}`);
  const tokenResponse = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: credentials.jwt,
    }),
    redirect: "error",
  });
  if (!tokenResponse.ok) throw new Error("oauth_rejected");
  const token = await tokenResponse.json();
  if (typeof token.access_token !== "string" || !token.access_token) {
    throw new Error("oauth_response_invalid");
  }
  const response = await fetch(PROVISION_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ sipInfo: [{ transport: "WSS" }] }),
    redirect: "error",
  });
  if (!response.ok) throw new Error("sip_provision_rejected");
  const provision = await response.json();
  const sipInfo = provision?.sipInfo?.[0];
  if (!sipInfo || typeof sipInfo.username !== "string" || typeof sipInfo.password !== "string") {
    throw new Error("sip_provision_invalid");
  }
  return sipInfo;
}

function onInboundCall(session, config) {
  const caller = session.remoteNumber;
  if (!isOwnerCaller(caller, config)) {
    state.callState = "screened";
    void session.decline().then(() => {
      if (state.callState === "screened") state.callState = "idle";
    }).catch(() => {
      setError("decline_failed");
    });
    return;
  }
  if (activeCall) {
    state.callState = "busy";
    void session.decline().catch(() => setError("decline_failed"));
    return;
  }
  activeCall = session;
  const callId = crypto.randomUUID();
  state.lastError = null;
  activeCallId = callId;
  pendingAudioBridgeCandidates = [];
  callBridgeIds.set(session, callId);
  state.dotsState = "dialing";
  state.dotsCleanup = null;
  state.callState = "connecting";
  void (async () => {
    const dial = await chrome.runtime.sendMessage({
      type: "VOICE_DOTS_CALL",
      action: "dial",
      callId,
    });
    if (!dial?.ok || dial.state !== "dialing" || !dial.binding) {
      state.dotsState = dial?.state ?? "button-missing";
      state.dotsCleanup = dial?.cleanup ?? null;
      setError(dial?.error ?? "dots_dial_failed");
      if (dial?.binding) {
        dotsBinding = dial.binding;
        await finishDotsCall(callId);
      }
      await session.decline();
      state.ringcentralCleanup = await stopCallMedia(session);
      activeCall = undefined;
      activeCallId = undefined;
      state.callState = "idle";
      return;
    }
    dotsBinding = dial.binding;
    state.dotsState = "dialing";
    const sessionExpires = session.sipMessage?.getHeader?.("Session-Expires");
    session.once("disposed", () => {
      state.lastCallEnd = callEndReason;
      rememberCall({ phase: "ended", end: callEndReason, endedAt: Date.now() });
      stopCallGuards();
      if (activeCall === session) activeCall = undefined;
      void finishDotsCall(callId).finally(() => {
        void stopCallMedia(session).then((cleanup) => {
          state.ringcentralCleanup = cleanup;
        });
        if (activeCallId === callId) activeCallId = undefined;
        state.callState = "idle";
      });
    });
    await session.answer();
    state.callState = "in_call";
    rememberCall({
      phase: "in_call",
      end: null,
      refreshCode: null,
      refreshCount: 0,
      sessionExpires: sessionExpiresSeconds(sessionExpires),
      startedAt: Date.now(),
      endedAt: null,
    });
    startCallGuards(session, callId, sessionExpires);
    await replaceCallerTrackWithBridge(session, callId);
  })().catch(() => {
    setError("answer_failed");
    void (async () => {
      try {
        if (session.state === "ringing") await session.decline();
        else await session.hangup();
      } catch {
        setError("answer_cleanup_hangup_failed");
      }
      await finishDotsCall(callId);
      state.ringcentralCleanup = await stopCallMedia(session);
      if (activeCall === session) activeCall = undefined;
      if (activeCallId === callId) activeCallId = undefined;
      state.callState = "idle";
    })();
  });
}

function sendAudioBridgeSignal(callId, signal) {
  if (audioBridge?.callId !== callId || audioBridge.closing) return;
  void chrome.runtime.sendMessage({
    type: "VOICE_BRIDGE_SIGNAL",
    callId,
    signal,
  }).then((result) => {
    if (!result?.ok) setError(result?.error ?? "audio_bridge_signal_failed");
  }).catch(() => setError("audio_bridge_signal_failed"));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    message?.type === "VOICE_DOTS_BRIDGE_STATE" &&
    sender.id === chrome.runtime.id &&
    sender.url === chrome.runtime.getURL("service-worker.js")
  ) {
    void failAudioBridgeCall(message.callId, message.reason).then(() => {
      sendResponse({ ok: true });
    }).catch(() => {
      sendResponse({ ok: false, error: "audio_bridge_cleanup_failed" });
    });
    return true;
  }
  if (
    message?.type !== "VOICE_BRIDGE_SIGNAL" ||
    sender.id !== chrome.runtime.id ||
    sender.url !== chrome.runtime.getURL("service-worker.js")
  ) return false;
  void handleAudioBridgeSignal(message).then(sendResponse).catch(() => {
    sendResponse({ ok: false, error: "audio_bridge_signal_failed" });
  });
  return true;
});

function stopCallGuards() {
  clearInterval(sessionRefreshTimer);
  clearInterval(peerWatchTimer);
  sessionRefreshTimer = undefined;
  peerWatchTimer = undefined;
}

function startCallGuards(session, callId, sessionExpires) {
  stopCallGuards();
  callEndReason = "remote_bye";
  let expiresHeader = typeof sessionExpires === "string" ? sessionExpires : "";
  const armRefresh = () => {
    clearInterval(sessionRefreshTimer);
    sessionRefreshTimer = setInterval(() => {
      void refreshCallSession(session, callId, (nextHeader) => {
        if (activeCall !== session || activeCallId !== callId || !nextHeader || nextHeader === expiresHeader) return;
        expiresHeader = nextHeader;
        rememberCall({ sessionExpires: sessionExpiresSeconds(nextHeader) });
        armRefresh();
      });
    }, sessionRefreshDelayMs(expiresHeader || undefined));
  };
  armRefresh();
  const peerConnection = session.rtcPeerConnection;
  if (!peerConnection) return;
  let disconnectedAt = 0;
  peerWatchTimer = setInterval(() => {
    if (activeCall !== session || activeCallId !== callId) {
      stopCallGuards();
      return;
    }
    const connection = peerConnection.connectionState;
    if (connection === "failed") {
      void failAudioBridgeCall(callId, "ringcentral_peer_failed");
      return;
    }
    if (connection === "disconnected") {
      disconnectedAt ||= Date.now();
      if (Date.now() - disconnectedAt > 15000) void failAudioBridgeCall(callId, "ringcentral_peer_disconnected");
    } else disconnectedAt = 0;
  }, 1000);
}

async function refreshCallSession(session, callId, onGranted) {
  if (
    refreshInFlight ||
    endingCallId === callId ||
    activeCall !== session ||
    activeCallId !== callId ||
    session.state !== "answered"
  ) return;
  const remote = session.remotePeer;
  const local = session.localPeer;
  const domain = session.webPhone?.sipInfo?.domain;
  if (!remote || !local || !session.callId || !domain || !session.webPhone?.sipClient) return;
  refreshInFlight = true;
  try {
    const response = await Promise.race([
      session.webPhone.sipClient.request(new RequestMessage(
        `UPDATE sip:${domain} SIP/2.0`,
        {
          "Call-Id": session.callId,
          From: local,
          To: remote,
          Via: `SIP/2.0/WSS ${fakeDomain};branch=${branch()}`,
          Supported: "timer",
          "Session-Expires": "1800;refresher=uac",
          "Min-SE": "90",
        },
      )),
      new Promise((resolve) => setTimeout(() => resolve(undefined), 8000)),
    ]);
    const code = sipStatusCode(response?.subject);
    rememberCall({
      refreshCode: code,
      refreshCount: (state.callRecord?.refreshCount ?? 0) + 1,
    });
    if (code === 481 || code === 408) {
      await failAudioBridgeCall(callId, "session_gone");
      return;
    }
    if (code === 422) {
      const minSe = response?.getHeader?.("Min-SE");
      const seconds = sessionExpiresSeconds(minSe);
      if (seconds) onGranted?.(`${seconds};refresher=uac`);
      return;
    }
    if (code === 200) {
      const granted = response?.getHeader?.("Session-Expires");
      if (typeof granted === "string") onGranted?.(granted);
    }
  } catch {
    rememberCall({
      refreshCode: 0,
      refreshCount: (state.callRecord?.refreshCount ?? 0) + 1,
    });
  } finally {
    refreshInFlight = false;
  }
}

async function failAudioBridgeCall(callId, reason = "dots_audio_bridge_failed") {
  if (!activeCall || activeCallId !== callId || endingCallId === callId) return;
  endingCallId = callId;
  callEndReason = reason;
  state.lastCallEnd = reason;
  rememberCall({ phase: "ended", end: reason, endedAt: Date.now() });
  stopCallGuards();
  setError(bridgeFailureReason(reason));
  state.dotsState = "audio-bridge-failed";
  const session = activeCall;
  try {
    if (session.state === "ringing") await session.decline();
    else await session.hangup();
  } catch {
    setError("audio_bridge_hangup_failed");
  }
  await finishDotsCall(callId);
  state.ringcentralCleanup = await stopCallMedia(session);
  if (activeCall === session) activeCall = undefined;
  if (activeCallId === callId) activeCallId = undefined;
  if (endingCallId === callId) endingCallId = undefined;
  state.callState = "idle";
}

async function handleAudioBridgeSignal(message) {
  if (
    !message ||
    message.callId !== activeCallId ||
    !activeCall ||
    audioBridge?.closing ||
    !message.signal ||
    typeof message.signal !== "object"
  ) return { ok: false, error: "audio_bridge_call_mismatch" };
  const { callId, signal } = message;
  if (!audioBridge) {
    if (signal.candidate) {
      pendingAudioBridgeCandidates.push(signal.candidate);
      return { ok: true };
    }
    if (!signal.description || signal.description.type !== "offer") {
      return { ok: false, error: "audio_bridge_offer_required" };
    }
    const peerConnection = new RTCPeerConnection();
    const audio = createBridgeAudio();
    audioBridge = {
      callId,
      peerConnection,
      sender: undefined,
      tracks: new Set([audio.uplinkTrack, audio.downlinkTrack]),
      candidates: pendingAudioBridgeCandidates,
      remoteDescriptionReady: false,
      audioContexts: [audio.context],
      audio,
    };
    pendingAudioBridgeCandidates = [];
    peerConnection.addEventListener("icecandidate", (event) => {
      if (event.candidate) sendAudioBridgeSignal(callId, { candidate: event.candidate.toJSON() });
    });
    peerConnection.addEventListener("track", (event) => {
      if (event.track.kind !== "audio" || audioBridge?.callId !== callId || audioBridge.audio !== audio) return;
      audioBridge.tracks.add(event.track);
      try {
        audio.connectDownlink(event.track);
      } catch {
        void failAudioBridgeCall(callId, "audio_bridge_tap_failed");
        return;
      }
      if (activeCall && activeCallId === callId) {
        void replaceCallSenderWithTrack(activeCall, audio.downlinkTrack, callId);
      }
    });
    peerConnection.addEventListener("connectionstatechange", () => {
      if (peerConnection.connectionState === "failed") void failAudioBridgeCall(callId, "audio_bridge_failed");
    });
  }
  if (audioBridge.callId !== callId) return { ok: false, error: "audio_bridge_call_mismatch" };
  const peerConnection = audioBridge.peerConnection;
  try {
    if (signal.description) {
      if (signal.description.type !== "offer" || peerConnection.remoteDescription) {
        return { ok: false, error: "audio_bridge_description_invalid" };
      }
      await peerConnection.setRemoteDescription(signal.description);
      audioBridge.remoteDescriptionReady = true;
      const transceiver = peerConnection.getTransceivers().find((item) => item.receiver?.track?.kind === "audio")
        ?? peerConnection.addTransceiver("audio", { direction: "sendrecv" });
      transceiver.direction = "sendrecv";
      await transceiver.sender.replaceTrack(audioBridge.audio.uplinkTrack);
      audioBridge.sender = transceiver.sender;
      for (const candidate of audioBridge.candidates.splice(0)) {
        await peerConnection.addIceCandidate(candidate);
      }
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      sendAudioBridgeSignal(callId, { description: peerConnection.localDescription.toJSON() });
    } else if (signal.candidate) {
      if (audioBridge.remoteDescriptionReady) await peerConnection.addIceCandidate(signal.candidate);
      else audioBridge.candidates.push(signal.candidate);
    } else {
      return { ok: false, error: "audio_bridge_signal_invalid" };
    }
    return { ok: true };
  } catch {
    setError("audio_bridge_negotiation_failed");
    return { ok: false, error: state.lastError };
  }
}

async function replaceCallerTrackWithBridge(session, callId) {
  const peerConnection = session.rtcPeerConnection;
  if (!peerConnection || !audioBridge?.sender || !audioBridge.audio || audioBridge.callId !== callId) {
    throw new Error("audio_bridge_not_ready");
  }
  const deadline = Date.now() + 5000;
  let receiver;
  while (Date.now() < deadline) {
    receiver = peerConnection.getReceivers().find((item) => item.track?.kind === "audio");
    if (receiver?.track) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!receiver?.track) throw new Error("ringcentral_remote_audio_missing");
  audioBridge.audio.connectUplink(receiver.track);
  audioBridge.tracks.add(receiver.track);
  if (audioBridge.sender.track !== audioBridge.audio.uplinkTrack) {
    await audioBridge.sender.replaceTrack(audioBridge.audio.uplinkTrack);
  }
}

async function replaceCallSenderWithTrack(session, track, callId) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!activeCall || activeCallId !== callId || track.readyState !== "live") return;
    const sender = session.rtcPeerConnection?.getSenders().find((item) => item.track?.kind === "audio");
    if (sender) {
      try {
        await sender.replaceTrack(track);
        return;
      } catch {
        void failAudioBridgeCall(callId, "ringcentral_audio_track_replace_failed");
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  void failAudioBridgeCall(callId, "ringcentral_audio_sender_missing");
}

let dotsBinding;
let dotsCleanupPromise;

function finishDotsCall(callId) {
  if (audioBridge?.callId === callId) audioBridge.closing = true;
  if (dotsCleanupPromise) return dotsCleanupPromise;
  if (!dotsBinding || dotsBinding.callId !== callId) {
    state.dotsState = "cleanup-unverified";
    state.dotsCleanup = {
      peerConnections: 0,
      peerConnectionsNotClosed: 0,
      liveTracks: 0,
      errors: 1,
    };
    setError("dots_call_binding_missing");
    return Promise.resolve(state.dotsCleanup);
  }
  dotsCleanupPromise = chrome.runtime.sendMessage({
    type: "VOICE_DOTS_CALL",
    action: "hangup",
    callId,
    binding: dotsBinding,
  }).then((result) => {
    state.dotsCleanup = result?.cleanup ?? null;
    state.dotsState = result?.state ?? "cleanup-unverified";
    if (!result?.ok) setError(result?.error ?? "dots_cleanup_failed");
    if (result?.ok) dotsBinding = undefined;
    return result;
  }).catch(() => {
    state.dotsState = "cleanup-unverified";
    setError("dots_cleanup_failed");
    return { ok: false, state: state.dotsState, error: state.lastError };
  }).finally(() => {
    dotsCleanupPromise = undefined;
  });
  return dotsCleanupPromise;
}

async function stopCallMedia(session) {
  const pending = mediaCleanupPromises.get(session);
  if (pending) return pending;
  const cleanup = closeCallMedia(session);
  mediaCleanupPromises.set(session, cleanup);
  return cleanup;
}

async function closeCallMedia(session) {
  const peerConnection = session.rtcPeerConnection;
  const tracks = new Set(session.mediaStream?.getTracks() ?? []);
  for (const sender of peerConnection?.getSenders() ?? []) {
    if (sender.track) tracks.add(sender.track);
  }
  for (const receiver of peerConnection?.getReceivers() ?? []) {
    if (receiver.track) tracks.add(receiver.track);
  }
  const bridge = audioBridge?.callId === callBridgeIds.get(session) ? audioBridge : undefined;
  stopCallGuards();
  bridge?.audio?.stop?.();
  for (const context of bridge?.audioContexts ?? []) {
    try {
      await context.close();
    } catch {
      // The context may already be closed with the call.
    }
  }
  for (const track of bridge?.tracks ?? []) tracks.add(track);
  for (const sender of bridge?.peerConnection.getSenders() ?? []) {
    if (sender.track) tracks.add(sender.track);
  }
  for (const receiver of bridge?.peerConnection.getReceivers() ?? []) {
    if (receiver.track) tracks.add(receiver.track);
  }
  for (const track of tracks) track.stop();
  if (peerConnection && peerConnection.connectionState !== "closed") peerConnection.close();
  if (bridge && bridge.peerConnection.connectionState !== "closed") bridge.peerConnection.close();
  if (session.audioElement) {
    session.audioElement.pause();
    session.audioElement.srcObject = null;
  }
  const deadline = Date.now() + 2000;
  while (
    Date.now() < deadline &&
    ((peerConnection && peerConnection.connectionState !== "closed") ||
      (bridge && bridge.peerConnection.connectionState !== "closed") ||
      [...tracks].some((track) => track.readyState === "live"))
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const cleanup = {
    peerConnections: Number(Boolean(peerConnection)) + Number(Boolean(bridge)),
    peerConnectionsNotClosed:
      Number(Boolean(peerConnection && peerConnection.connectionState !== "closed")) +
      Number(Boolean(bridge && bridge.peerConnection.connectionState !== "closed")),
    liveTracks: [...tracks].filter((track) => track.readyState === "live").length,
  };
  if (bridge && audioBridge === bridge) audioBridge = undefined;
  return cleanup;
}

function recoverRegistration(phone) {
  if (webPhone !== phone || retryTimer) return;
  state.registered = false;
  state.callState = "registering";
  setError("registration_disconnected");
  callEndReason = "registration_disconnected";
  state.lastCallEnd = "registration_disconnected";
  rememberCall({ phase: "ended", end: "registration_disconnected", endedAt: Date.now() });
  stopCallGuards();
  if (activeCall) {
    const call = activeCall;
    if (dotsBinding) void finishDotsCall(dotsBinding.callId);
    void stopCallMedia(call).then((cleanup) => {
      state.ringcentralCleanup = cleanup;
    });
    activeCall = undefined;
    activeCallId = undefined;
  }
  webPhone = undefined;
  if (!state.unlocked || !sipInfoMemory || !ownerConfig) {
    state.callState = "locked";
    return;
  }
  retryTimer = setTimeout(async () => {
    retryTimer = undefined;
    try {
      await registerWebPhone();
    } catch {
      setError("registration_failed");
      recoverRegistration(webPhone);
    }
  }, 5000);
}

async function registerWebPhone() {
  const phone = new WebPhone({ sipInfo: sipInfoMemory });
  webPhone = phone;
  phone.on("inboundCall", (session) => onInboundCall(session, ownerConfig));
  const sipClient = phone.sipClient;
  const register = sipClient.register.bind(sipClient);
  let registrationReady = false;
  sipClient.register = async (expires) => {
    try {
      return await register(expires);
    } catch (error) {
      if (!registrationReady) throw error;
      recoverRegistration(phone);
      return undefined;
    }
  };
  await phone.start();
  registrationReady = true;
  if (webPhone !== phone) return;
  state.registered = true;
  state.callState = "idle";
  setError(null);
  const socket = sipClient.wsc;
  socket.addEventListener("close", () => recoverRegistration(phone), { once: true });
  socket.addEventListener("error", () => recoverRegistration(phone), { once: true });
  if (socket.readyState === WebSocket.CLOSED) recoverRegistration(phone);
}

async function unlock(credentials, config) {
  if (state.registered) return { ok: true, status: publicStatus() };
  if (
    !credentials ||
    typeof credentials.clientId !== "string" ||
    typeof credentials.clientSecret !== "string" ||
    typeof credentials.jwt !== "string" ||
    !config ||
    typeof config.ownerExtension !== "string" ||
    typeof config.ownerNumber !== "string"
  ) return { ok: false, error: "credentials_or_config_invalid" };

  state.callState = "registering";
  state.lastError = null;
  let restoreAudio;
  try {
    restoreAudio = preventPhysicalAudio();
    sipInfoMemory = await getSipInfo(credentials);
    ownerConfig = config;
    state.unlocked = true;
    await registerWebPhone();
    state.unlocked = true;
    state.registered = true;
    state.callState = "idle";
    chrome.runtime.sendMessage({ type: "VOICE_BRIDGE_SESSION", unlocked: true });
    return { ok: true, status: publicStatus() };
  } catch (error) {
    state.unlocked = false;
    state.registered = false;
    state.callState = "locked";
    sipInfoMemory = undefined;
    ownerConfig = undefined;
    const safeErrors = new Set([
      "oauth_rejected",
      "oauth_response_invalid",
      "sip_provision_rejected",
      "sip_provision_invalid",
    ]);
    setError(error instanceof Error && safeErrors.has(error.message) ? error.message : "registration_failed");
    try {
      await webPhone?.dispose();
    } catch {
      setError("registration_cleanup_failed");
    }
    webPhone = undefined;
    restoreAudio?.();
    return { ok: false, error: state.lastError, status: publicStatus() };
  }
}

async function handleControl(message) {
  if (message.command === "status") return { ok: true, status: publicStatus() };
  if (message.command === "unlock") return unlock(message.credentials, message.config);
  if (message.command === "hangup") {
    let dotsResult;
    if (activeCall) {
      const call = activeCall;
      callEndReason = "local_hangup";
      state.lastCallEnd = "local_hangup";
      rememberCall({ phase: "ended", end: "local_hangup", endedAt: Date.now() });
      try {
        await call.hangup();
      } catch {
        setError("hangup_failed");
        return { ok: false, error: state.lastError, status: publicStatus() };
      }
      if (dotsBinding) dotsResult = await finishDotsCall(dotsBinding.callId);
      state.ringcentralCleanup = await stopCallMedia(call);
      activeCall = undefined;
      state.callState = "idle";
    } else if (dotsBinding) {
      dotsResult = await finishDotsCall(dotsBinding.callId);
    }
    if (dotsResult && !dotsResult.ok) {
      return {
        ok: false,
        error: dotsResult.error ?? "dots_cleanup_unverified",
        status: publicStatus(),
      };
    }
    return { ok: true, status: publicStatus() };
  }
  return { ok: false, error: "unsupported_command" };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    message?.type !== "VOICE_BRIDGE_CONTROL" ||
    message?.target !== "offscreen" ||
    sender.id !== chrome.runtime.id ||
    sender.url !== chrome.runtime.getURL("service-worker.js")
  ) return false;
  void handleControl(message.request).then(sendResponse).catch(() => {
    sendResponse({ ok: false, error: "control_failed", status: publicStatus() });
  });
  return true;
});
