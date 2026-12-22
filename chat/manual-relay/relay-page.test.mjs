import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const chromeBinary = "/Users/Esone/Library/Caches/ms-playwright/chromium-1260/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function connectCdp(url) {
  const ws = new WebSocket(url);
  let next = 0;
  const pending = new Map();
  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("cdp websocket timeout"));
    }, 4000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("cdp websocket failed"));
    }, { once: true });
  });
  ws.addEventListener("message", (event) => {
    const data = JSON.parse(event.data.toString());
    const resolve = pending.get(data.id);
    if (!resolve) return;
    pending.delete(data.id);
    resolve(data);
  });
  return {
    async send(method, params = {}) {
      await opened;
      const id = ++next;
      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`cdp timeout ${method}`));
        }, 8000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          if (message.error) reject(new Error(`${method} ${JSON.stringify(message.error)}`));
          else resolve(message.result);
        });
      });
      ws.send(JSON.stringify({ id, method, params }));
      return result;
    },
    close() {
      ws.close();
    },
  };
}

async function targets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`target list ${response.status}`);
  return response.json();
}

async function waitFor(check, timeout = 10000) {
  const started = Date.now();
  let lastError = new Error("timeout");
  while (Date.now() - started < timeout) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw lastError;
}

async function extensionId(port) {
  const list = await targets(port);
  for (const item of list.filter((entry) => entry.type === "service_worker" && entry.webSocketDebuggerUrl)) {
    const client = await connectCdp(item.webSocketDebuggerUrl);
    try {
      const result = await client.send("Runtime.evaluate", {
        expression: "chrome.runtime.getManifest().name",
        returnByValue: true,
      });
      if (result.result?.value === "本地手动中转原型") return item.url.split("/")[2];
    } catch {
      // A worker can shut down between listing and attaching.
    } finally {
      client.close();
    }
  }
  return "";
}

async function evalIn(wsUrl, expression) {
  const client = await connectCdp(wsUrl);
  try {
    const result = await client.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "evaluate failed");
    }
    return result.result?.value;
  } finally {
    client.close();
  }
}

