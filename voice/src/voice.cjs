#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const HOST = "esone.qiu@10.32.62.172";
const APP_DIR = path.join(os.homedir(), "Library", "Application Support", "voice-bridge");
const SOCKET_PATH = path.join(APP_DIR, "control.sock");
const CREDENTIALS_PATH = path.join(os.homedir(), ".config", "voice-bridge", "credentials");
const CONFIG_PATH = path.join(os.homedir(), ".config", "voice-bridge", "config");
const MAX_FRAME = 1024 * 1024;
const allowedCommands = new Set(["status", "hangup", "unlock", "reload"]);

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function run(command, args, options = {}) {
  const spawnOptions = { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] };
  if (options.input !== undefined) spawnOptions.input = options.input;
  const result = spawnSync(command, args, spawnOptions);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (result.stdout) process.stdout.write(result.stdout);
    throw new Error(`${command}_failed`);
  }
  return result.stdout ?? "";
}

function parseKeyValueFile(text) {
  const values = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) throw new Error("config_invalid");
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (Object.hasOwn(values, key)) throw new Error("config_invalid");
    values[key] = value;
  }
  return values;
}

function readConfig() {
  const values = parseKeyValueFile(fs.readFileSync(CONFIG_PATH, "utf8"));
  if (values.RC_VOICE_SERVER_URL !== "https://platform.ringcentral.com") {
    throw new Error("config_server_not_allowed");
  }
  if (!values.VOICE_OWNER_EXTENSION || !values.VOICE_OWNER_NUMBER) {
    throw new Error("config_owner_missing");
  }
  return {
    ownerExtension: values.VOICE_OWNER_EXTENSION,
    ownerNumber: values.VOICE_OWNER_NUMBER,
  };
}

function readCredentials() {
  const stat = fs.statSync(CREDENTIALS_PATH);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error("credentials_permissions_invalid");
  }
  const values = parseKeyValueFile(fs.readFileSync(CREDENTIALS_PATH, "utf8"));
  const credentials = {
    clientId: values.RC_VOICE_CLIENT_ID,
    clientSecret: values.RC_VOICE_CLIENT_SECRET,
    jwt: values.RC_VOICE_JWT,
  };
  if (Object.values(credentials).some((value) => typeof value !== "string" || !value)) {
    throw new Error("credentials_missing");
  }
  return credentials;
}

function writeNativeMessage(message) {
  const payload = Buffer.from(JSON.stringify(message));
  if (payload.length > MAX_FRAME) throw new Error("native_message_too_large");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

function startNativeHost() {
  fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(APP_DIR, 0o700);
  try {
    const socketStat = fs.lstatSync(SOCKET_PATH);
    if (!socketStat.isSocket()) throw new Error("control_path_not_socket");
    fs.unlinkSync(SOCKET_PATH);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const pending = new Map();
  let input = Buffer.alloc(0);
  process.stdin.on("data", (chunk) => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 4) {
      const length = input.readUInt32LE(0);
      if (length > MAX_FRAME) {
        process.exitCode = 1;
        process.stdin.destroy();
        return;
      }
      if (input.length < 4 + length) return;
      const payload = input.subarray(4, 4 + length);
      input = input.subarray(4 + length);
      try {
        const reply = JSON.parse(payload.toString("utf8"));
        if (reply?.type === "voice-bridge-bootstrap" && typeof reply.id === "string") {
          try {
            writeNativeMessage({
              type: "voice-bridge-bootstrap-result",
              id: reply.id,
              result: {
                ok: true,
                credentials: readCredentials(),
                config: readConfig(),
              },
            });
          } catch (error) {
            writeNativeMessage({
              type: "voice-bridge-bootstrap-result",
              id: reply.id,
              result: { ok: false, error: error.message || "local_config_invalid" },
            });
          }
          continue;
        }
        const request = pending.get(reply.id);
        if (!request) continue;
        pending.delete(reply.id);
        clearTimeout(request.timeout);
        request.socket.end(`${JSON.stringify(reply.result ?? { ok: false, error: "empty_response" })}\n`);
      } catch {
        process.exitCode = 1;
      }
    }
  });
  let server;
  process.stdin.on("end", () => {
    for (const request of pending.values()) {
      clearTimeout(request.timeout);
      request.socket.end('{"ok":false,"error":"native_host_disconnected"}\n');
    }
    pending.clear();
    server?.close();
    try {
      fs.unlinkSync(SOCKET_PATH);
    } catch {}
  });

  server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk;
      if (data.length > 4096) {
        socket.destroy();
        return;
      }
      const newline = data.indexOf("\n");
      if (newline < 0) return;
      socket.removeAllListeners("data");
      try {
        const request = JSON.parse(data.slice(0, newline));
        if (!request || typeof request.id !== "string" || !allowedCommands.has(request.command)) {
          socket.end('{"ok":false,"error":"unsupported_command"}\n');
          return;
        }
        const message = { id: request.id, command: request.command };
        if (request.command === "unlock") {
          try {
            message.credentials = readCredentials();
            message.config = readConfig();
          } catch (error) {
            socket.end(`${JSON.stringify({ ok: false, error: error.message || "local_config_invalid" })}\n`);
            return;
          }
        }
        const timeout = setTimeout(() => {
          pending.delete(request.id);
          socket.end('{"ok":false,"error":"extension_timeout"}\n');
        }, 60000);
        pending.set(request.id, { socket, timeout });
        writeNativeMessage(message);
      } catch {
        socket.end('{"ok":false,"error":"invalid_request"}\n');
      }
    });
  });
  server.listen(SOCKET_PATH, () => fs.chmodSync(SOCKET_PATH, 0o600));
  server.on("error", () => {
    process.exitCode = 1;
    process.stdin.destroy();
  });
}

