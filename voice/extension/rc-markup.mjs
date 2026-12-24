const SKIPPED = new Set(["SCRIPT", "STYLE", "SVG", "BUTTON", "TIME", "NOSCRIPT"]);

export function rcMarkup(node) {
  return tidy(render(node));
}

export function plainText(node) {
  return raw(node).replace(/\s+/g, " ").trim();
}

function render(node) {
  if (!node) return "";
  if (node.nodeType === 3) return String(node.nodeValue || "").replace(/\s+/g, " ");
  if (node.nodeType !== 1) return renderChildren(node);
  if (skipped(node)) return "";
  const tag = node.tagName;
  if (tag === "BR") return "\n";
  if (tag === "HR") return "\n----\n";
  if (tag === "A") return link(node);
  if (tag === "STRONG" || tag === "B") return wrap(node, "**");
  if (tag === "U" || tag === "INS") return wrap(node, "__");
  if (underlined(node)) return wrap(node, "__");
  if (tag === "CODE" || tag === "KBD" || tag === "SAMP") return ticks(raw(node));
  if (tag === "PRE") return pre(node);
  if (tag === "BLOCKQUOTE") return quote(node);
  if (isList(node)) return list(node, tag === "OL" ? "ol" : "ul");
  if (tag === "P" || /^H[1-6]$/.test(tag)) {
    const inner = tidyInline(renderChildren(node));
    if (!inner) return "";
    return /^H[1-6]$/.test(tag) ? `**${inner}**` : inner;
  }
  if (hasBlock(node)) return joinBlocks(node);
  return renderChildren(node);
}

function renderChildren(node) {
  return [...(node.childNodes || [])].map((child) => render(child)).join("");
}

function joinBlocks(node) {
  const pieces = [];
  let inline = "";
  const flush = () => {
    const text = tidyInline(inline);
    if (text) pieces.push(text);
    inline = "";
  };
  for (const child of node.childNodes || []) {
    if (child.nodeType === 1 && isBlock(child)) {
      flush();
      const block = tidy(render(child));
      if (block) pieces.push(block);
    } else {
      inline += render(child);
    }
  }
  flush();
  return pieces.join("\n");
}

function list(node, kind) {
  const items = elementChildren(node).filter((child) => child.tagName === "LI" || child.getAttribute("role") === "listitem");
  if (!items.length) return joinBlocks(node);
  const lines = [];
  items.forEach((item, index) => {
    const nested = elementChildren(item).filter((child) => isList(child));
    const own = {
      nodeType: 1,
      tagName: "DIV",
      childNodes: [...(item.childNodes || [])].filter((child) => !nested.includes(child)),
      getAttribute() { return null; },
    };
    const body = tidyInline(render(own)).replace(/^[•·▪‣]\s*/, "");
    const marker = kind === "ol" ? `${index + 1}. ` : "* ";
    if (body) lines.push(/^(?:\*\s|\d+\.\s)/.test(body) ? body : marker + body);
    for (const child of nested) {
      const block = tidy(render(child));
      if (block) lines.push(block.split("\n").map((line) => `  ${line}`).join("\n"));
    }
  });
  return lines.join("\n");
}

function quote(node) {
  const inner = tidy(hasBlock(node) ? joinBlocks(node) : renderChildren(node));
  if (!inner) return "";
  return inner.split("\n").map((line) => (line.startsWith("> ") ? line : `> ${line}`)).join("\n");
}

function pre(node) {
  const inner = raw(node).replace(/\s+$/g, "").replace(/^\s+/g, "");
  if (!inner) return "";
  return inner.split("\n").map((line) => ticks(line)).filter(Boolean).join("\n");
}

function link(node) {
  const href = String(node.getAttribute("href") || "").trim();
  const label = plainText(node) || href;
  if (/^(https?:\/\/|mailto:)/i.test(href)) return `[${label.replace(/[\[\]]/g, "")}](${href})`;
  return renderChildren(node);
}

function wrap(node, marker) {
  const inner = tidyInline(renderChildren(node));
  return inner ? `${marker}${inner}${marker}` : "";
}

function ticks(value) {
  const inner = String(value || "").replace(/\s+/g, " ").trim().replace(/`/g, "'");
  return inner ? `\`${inner}\`` : "";
}

function raw(node) {
  if (!node) return "";
  if (node.nodeType === 3) return String(node.nodeValue || "");
  if (node.nodeType !== 1 || skipped(node)) return "";
  if (node.tagName === "BR") return "\n";
  return [...(node.childNodes || [])].map((child) => raw(child)).join("");
}

function skipped(node) {
  return SKIPPED.has(node.tagName) || node.getAttribute("data-markdown-copy") === "exclude";
}

function underlined(node) {
  if (node.tagName !== "SPAN") return false;
  return /text-decoration(?:-line)?\s*:\s*[^;]*underline/i.test(node.getAttribute("style") || "");
}

function isList(node) {
  return node?.nodeType === 1 && (node.tagName === "UL" || node.tagName === "OL" || node.getAttribute("role") === "list");
}

function isBlock(node) {
  if (node?.nodeType !== 1 || skipped(node)) return false;
  const tag = node.tagName;
  return isList(node) || ["P", "DIV", "BLOCKQUOTE", "PRE", "HR", "TABLE", "SECTION", "H1", "H2", "H3", "H4", "H5", "H6"].includes(tag);
}

function hasBlock(node) {
  return elementChildren(node).some((child) => isBlock(child) || hasBlock(child));
}

function elementChildren(node) {
  return [...(node.childNodes || [])].filter((child) => child.nodeType === 1);
}

function tidyInline(value) {
  return String(value || "").replace(/\s*\n\s*/g, " ").replace(/[ \t]{2,}/g, " ").trim();
}

function tidy(value) {
  return String(value || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
