import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { plainText, rcMarkup } from "../extension/rc-markup.mjs";
import { matchSubmission, mergeReads, richerText } from "../extension/chat-dots.mjs";

function text(value) {
  return { nodeType: 3, nodeValue: value, childNodes: [] };
}

function el(tag, attrs = {}, children = []) {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs,
    childNodes: children,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
  };
}

test("dots structure becomes ringcentral chat source", () => {
  const root = el("DIV", {}, [
    el("P", {}, [text("刚看到两个下周会议的事需要你定一下：")]),
    el("UL", {}, [
      el("LI", {}, [el("P", {}, [text("Barry 来 drive agenda。")])]),
      el("LI", {}, [el("P", {}, [
        text("Fred 想请假，"),
        el("A", { href: "https://example.test/weekly" }, [text("周会")]),
        text("还在。"),
        el("SVG", { "data-markdown-copy": "exclude" }, [text("忽略")]),
      ])]),
    ]),
    el("P", {}, [text("如果这两项都确定了，我可以直接帮你调整日历。")]),
  ]);
  assert.equal(rcMarkup(root), [
    "刚看到两个下周会议的事需要你定一下：",
    "* Barry 来 drive agenda。",
    "* Fred 想请假，[周会](https://example.test/weekly)还在。",
    "如果这两项都确定了，我可以直接帮你调整日历。",
  ].join("\n"));
  assert.equal(plainText(root).includes("https://example.test"), false);
});

test("bold, underline, code, quote, rule, and numbered list keep their source", () => {
  const root = el("DIV", {}, [
    el("P", {}, [
      text("前 "),
      el("STRONG", {}, [text("加粗")]),
      text(" "),
      el("SPAN", { style: "text-decoration: underline" }, [text("下划线")]),
      text(" "),
      el("CODE", {}, [text("红")]),
    ]),
    el("BLOCKQUOTE", {}, [el("P", {}, [text("引用文本")])]),
    el("HR", {}),
    el("OL", {}, [el("LI", {}, [text("数字列表")])]),
  ]);
  assert.equal(rcMarkup(root), [
    "前 **加粗** __下划线__ `红`",
    "> 引用文本",
    "----",
    "1. 数字列表",
  ].join("\n"));
});

test("unsafe links stay as text and a rendered page still confirms the submitted plain text", () => {
  const root = el("P", {}, [
    el("A", { href: "javascript:alert(1)" }, [text("点我")]),
  ]);
  assert.equal(rcMarkup(root), "点我");
  assert.deepEqual(matchSubmission(["old"], [
    { id: "new", origin: "user", text: "[周会](https://example.test/weekly)", plain: "周会" },
  ], "周会"), { ok: true, id: "new" });
});

test("dom markup wins over a flattened storage copy, and storage markup wins over flat dom text", () => {
  const id = `${"a".repeat(40)}`;
  const markup = "* Barry 来 drive agenda。\n* Fred [周会](https://example.test/weekly)";
  const flat = "Barry 来 drive agenda。 Fred 周会";
  assert.equal(richerText(markup, flat), markup);
  assert.equal(richerText(flat, markup), markup);
  const merged = mergeReads(
    [{ id, origin: "dot", text: flat, author: "", sentAt: "" }],
    [{ id, origin: "dot", text: markup, plain: flat, author: "十三", sentAt: "2026-12-23T02:00:00.000Z" }],
  );
  assert.equal(merged[0].text, markup);
  assert.equal(merged[0].plain, flat);
});

test("the extension build ships the markup reader", async () => {
  const build = await readFile(new URL("../scripts/build.mjs", import.meta.url), "utf8");
  const fallback = await readFile(new URL("../extension/chat-inject-fallback.js", import.meta.url), "utf8");
  assert.match(build, /rc-markup\.mjs/);
  assert.match(fallback, /function rcMarkup/);
  assert.doesNotMatch(fallback, /querySelectorAll\("\[data-fit-line\]"\)/);
});