function sendLocalCommand(command) {
  if (!allowedCommands.has(command)) throw new Error("unsupported_command");
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const socket = net.createConnection(SOCKET_PATH);
    let response = "";
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("extension_timeout"));
    }, 62000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ id, command })}\n`));
    socket.on("data", (chunk) => {
      response += chunk;
      if (response.length > 4096) {
        clearTimeout(timeout);
        socket.destroy();
        reject(new Error("response_too_large"));
        return;
      }
      const newline = response.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timeout);
      try {
        resolve(JSON.parse(response.slice(0, newline)));
      } catch {
        reject(new Error("invalid_extension_response"));
      }
      socket.end();
    });
    socket.on("error", () => {
      clearTimeout(timeout);
      reject(new Error("native_host_unavailable"));
    });
  });
}

function extensionId(extensionDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, "manifest.json"), "utf8"));
  if (typeof manifest.key !== "string") throw new Error("extension_key_missing");
  const digest = crypto.createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest();
  return [...digest.subarray(0, 16)]
    .map((byte) => `${String.fromCharCode(97 + (byte >> 4))}${String.fromCharCode(97 + (byte & 15))}`)
    .join("");
}

function sshPython(sshOptions, source) {
  return run("ssh", [...sshOptions, HOST, "python3", "-"], { input: source });
}

function remoteManifestMode(sshOptions) {
  const output = sshPython(sshOptions, `
import json, os
path = os.path.expanduser("~/voice-bridge/extension/manifest.json")
if not os.path.exists(path):
    print("missing")
else:
    data = json.load(open(path))
    print("keyed" if data.get("key") else "keyless")
