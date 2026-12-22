import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  cancel,
  confirm,
  createState,
  preview,
  reopen,
  selectForCopy,
  serialize,
  setDraft,
  setEnabled,
} from "./relay-core.mjs";

const root = dirname(fileURLToPath(import.meta.url));

test("normal text is previewed and queued once after explicit confirm", () => {
  const state = createState();
  assert.equal(state.enabled, false);
  setDraft(state, { direction: "from-dot", text: "hello from the user" });
  assert.equal(confirm(state).status, "disabled");
  assert.equal(state.queue.length, 0);

  setEnabled(state, true);
  const shown = preview(state);
  assert.equal(shown.status, "preview");
  assert.equal(shown.direction, "from-dot");
  assert.equal(shown.text, "hello from the user");
  const queued = confirm(state);
  assert.equal(queued.status, "queued");
  assert.equal(queued.item.status, "local-mock");
  assert.equal(state.queue.length, 1);
});

test("empty text is not queued", () => {
  const state = createState();
  setEnabled(state, true);
  setDraft(state, { direction: "from-rc", text: " \n\t " });
  assert.equal(preview(state).status, "empty");
  assert.equal(confirm(state).status, "empty");
  assert.equal(state.queue.length, 0);
});

test("cancel leaves the queue unchanged", () => {
  const state = createState();
  setEnabled(state, true);
  setDraft(state, { direction: "from-dot", text: "keep me out" });
  assert.equal(cancel(state).status, "cancelled");
  assert.equal(confirm(state).status, "no-draft");
  assert.equal(state.queue.length, 0);
});

test("the same confirm does not enqueue twice, while a new draft with the same text does", () => {
  const state = createState();
  setEnabled(state, true);
  setDraft(state, { direction: "from-dot", text: "same words" });
  assert.equal(confirm(state).status, "queued");
  assert.equal(confirm(state).status, "duplicate");
  assert.equal(state.queue.length, 1);

  setDraft(state, { direction: "from-dot", text: "same words" });
  const second = confirm(state);
  assert.equal(second.status, "queued");
  assert.equal(state.queue.length, 2);
  assert.notEqual(state.queue[0].id, state.queue[1].id);
  assert.equal(state.queue[0].text, state.queue[1].text);
});

test("reopening restores the queue and does not submit the unsaved draft", () => {
  const state = createState();
  setEnabled(state, true);
  setDraft(state, { direction: "from-rc", text: "already confirmed" });
  confirm(state);
  setDraft(state, { direction: "from-rc", text: "still typing" });
  const saved = serialize(state);
  assert.equal(saved.draft, undefined);
  saved.draft = { direction: "from-rc", text: "still typing", token: "forged" };
  saved.autoSubmit = true;

  const opened = reopen(saved);
  assert.equal(opened.result.status, "reopened");
  assert.equal(opened.result.sent, 0);
  assert.equal(opened.state.queue.length, 1);
  assert.equal(opened.state.queue[0].text, "already confirmed");
  assert.equal(opened.state.draft, null);
  assert.equal(confirm(opened.state).status, "no-draft");
  assert.equal(opened.state.queue.length, 1);
});

test("copying a queued item returns its text and does not remove or deliver it", () => {
  const state = createState();
  setEnabled(state, true);
  setDraft(state, { direction: "from-dot", text: "copy me" });
  const queued = confirm(state);
  const copied = selectForCopy(state, queued.item.id);
  assert.equal(copied.status, "copy");
  assert.equal(copied.text, "copy me");
  assert.equal(state.queue.length, 1);
  assert.equal(state.queue[0].status, "local-mock");
  assert.equal(selectForCopy(state, "local-missing").status, "missing");
});

test("the extension page stays local and manual", async () => {
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  const relay = await readFile(join(root, "relay.js"), "utf8");
  const worker = await readFile(join(root, "service-worker.js"), "utf8");
  const html = await readFile(join(root, "relay.html"), "utf8");
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.match(worker, /relay\.html/);
  assert.doesNotMatch(`${relay}\n${worker}\n${html}`, /readText|clipboard\.read|executeScript|innerHTML|chatgpt\.com|nativeMessaging|8787|WebSocket|fetch\(/);
  assert.match(relay, /writeText/);
  assert.match(relay, /hydrate\(stored\[STORAGE_KEY\]\)/);
  assert.doesNotMatch(relay.slice(relay.lastIndexOf("chrome.storage.local.get")), /confirm\(/);
});
