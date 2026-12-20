import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const mainScript = await readFile(new URL("../extension/dots-main.js", import.meta.url), "utf8");

function createDotsContext() {
  let originalCalls = 0;
  const mediaDevices = {
    async getUserMedia() {
      originalCalls += 1;
      return "original-stream";
    },
  };
  class MockMediaStream {
    constructor(tracks) {
      this.tracks = tracks;
    }

    getAudioTracks() {
      return this.tracks;
    }
  }
  const destinations = [];
  class MockAudioContext {
    resume() {
      return Promise.resolve();
    }

    createGain() {
      return { gain: { value: 1 }, connect() {} };
    }

    createOscillator() {
      return { connect() {}, start() {} };
    }

    createMediaStreamSource() {
      return { connect() {} };
    }

    createMediaStreamDestination() {
      const destination = {
        channelCount: 2,
        channelCountMode: "max",
        stream: {
          getAudioTracks() {
            return [{
              kind: "audio",
              readyState: "live",
              tapped: true,
              stop() {
                this.readyState = "ended";
              },
            }];
          },
        },
      };
      destinations.push(destination);
      return destination;
    }
  }
  const context = {
    navigator: { mediaDevices },
    document: { addEventListener() {} },
    MediaStream: MockMediaStream,
    AudioContext: MockAudioContext,
    setTimeout,
  };
  context.window = context;
  vm.runInNewContext(mainScript, context);
  return {
    context,
    destinations,
    getOriginalCalls: () => originalCalls,
    state: context[Symbol.for("ringcentral.voiceBridge.m4")],
  };
}

test("keeps ordinary Dots capture unchanged when no bridge call is active", async () => {
  const { context, getOriginalCalls } = createDotsContext();
  assert.equal(await context.navigator.mediaDevices.getUserMedia({ audio: true }), "original-stream");
  assert.equal(getOriginalCalls(), 1);
});

test("waits for the local bridge track instead of failing an early getUserMedia call", async () => {
  const { context, getOriginalCalls, state } = createDotsContext();
  state.bridgeActive = true;
  state.callId = "call-1";
  state.bridgePc = { connectionState: "connected" };
  const pending = context.navigator.mediaDevices.getUserMedia({ audio: true });
  setTimeout(() => {
    state.bridgeInboundTrack = {
      kind: "audio",
      readyState: "live",
    };
  }, 50);
  const stream = await pending;
  assert.equal(stream.getAudioTracks()[0].tapped, true);
  assert.equal(getOriginalCalls(), 0);
});

test("does not fall back to physical capture if the bridge ends while getUserMedia waits", async () => {
  const { context, getOriginalCalls, state } = createDotsContext();
  state.bridgeActive = true;
  state.callId = "call-1";
  state.bridgePc = { connectionState: "connecting" };
  const pending = context.navigator.mediaDevices.getUserMedia({ audio: true });
  setTimeout(() => {
    state.bridgeActive = false;
  }, 50);
  await assert.rejects(pending, /audio_bridge_ended/);
  assert.equal(getOriginalCalls(), 0);
});

test("returns a local tap of the bridged audio track during a bridge call", async () => {
  const { context, destinations, getOriginalCalls, state } = createDotsContext();
  const source = {
    kind: "audio",
    readyState: "live",
  };
  state.bridgeActive = true;
  state.bridgePc = { connectionState: "connected" };
  state.bridgeInboundTrack = source;

  const stream = await context.navigator.mediaDevices.getUserMedia({ audio: true });
  const [track] = stream.getAudioTracks();
  assert.equal(track.kind, "audio");
  assert.equal(track.tapped, true);
  assert.notEqual(track, source);
  assert.equal(destinations.at(-1)?.channelCount, 1);
  assert.equal(getOriginalCalls(), 0);
});
