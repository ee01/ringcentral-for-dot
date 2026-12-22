import {
  DIRECTION_LABELS,
  cancel,
  confirm,
  hydrate,
  preview,
  selectForCopy,
  serialize,
  setDraft,
  setEnabled,
} from "./relay-core.mjs";

const STORAGE_KEY = "manualRelay";

const enabledInput = document.querySelector("#enabled");
const enableStatus = document.querySelector("#enable-status");
const form = document.querySelector("#composer");
const directionInput = document.querySelector("#direction");
const textInput = document.querySelector("#text");
const previewDirection = document.querySelector("#preview-direction");
const previewText = document.querySelector("#preview-text");
const confirmButton = document.querySelector("#confirm");
const cancelButton = document.querySelector("#cancel");
const formStatus = document.querySelector("#form-status");
const queueList = document.querySelector("#queue");
const copyFallback = document.querySelector("#copy-fallback");

let state = hydrate(undefined);

function draftFromForm() {
  return setDraft(state, {
    direction: directionInput.value,
    text: textInput.value,
  });
}

function render() {
  const shown = preview(state);
  enabledInput.checked = state.enabled;
  directionInput.disabled = !state.enabled;
  textInput.disabled = !state.enabled;
  cancelButton.disabled = !state.enabled;
  confirmButton.disabled = !state.enabled || !shown.ready || state.draft?.token === state.consumedToken;
  enableStatus.textContent = state.enabled
    ? "已启用。确认之前不会写入本地队列。"
    : "未启用。确认会被拒绝，关闭页面也不会自动提交。";
  previewDirection.textContent = shown.ready
    ? shown.label
    : "还没有可确认的内容";
  previewText.textContent = shown.ready ? shown.text : "";
  renderQueue();
}

function renderQueue() {
  queueList.replaceChildren();
  for (const item of state.queue) {
    const row = document.createElement("li");
    const source = document.createElement("span");
    source.className = "meta";
    source.textContent = `${DIRECTION_LABELS[item.direction]} · 仅本地 mock`;
    const body = document.createElement("div");
    body.textContent = item.text;
    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.dataset.copyId = item.id;
    copyButton.textContent = "复制这段文本";
    row.append(source, body, copyButton);
    queueList.append(row);
  }
}

async function persist() {
  await chrome.storage.local.set({ [STORAGE_KEY]: serialize(state) });
}

enabledInput.addEventListener("change", async () => {
  setEnabled(state, enabledInput.checked);
  await persist();
  formStatus.textContent = "";
  render();
});

directionInput.addEventListener("change", () => {
  draftFromForm();
  formStatus.textContent = "";
  render();
});

textInput.addEventListener("input", () => {
  draftFromForm();
  formStatus.textContent = "";
  render();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const result = confirm(state);
  if (result.ok) await persist();
  formStatus.textContent = result.ok
    ? "已放入本地队列。这不是 Dot 或 RingCentral 的发送回执。"
    : statusText(result.status);
  render();
});

cancelButton.addEventListener("click", () => {
  cancel(state);
  textInput.value = "";
  formStatus.textContent = "已取消，本地队列没有变化。";
  render();
});

queueList.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-copy-id]");
  if (!button) return;
  const result = selectForCopy(state, button.dataset.copyId);
  if (!result.ok) {
    formStatus.textContent = "这条本地记录不存在。";
    return;
  }
  try {
    await navigator.clipboard.writeText(result.text);
    copyFallback.hidden = true;
    formStatus.textContent = "已复制。请你自己粘贴到目标，扩展不会代为发送。";
  } catch {
    copyFallback.hidden = false;
    copyFallback.value = result.text;
    copyFallback.focus();
    copyFallback.select();
    formStatus.textContent = "浏览器没有允许写入剪贴板。文本已放在下方，请手动复制。";
  }
});

function statusText(status) {
  if (status === "disabled") return "手动中转还没启用。";
  if (status === "empty") return "空文本不会进入队列。";
  if (status === "duplicate") return "这一次确认已经放入队列。";
  if (status === "invalid-direction") return "来源方向无效。";
  return "没有可确认的内容。";
}

chrome.storage.local.get(STORAGE_KEY).then((stored) => {
  state = hydrate(stored[STORAGE_KEY]);
  render();
  document.body.dataset.ready = "true";
});
