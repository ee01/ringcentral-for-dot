import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const serviceWorker = (await readFile(new URL("../extension/service-worker.js", import.meta.url), "utf8"))
  .replace(/^import .*;\r?\n/gm, "") +
  "\nglobalThis.testStartDotsCall = startDotsCall; globalThis.testHandleNativeReload = handleNativeReload;";

function makeEvent() {
  const listeners = [];
  return {
    addListener(listener) {
      listeners.push(listener);
    },
    emit(...args) {
      for (const listener of listeners) listener(...args);
    },
  };
}

function createWorker(registration, callState = "idle", dotsTabs = []) {
  const port = {
    onMessage: makeEvent(),
    onDisconnect: makeEvent(),
    messages: [],
    postMessage(message) {
      this.messages.push(message);
    },
  };
  const controlRequests = [];
  const createdTabs = [];
  const reloadedTabs = [];
  const localStorage = {};
  let extensionReloads = 0;
  const chrome = {
    alarms: { create: async () => {}, onAlarm: makeEvent() },
    offscreen: { createDocument: async () => {} },
    runtime: {
      onStartup: makeEvent(),
      onInstalled: makeEvent(),
      onMessage: makeEvent(),
      connectNative: () => port,
      getContexts: async () => [],
      getURL: (path) => `chrome-extension://test/${path}`,
      sendMessage: async (message) => {
        controlRequests.push(structuredClone(message));
        if (message.request?.command === "status") {
          return { ok: true, status: { registration, callState } };
        }
        return { ok: true, status: { registration: "registered", callState: "idle" } };
      },
      reload() {
        extensionReloads += 1;
      },
    },
    storage: {
      session: { get: async () => ({}), set: async () => {} },
      local: {
        get: async (key) => ({ [key]: localStorage[key] }),
        set: async (values) => Object.assign(localStorage, values),
        remove: async (key) => {
          delete localStorage[key];
        },
      },
    },
    tabs: {
      query: async () => dotsTabs,
      create: async (options) => {
        createdTabs.push(options);
        return { id: 1 };
      },
      reload: async (tabId) => reloadedTabs.push(tabId),
    },
  };
  const context = {
    chrome,
    console: { error() {} },
    crypto: { randomUUID: () => "bootstrap-test-id" },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(serviceWorker, context);
  return {
    controlRequests,
    createdTabs,
    extensionReloadCount: () => extensionReloads,
    localStorage,
    port,
    reloadedTabs,
    start: () => chrome.runtime.onStartup.emit(),
  };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("timed out waiting for service worker lifecycle event");
}

test("restores registration from the native host and opens Dots after worker startup", async () => {
  const worker = createWorker("not_registered");
  worker.start();
  await waitFor(() => worker.port.messages.length > 0);

  assert.deepEqual(JSON.parse(JSON.stringify(worker.port.messages[0])), {
    type: "voice-bridge-bootstrap",
    id: "bootstrap-test-id",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(worker.createdTabs)), [{ url: "https://chatgpt.com/dots/", active: false }]);

  worker.port.onMessage.emit({
    type: "voice-bridge-bootstrap-result",
    id: "bootstrap-test-id",
    result: {
      ok: true,
      credentials: { clientId: "test-client", clientSecret: "test-secret", jwt: "test-jwt" },
      config: { ownerExtension: "121", ownerNumber: "+8613489991340" },
    },
  });
  await waitFor(() => worker.controlRequests.some((request) => request.request?.command === "unlock"));

  const unlockRequest = worker.controlRequests.find((request) => request.request?.command === "unlock");
  assert.equal(unlockRequest.request.credentials.clientSecret, "test-secret");
  assert.equal(unlockRequest.request.config.ownerExtension, "121");
});

test("does not request credentials again when registration is already ready", async () => {
  const worker = createWorker("registered");
  worker.start();
  await waitFor(() => worker.createdTabs.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(worker.port.messages, []);
  assert.equal(worker.controlRequests.some((request) => request.request?.command === "unlock"), false);
});

test("schedules an extension reload only when idle and refreshes Dots tabs on restart", async () => {
  const worker = createWorker("registered", "idle", [{ id: 13, url: "https://chatgpt.com/dots/" }]);
  worker.port.onMessage.emit({ id: "reload-1", command: "reload" });
  await waitFor(() => worker.port.messages.length > 0);

  assert.equal(worker.port.messages[0].result.ok, true);
  assert.equal(worker.port.messages[0].result.reloadScheduled, true);
  assert.equal(worker.localStorage.refreshDotsAfterExtensionReload, true);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(worker.extensionReloadCount(), 1);

  worker.start();
  await waitFor(() => worker.reloadedTabs.length === 1);
  assert.deepEqual(worker.reloadedTabs, [13]);

  const activeWorker = createWorker("registered", "in_call");
  activeWorker.port.onMessage.emit({ id: "reload-active", command: "reload" });
  await waitFor(() => activeWorker.port.messages.length > 0);
  assert.equal(activeWorker.port.messages[0].result.error, "call_not_idle");
  assert.equal(activeWorker.localStorage.refreshDotsAfterExtensionReload, undefined);
  assert.equal(activeWorker.extensionReloadCount(), 0);
});

test("clicks Dots once the bridge is connected even while the remote audio track is pending", async () => {
  const listeners = makeEvent();
  const bindingWrites = [];
  let clicked = false;
  const context = {
    console: { error() {} },
    crypto: { randomUUID: () => "call-1" },
    location: { origin: "https://chatgpt.com" },
    setTimeout,
    clearTimeout,
    postMessage() {},
    addEventListener() {},
    removeEventListener() {},
    AudioContext: class {
      resume() {
        return Promise.resolve();
      }

      createGain() {
        return { gain: { value: 0 }, connect() {} };
      }

      createOscillator() {
        return { connect() {}, start() {} };
      }

      createMediaStreamDestination() {
        return {
          stream: {
            getAudioTracks() {
              return [{ kind: "audio", readyState: "live", stop() {} }];
            },
          },
        };
      }
    },
    RTCPeerConnection: class {
      connectionState = "connected";
      localDescription = { toJSON: () => ({ type: "offer", sdp: "v=0" }) };
      replaced = false;

      addEventListener() {}
      addTransceiver() {
        return {
          sender: {
            replaceTrack: async () => {
              this.replaced = true;
            },
          },
        };
      }
      createOffer() {
        return Promise.resolve({ type: "offer", sdp: "v=0" });
      }
      setLocalDescription(description) {
        this.localDescription = { ...description, toJSON: () => description };
        return Promise.resolve();
      }
    },
  };
  context.window = context;
  context[Symbol.for("ringcentral.voiceBridge.m4")] = {
    callId: null,
    pcs: new Set(),
    tracks: new Set(),
    mediaCaptureHookInstalled: true,
    bridgeInboundTrack: undefined,
    bridgePc: undefined,
  };
  const chrome = {
    alarms: { create: async () => {}, onAlarm: listeners },
    runtime: {
      onStartup: makeEvent(),
      onInstalled: makeEvent(),
      onMessage: makeEvent(),
      getURL: (path) => `chrome-extension://test/${path}`,
      connectNative: () => ({ onMessage: makeEvent(), onDisconnect: makeEvent(), postMessage() {} }),
      sendMessage: async () => ({ ok: true }),
    },
    storage: {
      session: {
        get: async () => ({}),
        set: async (value) => bindingWrites.push(value),
      },
    },
    offscreen: { createDocument: async () => {} },
    tabs: { query: async () => [{ id: 8 }] },
    scripting: {
      executeScript: async ({ func, args }) => {
        if (func.name === "installDotsPeerTracking") {
          return [{ result: { ready: true, startCallButtons: 1 }, documentId: "doc-1", frameId: 0 }];
        }
        if (func.name === "clickDotsCallButton") {
          clicked = true;
          return [{ result: { clicked: true } }];
        }
        return [{ result: await func.apply(context, args ?? []), documentId: "doc-1", frameId: 0 }];
      },
    },
  };
  context.chrome = chrome;
  vm.runInNewContext(serviceWorker, context);

  const result = await context.testStartDotsCall("call-1");

  assert.equal(result.ok, true);
  assert.equal(result.state, "dialing");
  assert.equal(clicked, true);
  assert.equal(bindingWrites.length, 1);
  const pageState = context[Symbol.for("ringcentral.voiceBridge.m4")];
  assert.equal(pageState.bridgeInboundTrack, undefined);
  assert.equal(pageState.bridgePc.replaced, true);
});
