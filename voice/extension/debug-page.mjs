import { storageMessageFromRecord } from "./debug-read.mjs";
import { submitComposerText } from "./chat-composer.mjs";

const PAGE_SOURCE = "ringcentral-dots-debug-page";
const EXTENSION_SOURCE = "ringcentral-dots-debug-extension";
const DB_NAME = "codex-browser-host";
const STORE_NAME = "records";
const SCAN_LIMIT = 300;

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onerror = () => reject(request.error || new Error("idb_open_failed"));
    request.onsuccess = () => resolve(request.result);
  });
}

function scanStore(db) {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(STORE_NAME)) {
      resolve([]);
      return;
    }
    const messages = [];
    let scanned = 0;
    const transaction = db.transaction(STORE_NAME, "readonly");
    const store = transaction.objectStore(STORE_NAME);
    const cursorRequest = store.openCursor();
    cursorRequest.onerror = () => reject(cursorRequest.error || new Error("idb_cursor_failed"));
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor || scanned >= SCAN_LIMIT || messages.length >= 100) {
        resolve(messages);
        return;
      }
      scanned += 1;
      const message = storageMessageFromRecord(cursor.key, cursor.value);
      if (message) messages.push(message);
      cursor.continue();
    };
  });
}

function reply(requestId, payload) {
  window.postMessage({ source: PAGE_SOURCE, requestId, ...payload }, location.origin);
}

async function submitComposer(text) {
  return submitComposerText(document, text);
}

async function scan() {
  const listed = typeof indexedDB.databases === "function" ? await indexedDB.databases() : [];
  if (!listed.some((entry) => entry?.name === DB_NAME)) return [];
  let db;
  try {
    db = await openDb();
  } catch {
    return [];
  }
  try {
    return await scanStore(db);
  } finally {
    db.close();
  }
}

window.addEventListener("message", (event) => {
  const data = event.data;
  if (
    event.source !== window ||
    event.origin !== location.origin ||
    data?.source !== EXTENSION_SOURCE ||
    typeof data.requestId !== "string"
  ) return;
  if (data.type === "collect") {
    void scan().then((messages) => {
      reply(data.requestId, { messages });
    }).catch(() => {
      reply(data.requestId, { messages: [] });
    });
    return;
  }
  if (data.type === "submit" && typeof data.text === "string") {
    void submitComposer(data.text).then((result) => {
      reply(data.requestId, { ok: result.ok === true, error: result.error || "" });
    });
  }
});
