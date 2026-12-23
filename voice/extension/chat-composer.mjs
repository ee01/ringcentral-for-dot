const MESSAGE_BOX_SELECTORS = [
  "[data-composer-input] [role=\"textbox\"][aria-label=\"Message\"]",
  ".ProseMirror[aria-label=\"Message\"]",
  '[role="textbox"][aria-label="Message"]',
];

export function composerDocuments(rootDocument = document) {
  const docs = [rootDocument];
  for (const frame of rootDocument.querySelectorAll("iframe")) {
    try {
      if (frame.contentDocument) docs.push(frame.contentDocument);
    } catch {
      // Cross-origin frame has its own scripts.
    }
  }
  return docs;
}

export function findMessageBox(doc) {
  if (!doc?.querySelector) return null;
  for (const selector of MESSAGE_BOX_SELECTORS) {
    const box = doc.querySelector(selector);
    if (box && box.getClientRects().length > 0) return box;
  }
  return null;
}

export function findSendButton(doc) {
  if (!doc?.querySelectorAll) return null;
  const candidates = [
    ...doc.querySelectorAll('button[data-composer-primary-action][aria-label="Send"]'),
    ...doc.querySelectorAll('button[aria-label="Send"]'),
  ];
  return candidates.find((element) => (
    !element.disabled
    && element.getAttribute("aria-disabled") !== "true"
    && element.getClientRects().length > 0
  )) || null;
}

export function docHasComposer(doc) {
  return Boolean(findMessageBox(doc));
}

export async function submitComposerText(rootDocument, text) {
  let target = null;
  for (const doc of composerDocuments(rootDocument)) {
    const box = findMessageBox(doc);
    if (box) {
      target = { doc, box, view: doc.defaultView || window };
      break;
    }
  }
  if (!target) return { ok: false, error: "composer-unavailable" };
  target.box.focus();
  const selection = target.view.getSelection();
  if (!selection) return { ok: false, error: "composer-unavailable" };
  const range = target.doc.createRange();
  range.selectNodeContents(target.box);
  selection.removeAllRanges();
  selection.addRange(range);
  if (!target.doc.execCommand("insertText", false, text)) return { ok: false, error: "composer-unavailable" };
  const deadline = Date.now() + 2000;
  let button = null;
  while (Date.now() < deadline) {
    button = findSendButton(target.doc);
    if (button) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!button) return { ok: false, error: "send-button-unavailable" };
  button.click();
  return { ok: true };
}