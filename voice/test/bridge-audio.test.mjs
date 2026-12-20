import assert from "node:assert/strict";
import test from "node:test";
import { createBridgeAudio, createMicGateState, stepMicGate } from "../src/bridge-audio.mjs";

function silence() {
  return { uplinkRms: 0, downlinkRms: 0 };
}

function run(state, sample, times = 1) {
  let next = state;
  for (let index = 0; index < times; index += 1) next = stepMicGate(next, sample);
  return next;
}

test("steady noise never opens the microphone and a varying phrase does", () => {
  let state = run(createMicGateState(), { uplinkRms: 0.03, downlinkRms: 0 }, 20);
  assert.equal(state.uplinkOpen, false);

  state = createMicGateState();
  state = run(state, silence(), 10);
  for (let index = 0; index < 8; index += 1) {
    state = stepMicGate(state, { uplinkRms: index % 2 === 0 ? 0.02 : 0.12, downlinkRms: 0 });
  }
  assert.equal(state.uplinkOpen, true);
});

test("speech stays open across a short pause and then returns to silence", () => {
  let state = run(createMicGateState(), silence(), 10);
  state = stepMicGate(state, { uplinkRms: 0.12, downlinkRms: 0 });
  assert.equal(state.uplinkOpen, true);
  state = run(state, silence(), 20);
  assert.equal(state.uplinkOpen, true);
  state = run(state, silence(), 12);
  assert.equal(state.uplinkOpen, false);
});

test("Dots playback does not close the microphone while speech continues", () => {
  let state = run(createMicGateState(), silence(), 10);
  for (let index = 0; index < 40; index += 1) {
    state = stepMicGate(state, { uplinkRms: index % 2 === 0 ? 0.04 : 0.12, downlinkRms: 0.2 });
  }
  assert.equal(state.uplinkOpen, true);
});

test("non-finite levels are treated as silence", () => {
  const state = run(createMicGateState(), { uplinkRms: Number.NaN, downlinkRms: Number.POSITIVE_INFINITY }, 12);
  assert.equal(state.uplinkOpen, false);
  assert.equal(state.echoHang, 0);
});

test("bridge graph keeps uplink closed for a steady tone and open for speech while Dots speaks", () => {
  const intervals = [];
  class MockAudioContext {
    currentTime = 0;
    state = "running";
    destination = {};
    sources = [];
    destinations = [];

    resume() {
      return Promise.resolve();
    }

    createGain() {
      const gain = {
        value: 1,
        setValueAtTime(value) {
          this.value = value;
        },
        setTargetAtTime(value) {
          this.value = value;
        },
      };
      return { gain, connect() {} };
    }

    createOscillator() {
      return { connect() {}, start() {}, stop() {} };
    }

    createAnalyser() {
      return {
        fftSize: 256,
        fill: 0,
        getFloatTimeDomainData(buffer) {
          buffer.fill(this.fill);
        },
      };
    }

    createMediaStreamDestination() {
      const destination = {
        channelCount: 2,
        channelCountMode: "max",
        stream: { getAudioTracks: () => [{ kind: "audio", readyState: "live" }] },
      };
      this.destinations.push(destination);
      return destination;
    }

    createMediaStreamSource() {
      const source = {
        connects: [],
        connect: (node) => {
          source.connects.push(node);
        },
        disconnect() {},
      };
      this.sources.push(source);
      return source;
    }
  }
  const env = {
    AudioContext: MockAudioContext,
    MediaStream: class {
      constructor(tracks) {
        this.tracks = tracks;
      }
    },
    setInterval(callback) {
      intervals.push(callback);
      return intervals.length;
    },
    clearInterval() {},
  };
  const graph = createBridgeAudio(env);
  graph.connectUplink({ kind: "audio" });
  graph.connectDownlink({ kind: "audio" });
  assert.equal(graph.context.destinations.every((destination) => destination.channelCount === 1), true);
  assert.ok(graph.context.sources[0].connects.includes(graph.uplinkAnalyser));
  assert.ok(graph.context.sources[0].connects.includes(graph.uplinkGain));
  assert.ok(graph.context.sources[1].connects.includes(graph.downlinkAnalyser));

  const tick = intervals[0];
  graph.uplinkAnalyser.fill = 0.04;
  graph.downlinkAnalyser.fill = 0;
  for (let index = 0; index < 12; index += 1) tick();
  assert.equal(graph.uplinkGain.gain.value, 0);

  for (let index = 0; index < 8; index += 1) {
    graph.uplinkAnalyser.fill = index % 2 === 0 ? 0.02 : 0.12;
    tick();
  }
  assert.equal(graph.uplinkGain.gain.value, 1);

  graph.downlinkAnalyser.fill = 0.2;
  graph.uplinkAnalyser.fill = 0.12;
  tick();
  assert.equal(graph.uplinkGain.gain.value, 1);
  graph.stop();
});

test("recreates the downlink source when a remote track unmutes and keeps a muted audio element", () => {
  const elements = [];
  class MockAudioContext {
    currentTime = 0;
    state = "running";
    destination = {};
    sources = [];

    resume() {
      return Promise.resolve();
    }

    createGain() {
      return { gain: { value: 1, setValueAtTime() {}, setTargetAtTime() {} }, connect() {} };
    }

    createOscillator() {
      return { connect() {}, start() {}, stop() {} };
    }

    createAnalyser() {
      return { fftSize: 256, getFloatTimeDomainData(buffer) { buffer.fill(0); } };
    }

    createMediaStreamDestination() {
      return { channelCount: 2, stream: { getAudioTracks: () => [{ kind: "audio" }] } };
    }

    createMediaStreamSource() {
      const source = { connects: [], connect(node) { this.connects.push(node); }, disconnect() {} };
      this.sources.push(source);
      return source;
    }
  }
  const listeners = new Map();
  const track = {
    kind: "audio",
    muted: true,
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const env = {
    AudioContext: MockAudioContext,
    MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
    setInterval() { return 1; },
    clearInterval() {},
    document: {
      createElement(name) {
        const element = { name, muted: false, volume: 1, srcObject: undefined, play() { return Promise.resolve(); }, pause() {} };
        elements.push(element);
        return element;
      },
    },
  };
  const graph = createBridgeAudio(env);
  graph.connectDownlink(track);
  assert.equal(graph.context.sources.length, 1);
  assert.equal(elements.length, 1);
  assert.equal(elements[0].muted, true);
  assert.equal(elements[0].volume, 0);
  listeners.get("unmute")();
  assert.equal(graph.context.sources.length, 2);
  graph.stop();
  assert.equal(elements[0].srcObject, null);
  assert.equal(listeners.has("unmute"), false);
});
