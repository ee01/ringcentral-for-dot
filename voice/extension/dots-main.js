(() => {
  const key = Symbol.for("ringcentral.voiceBridge.m4");
  if (window[key]) return;

  const state = {
    callId: null,
    pcs: new Set(),
    tracks: new Set(),
    lastCleanup: null,
    bridgePc: undefined,
    bridgeSender: undefined,
    bridgeInboundTrack: undefined,
    bridgeActive: false,
    bridgeSignalListener: undefined,
    bridgeFailure: null,
    bridgeClosing: false,
    reportBridgeFailure: undefined,
    audioContexts: new Set(),
    playbackElements: new Set(),
    originalGetUserMedia: navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices),
    mediaCaptureHookInstalled: true,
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
  if (typeof OriginalPeerConnection === "function") {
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
  }

  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const active = window[key];
    if (!active?.bridgeActive) return active.originalGetUserMedia(constraints);
    if (constraints?.video) throw new Error("video_capture_disabled");
    if (!constraints?.audio) throw new Error("audio_bridge_unavailable");
    const callId = active.callId;
    const deadline = Date.now() + 15000;
    let track;
    while (Date.now() < deadline) {
      if (!active.bridgeActive || active.callId !== callId) {
        throw new Error("audio_bridge_ended");
      }
      track = active.bridgeInboundTrack;
      if (
        active.bridgePc?.connectionState === "connected" &&
        track?.kind === "audio" &&
        track.readyState === "live"
      ) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (
      !active.bridgeActive ||
      active.callId !== callId ||
      active.bridgePc?.connectionState !== "connected" ||
      track?.kind !== "audio" ||
      track.readyState !== "live"
    ) {
      active.reportBridgeFailure?.("audio_bridge_track_timeout");
      throw new Error("audio_bridge_track_timeout");
    }
    let bridgedTrack;
    try {
      bridgedTrack = active.tapRemoteTrack(track);
    } catch {
      active.reportBridgeFailure?.("audio_bridge_track_timeout");
      throw new Error("audio_bridge_track_timeout");
    }
    if (
      !active.bridgeActive ||
      active.callId !== callId ||
      active.bridgePc?.connectionState !== "connected" ||
      track.readyState !== "live" ||
      bridgedTrack?.readyState !== "live"
    ) {
      bridgedTrack?.stop?.();
      throw new Error("audio_bridge_ended");
    }
    return new MediaStream([bridgedTrack]);
  };

  document.addEventListener("click", (event) => {
    const path = event.composedPath?.() ?? [event.target];
    const isHangup = path.some((node) =>
      node instanceof Element &&
      node.tagName.toLowerCase() === "button" &&
      node.getAttribute("aria-label") === "Hang up"
    );
    if (isHangup && state.callId) void closeAllPeerConnections(state);
  }, true);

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
      const open = [...currentState.pcs].some((pc) => pc.connectionState !== "closed");
      const live = [...tracks].some((track) => track.readyState === "live");
      if (!open && !live) break;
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
  }
})();
