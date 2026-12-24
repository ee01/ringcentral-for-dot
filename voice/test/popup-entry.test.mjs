import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const manifest = JSON.parse(await readFile(new URL("../extension/manifest.json", import.meta.url), "utf8"));
const worker = await readFile(new URL("../extension/service-worker.js", import.meta.url), "utf8");
const popup = await readFile(new URL("../extension/popup.js", import.meta.url), "utf8");
const popupHtml = await readFile(new URL("../extension/popup.html", import.meta.url), "utf8");
const composer = await readFile(new URL("../extension/chat-composer.mjs", import.meta.url), "utf8");

test("phone and chat share one extension popup and the clipboard relay is gone", () => {
  assert.equal(manifest.options_ui, undefined);
  assert.equal(manifest.action.default_popup, "popup.html");
  assert.equal(manifest.version, "0.6.0");
  assert.ok(manifest.permissions.includes("webNavigation"));
  assert.deepEqual(manifest.host_permissions, [
    "https://platform.ringcentral.com/*",
    "https://*.ringcentral.com/*",
    "https://chatgpt.com/dots/*",
  ]);
  assert.deepEqual(manifest.content_scripts.map((script) => script.js), [
    ["dots-content.js"],
    ["dots-main.js"],
    ["chat-read.js"],
    ["chat-storage.js"],
    ["debug-content.js"],
    ["debug-page.mjs"],
  ]);
  assert.equal(manifest.content_scripts[4].type, "module");
  assert.equal(manifest.content_scripts[5].world, "MAIN");
  assert.doesNotMatch(worker, /chrome\.action\?\.onClicked/);
  assert.match(worker, /POPUP_DEBUG/);
  assert.match(worker, /relayBridgeSignal/);
  assert.doesNotMatch(popup, /relay\.html/);
  assert.doesNotMatch(popupHtml, /手动中转|relay\.html/);
  assert.doesNotMatch(popup, /POPUP_DEBUG/);
  assert.doesNotMatch(popupHtml, /发送打招呼到 Dots|debug-actions/);
  assert.match(composer, /data-composer-primary-action/);
  assert.match(composer, /data-composer-input/);
  assert.doesNotMatch(popup, /RC_VOICE|CHAT_LOCAL|clientSecret|jwt/);
  assert.ok(worker.indexOf("POPUP_STATUS") < worker.lastIndexOf("startBridge()"));
});