test("manual relay page confirms only explicit local submissions", { timeout: 40000 }, async () => {
  const profile = await mkdtemp(join(tmpdir(), "manual-relay-"));
  let chrome;
  const watchdog = setTimeout(() => {
    if (chrome?.pid) {
      try {
        process.kill(-chrome.pid, "SIGKILL");
      } catch {
        chrome.kill("SIGKILL");
      }
    }
  }, 30000);
  try {
    chrome = spawn(chromeBinary, [
      `--user-data-dir=${profile}`,
      `--load-extension=${root}`,
      `--disable-extensions-except=${root}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--use-mock-keychain",
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--remote-allow-origins=*",
      "about:blank",
    ], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    chrome.stdout.on("data", () => {});
    chrome.stderr.on("data", () => {});
    const debugPort = Number(await waitFor(async () => {
      const raw = await readFile(join(profile, "DevToolsActivePort"), "utf8");
      return raw.split("\n")[0].trim();
    }));
    const id = await waitFor(() => extensionId(debugPort));
    const versionResponse = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(4000) });
    const version = await versionResponse.json();
    const browser = await connectCdp(version.webSocketDebuggerUrl);
    let targetId = "";
    try {
      const created = await browser.send("Target.createTarget", { url: `chrome-extension://${id}/relay.html` });
      targetId = created.targetId;
    } finally {
      browser.close();
    }
    const page = await waitFor(async () => {
      const list = await targets(debugPort);
      return list.find((item) => item.id === targetId && item.webSocketDebuggerUrl);
    });
    await waitFor(() => evalIn(page.webSocketDebuggerUrl, "document.body.dataset.ready === 'true' ? true : ''"));
    const beforeReload = await evalIn(page.webSocketDebuggerUrl, `(() => {
      const status = () => document.querySelector("#form-status").textContent;
      const queue = () => document.querySelectorAll("#queue li").length;
      const setText = (value) => {
        const field = document.querySelector("#text");
        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const submit = async () => {
        const previous = status();
        document.querySelector("#composer").requestSubmit();
        const started = Date.now();
        while (Date.now() - started < 1000) {
          if (status() && status() !== previous) return status();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return status();
      };
      return (async () => {
        const report = [];
        report.push({ step: "default", enabled: document.querySelector("#enabled").checked, queue: queue() });
        report.push({ step: "disabled-submit", status: await submit(), queue: queue() });
        const toggle = document.querySelector("#enabled");
        toggle.checked = true;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
        setText("   ");
        report.push({ step: "empty", status: await submit(), queue: queue(), confirmDisabled: document.querySelector("#confirm").disabled });
        setText("alpha");
        report.push({
          step: "preview",
          direction: document.querySelector("#preview-direction").textContent,
          text: document.querySelector("#preview-text").textContent,
          confirmDisabled: document.querySelector("#confirm").disabled,
        });
        report.push({ step: "confirm", status: await submit(), queue: queue() });
        report.push({ step: "same-button", status: await submit(), queue: queue() });
        setText("alpha");
        report.push({ step: "same-text", status: await submit(), queue: queue() });
        setText("beta");
        document.querySelector("#cancel").click();
        report.push({ step: "cancel", queue: queue(), text: document.querySelector("#text").value, status: status() });
        document.querySelector("#queue button").click();
        const started = Date.now();
        while (Date.now() - started < 1000 && !status().includes("复制")) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        report.push({
          step: "copy",
          queue: queue(),
          status: status(),
          fallbackHidden: document.querySelector("#copy-fallback").hidden,
        });
        return report;
      })();
    })()`);

    assert.equal(beforeReload.find((item) => item.step === "default").enabled, false);
    assert.equal(beforeReload.find((item) => item.step === "default").queue, 0);
    assert.equal(beforeReload.find((item) => item.step === "disabled-submit").queue, 0);
    assert.match(beforeReload.find((item) => item.step === "disabled-submit").status, /没启用/);
    const empty = beforeReload.find((item) => item.step === "empty");
    assert.equal(empty.queue, 0);
    assert.equal(empty.confirmDisabled, true);
    assert.match(empty.status, /空文本/);
    const shown = beforeReload.find((item) => item.step === "preview");
    assert.equal(shown.direction, "来源：你从 Dot 复制后粘贴");
    assert.equal(shown.text, "alpha");
    assert.equal(shown.confirmDisabled, false);
    assert.equal(beforeReload.find((item) => item.step === "confirm").queue, 1);
    assert.equal(beforeReload.find((item) => item.step === "same-button").queue, 1);
    assert.match(beforeReload.find((item) => item.step === "same-button").status, /已经放入队列/);
    assert.equal(beforeReload.find((item) => item.step === "same-text").queue, 2);
    assert.equal(beforeReload.find((item) => item.step === "cancel").queue, 2);
    assert.equal(beforeReload.find((item) => item.step === "cancel").text, "");
    assert.equal(beforeReload.find((item) => item.step === "copy").queue, 2);
    assert.match(beforeReload.find((item) => item.step === "copy").status, /复制/);

    const reloader = await connectCdp(page.webSocketDebuggerUrl);
    try {
      await reloader.send("Page.reload");
    } finally {
      reloader.close();
    }
    const reopened = await waitFor(async () => {
      const list = await targets(debugPort);
      const current = list.find((item) => item.type === "page" && String(item.url).endsWith("/relay.html"));
      if (!current?.webSocketDebuggerUrl) return null;
      const ready = await evalIn(current.webSocketDebuggerUrl, "document.body.dataset.ready === 'true' ? document.querySelectorAll('#queue li').length + ':' + document.querySelector('#text').value : ''");
      return ready === "2:" ? ready : null;
    });
    assert.equal(reopened, "2:");
  } finally {
    clearTimeout(watchdog);
    if (chrome) {
      try {
        process.kill(-chrome.pid, "SIGTERM");
      } catch {
        chrome.kill("SIGTERM");
      }
      await Promise.race([
        new Promise((resolve) => chrome.once("exit", resolve)),
        delay(2000).then(() => {
          try {
            process.kill(-chrome.pid, "SIGKILL");
          } catch {
            chrome.kill("SIGKILL");
          }
        }),
      ]);
    }
    await rm(profile, { recursive: true, force: true });
  }
});