`);
  const mode = output.trim().split(/\s+/).pop();
  if (mode !== "missing" && mode !== "keyed" && mode !== "keyless") {
    throw new Error("remote_manifest_unreadable");
  }
  return mode;
}

function stageExtension(extensionDir, keepKey) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "voice-ext-"));
  const staging = path.join(parent, "extension");
  fs.cpSync(extensionDir, staging, { recursive: true });
  if (!keepKey) {
    const manifestPath = path.join(staging, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    delete manifest.key;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return staging;
}

function deploy() {
  const binary = process.execPath;
  const extensionDir = path.join(path.dirname(binary), "extension");
  const scriptsDir = path.resolve(path.dirname(binary), "..", "scripts");
  if (!fs.existsSync(binary) || !fs.existsSync(extensionDir)) throw new Error("build_artifacts_missing");
  const id = extensionId(extensionDir);
  const sshOptions = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
  const mode = remoteManifestMode(sshOptions);
  const keepKey = mode !== "keyless";
  const staging = stageExtension(extensionDir, keepKey);
  const origin = keepKey ? `chrome-extension://${id}/` : "";
  try {
    run("ssh", [...sshOptions, HOST, 'mkdir -p "$HOME/voice-bridge/bin" "$HOME/voice-bridge/native-host" "$HOME/voice-bridge/logs" "$HOME/.config/voice-bridge" "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts" "$HOME/Library/LaunchAgents" && chmod 700 "$HOME/voice-bridge" "$HOME/voice-bridge/bin" "$HOME/voice-bridge/native-host" "$HOME/voice-bridge/logs" "$HOME/.config/voice-bridge" && if [ ! -f "$HOME/.config/voice-bridge/config" ]; then umask 077; printf "%s\\n" "RC_VOICE_SERVER_URL=https://platform.ringcentral.com" "VOICE_OWNER_EXTENSION=121" "VOICE_OWNER_NUMBER=+8613489991340" "VOICE_DOTS_CONNECT_TIMEOUT_MS=30000" > "$HOME/.config/voice-bridge/config"; fi']);
    run("scp", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-r", staging, `${HOST}:voice-bridge/`]);
    run("scp", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", binary, `${HOST}:voice-bridge/bin/voice.new`]);
    run("scp", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", path.join(scriptsDir, "voice-watchdog.sh"), `${HOST}:voice-bridge/bin/voice-watchdog.new`]);
    run("scp", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", path.join(scriptsDir, "install-watchdog.sh"), `${HOST}:voice-bridge/bin/install-watchdog.new`]);
    run("ssh", [...sshOptions, HOST, 'chmod 700 "$HOME/voice-bridge/bin/voice.new" "$HOME/voice-bridge/bin/voice-watchdog.new" "$HOME/voice-bridge/bin/install-watchdog.new" && mv "$HOME/voice-bridge/bin/voice-watchdog.new" "$HOME/voice-bridge/bin/voice-watchdog" && mv "$HOME/voice-bridge/bin/install-watchdog.new" "$HOME/voice-bridge/bin/install-watchdog" && mv "$HOME/voice-bridge/bin/voice.new" "$HOME/voice-bridge/bin/voice" && printf \'#!/bin/sh\\nexec "%s/voice-bridge/bin/voice" native-host\\n\' "$HOME" > "$HOME/voice-bridge/native-host/voice-native-host" && chmod 700 "$HOME/voice-bridge/native-host/voice-native-host" && rm -f "$HOME/voice-bridge/extension/relay.html" "$HOME/voice-bridge/extension/relay.css" "$HOME/voice-bridge/extension/relay.js" "$HOME/voice-bridge/extension/relay-core.mjs"']);
    const hostUpdate = sshPython(sshOptions, `
import json, os
home = os.path.expanduser("~")
extra = ${JSON.stringify(origin)}
voice_path = os.path.join(home, "Library/Application Support/Google/Chrome/NativeMessagingHosts/com.ringcentral.voice_bridge.json")
chat_path = os.path.join(home, "Library/Application Support/Google/Chrome/NativeMessagingHosts/com.ringcentral.chat_bridge.json")
host_path = os.path.join(home, "voice-bridge/native-host/voice-native-host")

def load_origins(path):
    if not os.path.exists(path):
        return []
    with open(path) as handle:
        data = json.load(handle)
    origins = data.get("allowed_origins") or []
    return [item for item in origins if isinstance(item, str)]

def write_voice(origins):
    doc = {
        "name": "com.ringcentral.voice_bridge",
        "description": "RingCentral Voice Bridge native host",
        "path": host_path,
        "type": "stdio",
        "allowed_origins": origins,
    }
    os.makedirs(os.path.dirname(voice_path), exist_ok=True)
    with open(voice_path, "w") as handle:
        json.dump(doc, handle, separators=(",", ":"))
        handle.write(chr(10))
    os.chmod(voice_path, 0o600)

origins = load_origins(voice_path)
if extra and extra not in origins:
    origins.append(extra)
if not origins:
    raise SystemExit("native_host_origins_missing")
write_voice(origins)
if extra and os.path.exists(chat_path):
    with open(chat_path) as handle:
        chat = json.load(handle)
    chat_origins = [item for item in (chat.get("allowed_origins") or []) if isinstance(item, str)]
    if extra not in chat_origins:
        chat_origins.append(extra)
        chat["allowed_origins"] = chat_origins
        with open(chat_path, "w") as handle:
            json.dump(chat, handle, separators=(",", ":"))
            handle.write(chr(10))
        os.chmod(chat_path, 0o600)
print("origins=" + str(len(origins)))
`);
    if (!/^origins=\d+\s*$/.test(hostUpdate.trim())) throw new Error("native_host_update_failed");
    run("ssh", [...sshOptions, HOST, '"$HOME/voice-bridge/bin/install-watchdog"']);
  } finally {
    fs.rmSync(path.dirname(staging), { recursive: true, force: true });
  }
  process.stdout.write(`Deployed extension (${keepKey ? "keyed" : "keyless"}), CLI, and Chrome watchdog to ${HOST}. The extension auto-restores registration from the protected credentials file when loaded.\n`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "native-host") return startNativeHost();
  if (args[0] === "host" && allowedCommands.has(args[1])) {
    const response = await sendLocalCommand(args[1]);
    const output = args[1] === "reload" ? response : response.status ?? response;
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (!response.ok) process.exitCode = 1;
    return;
  }
  const command = args[0];
  if (command === "deploy" || command === "status" || command === "hangup" || command === "unlock" || command === "reload") {
    if (command === "deploy") return deploy();
    const result = run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", HOST, `"$HOME/voice-bridge/bin/voice" host ${command}`]);
    process.stdout.write(result);
    return;
  }
  fail("Usage: voice {deploy|status|hangup|unlock|reload} (build with npm --prefix voice run build)");
}

main().catch((error) => fail(error.message || "voice_command_failed"));
