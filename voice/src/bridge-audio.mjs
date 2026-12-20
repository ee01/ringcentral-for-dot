export const MIC_GATE_TICK_MS = 20;
const MIN_HISTORY = 10;
const STEADY_RATIO = 1.55;
const SPEECH_HANG_TICKS = 30;
const MIN_BURST_RMS = 0.01;

export function createMicGateState() {
  return {
    uplinkFloor: 0.004,
    uplinkHang: 0,
    echoHang: 0,
    uplinkHistory: [],
  };
}

function remember(history, value) {
  const next = history.length >= MIN_HISTORY ? history.slice(1) : history.slice();
  next.push(value);
  return next;
}

function levelStats(history) {
  if (history.length < MIN_HISTORY) return { ready: false, steady: true, min: 0, max: 0 };
  let min = history[0];
  let max = history[0];
  for (const value of history) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return {
    ready: true,
    steady: max <= min * STEADY_RATIO + 0.002,
    min,
    max,
  };
}

function finiteRms(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function speechThreshold(floor) {
  return Math.max(MIN_BURST_RMS, floor * 2.2, floor + 0.015);
}

export function stepMicGate(state, sample) {
  const uplinkRms = finiteRms(sample.uplinkRms);
  const uplinkHistory = remember(state.uplinkHistory, uplinkRms);
  const uplinkStats = levelStats(uplinkHistory);
  let uplinkFloor = state.uplinkFloor;
  if (uplinkStats.ready && uplinkStats.steady) uplinkFloor = Math.max(0.001, uplinkStats.max);
  else if (uplinkRms < uplinkFloor) uplinkFloor = uplinkFloor * 0.8 + uplinkRms * 0.2;
  const burst = uplinkStats.ready &&
    !uplinkStats.steady &&
    (uplinkRms >= speechThreshold(uplinkFloor) || uplinkRms >= 0.05);
  let uplinkHang = state.uplinkHang;
  if (burst) uplinkHang = SPEECH_HANG_TICKS;
  else if (uplinkHang > 0) uplinkHang -= 1;
  return {
    uplinkFloor,
    uplinkHang,
    echoHang: 0,
    uplinkHistory,
    uplinkOpen: uplinkHang > 0,
  };
}

export function rmsOf(samples) {
  if (!samples?.length) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

function makeMonoDestination(context) {
  const destination = context.createMediaStreamDestination();
  destination.channelCount = 1;
  destination.channelCountMode = "explicit";
  return destination;
}

function attachRemoteSource(context, track, outputs, env) {
  const MediaStream = env.MediaStream ?? globalThis.MediaStream;
  let source;
  let lastMuted = track?.muted === true;
  const connect = () => {
    if (track?.readyState === "ended") return;
    try {
      source?.disconnect();
    } catch {
      // The previous source is already disconnected.
    }
    source = context.createMediaStreamSource(new MediaStream([track]));
    for (const output of outputs) source.connect(output);
  };
  connect();
  const onUnmute = () => {
    lastMuted = false;
    connect();
  };
  track?.addEventListener?.("unmute", onUnmute);
  let element;
  if (typeof env.document?.createElement === "function") {
    element = env.document.createElement("audio");
    element.autoplay = true;
    element.muted = true;
    element.volume = 0;
    element.srcObject = new MediaStream([track]);
    const played = element.play?.();
    if (played && typeof played.catch === "function") played.catch(() => {});
  }
  return {
    reconnectIfNeeded() {
      const muted = track?.muted === true;
      if (lastMuted && !muted) connect();
      lastMuted = muted;
    },
    stop() {
      track?.removeEventListener?.("unmute", onUnmute);
      try {
        source?.disconnect();
      } catch {
        // The source is already disconnected.
      }
      if (element) {
        element.pause?.();
        element.srcObject = null;
      }
    },
  };
}

function keepContextRunning(context) {
  const gain = context.createGain();
  gain.gain.value = 0;
  const oscillator = context.createOscillator();
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start();
  context.addEventListener?.("statechange", () => {
    if (context.state === "suspended") void context.resume();
  });
  void context.resume();
  return oscillator;
}

export function createBridgeAudio(env = globalThis) {
  const AudioContext = env.AudioContext;
  const MediaStream = env.MediaStream;
  const setIntervalFn = env.setInterval ?? setInterval;
  const clearIntervalFn = env.clearInterval ?? clearInterval;
  const context = new AudioContext({ latencyHint: "interactive" });
  const oscillator = keepContextRunning(context);
  const uplinkGain = context.createGain();
  uplinkGain.gain.value = 0;
  const uplinkDestination = makeMonoDestination(context);
  const downlinkDestination = makeMonoDestination(context);
  uplinkGain.connect(uplinkDestination);
  const uplinkAnalyser = context.createAnalyser();
  const downlinkAnalyser = context.createAnalyser();
  uplinkAnalyser.fftSize = 1024;
  downlinkAnalyser.fftSize = 1024;
  const uplinkBuffer = new Float32Array(uplinkAnalyser.fftSize);
  const downlinkBuffer = new Float32Array(downlinkAnalyser.fftSize);
  let gate = createMicGateState();
  let uplinkBinding;
  let downlinkBinding;
  const timer = setIntervalFn(() => {
    if (context.state === "suspended") void context.resume();
    uplinkBinding?.reconnectIfNeeded();
    downlinkBinding?.reconnectIfNeeded();
    uplinkAnalyser.getFloatTimeDomainData(uplinkBuffer);
    downlinkAnalyser.getFloatTimeDomainData(downlinkBuffer);
    gate = stepMicGate(gate, {
      uplinkRms: rmsOf(uplinkBuffer),
      downlinkRms: rmsOf(downlinkBuffer),
    });
    const time = context.currentTime ?? 0;
    if (gate.uplinkOpen) {
      if (typeof uplinkGain.gain.setTargetAtTime === "function") {
        uplinkGain.gain.setTargetAtTime(1, time, 0.005);
      } else {
        uplinkGain.gain.value = 1;
      }
    } else if (typeof uplinkGain.gain.setValueAtTime === "function") {
      uplinkGain.gain.setValueAtTime(0, time);
    } else {
      uplinkGain.gain.value = 0;
    }
  }, MIC_GATE_TICK_MS);

  return {
    context,
    uplinkGain,
    uplinkAnalyser,
    downlinkAnalyser,
    uplinkTrack: uplinkDestination.stream.getAudioTracks()[0],
    downlinkTrack: downlinkDestination.stream.getAudioTracks()[0],
    connectUplink(track) {
      uplinkBinding?.stop();
      uplinkBinding = attachRemoteSource(context, track, [uplinkAnalyser, uplinkGain], env);
    },
    connectDownlink(track) {
      downlinkBinding?.stop();
      downlinkBinding = attachRemoteSource(context, track, [downlinkAnalyser, downlinkDestination], env);
    },
    stop() {
      clearIntervalFn(timer);
      uplinkBinding?.stop();
      downlinkBinding?.stop();
      try {
        oscillator.stop();
      } catch {
        // The oscillator is already stopped when the context closes.
      }
    },
  };
}
