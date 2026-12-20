export const MIC_GATE_TICK_MS = 20;
const HISTORY = 10;
const SPEECH_HANG = 30;
const STEADY_RATIO = 1.55;
const MIN_BURST = 0.01;

export function createMicGateState() {
  return {
    uplinkFloor: 0.004,
    uplinkHang: 0,
    echoHang: 0,
    uplinkHistory: [],
    downlinkHistory: [],
  };
}

function push(history, value) {
  const next = history.length >= HISTORY ? history.slice(1) : history.slice();
  next.push(value);
  return next;
}

function levelStats(history) {
  if (history.length < HISTORY) return { ready: false, steady: true, min: 0, max: 0 };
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

function sanitize(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function stepMicGate(state, sample) {
  const uplinkRms = sanitize(sample.uplinkRms);
  const downlinkRms = sanitize(sample.downlinkRms);
  const uplinkHistory = push(state.uplinkHistory, uplinkRms);
  const downlinkHistory = push(state.downlinkHistory, downlinkRms);
  const uplinkStats = levelStats(uplinkHistory);
  let uplinkFloor = state.uplinkFloor;
  if (uplinkStats.ready && uplinkStats.steady) uplinkFloor = uplinkStats.max;
  else if (uplinkRms < uplinkFloor) uplinkFloor = uplinkFloor * 0.8 + uplinkRms * 0.2;
  const threshold = Math.max(MIN_BURST, uplinkFloor * 2.2, uplinkFloor + 0.015);
  const burst = uplinkStats.ready && !uplinkStats.steady && (uplinkRms >= threshold || uplinkRms >= 0.05);
  let uplinkHang = state.uplinkHang;
  if (burst) uplinkHang = SPEECH_HANG;
  else if (uplinkHang > 0) uplinkHang -= 1;
  return {
    uplinkFloor,
    uplinkHang,
    echoHang: 0,
    uplinkHistory,
    downlinkHistory,
    uplinkGain: uplinkHang > 0 ? 1 : 0,
  };
}
