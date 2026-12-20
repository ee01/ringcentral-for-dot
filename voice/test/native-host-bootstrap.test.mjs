import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const hostScript = fileURLToPath(new URL("../src/voice.cjs", import.meta.url));

test("native host returns the protected local credentials only for a bootstrap request", async () => {
  const home = await mkdtemp("/tmp/vb-");
  const configDir = join(home, ".config", "voice-bridge");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const credentialsPath = join(configDir, "credentials");
  await writeFile(
    credentialsPath,
    "RC_VOICE_CLIENT_ID=test-client\nRC_VOICE_CLIENT_SECRET=test-secret\nRC_VOICE_JWT=test-jwt\n",
    { mode: 0o600 },
  );
  await chmod(credentialsPath, 0o600);
  await writeFile(
    join(configDir, "config"),
    "RC_VOICE_SERVER_URL=https://platform.ringcentral.com\nVOICE_OWNER_EXTENSION=121\nVOICE_OWNER_NUMBER=+8613489991340\n",
    { mode: 0o600 },
  );

  const child = spawn(process.execPath, [hostScript, "native-host"], {
    env: { ...process.env, HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const socketPath = join(home, "Library", "Application Support", "voice-bridge", "control.sock");
    let socketReady = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        await stat(socketPath);
        socketReady = true;
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    assert.equal(socketReady, true, stderr);

    const response = new Promise((resolve, reject) => {
      let output = Buffer.alloc(0);
      const timeout = setTimeout(() => reject(new Error(`native host bootstrap timed out: ${stderr}`)), 3000);
      child.stdout.on("data", (chunk) => {
        output = Buffer.concat([output, chunk]);
        if (output.length < 4) return;
        const length = output.readUInt32LE(0);
        if (output.length < length + 4) return;
        clearTimeout(timeout);
        resolve(JSON.parse(output.subarray(4, length + 4).toString("utf8")));
      });
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });

    const payload = Buffer.from(JSON.stringify({ type: "voice-bridge-bootstrap", id: "request-1" }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    child.stdin.write(Buffer.concat([header, payload]));

    const message = await response;
    assert.equal(message.type, "voice-bridge-bootstrap-result");
    assert.equal(message.id, "request-1");
    assert.equal(message.result.ok, true);
    assert.equal(message.result.credentials.clientSecret, "test-secret");
    assert.equal(message.result.config.ownerExtension, "121");

    const reloadRequest = new Promise((resolve, reject) => {
      let output = Buffer.alloc(0);
      const timeout = setTimeout(() => reject(new Error(`native host reload timed out: ${stderr}`)), 3000);
      const onData = (chunk) => {
        output = Buffer.concat([output, chunk]);
        if (output.length < 4) return;
        const length = output.readUInt32LE(0);
        if (output.length < length + 4) return;
        clearTimeout(timeout);
        child.stdout.off("data", onData);
        resolve(JSON.parse(output.subarray(4, length + 4).toString("utf8")));
      };
      child.stdout.on("data", onData);
    });
    const socket = net.createConnection(socketPath);
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(`${JSON.stringify({ id: "request-2", command: "reload" })}\n`);
    const nativeMessage = await reloadRequest;
    socket.end();
    assert.deepEqual(nativeMessage, { id: "request-2", command: "reload" });
  } finally {
    child.stdin.end();
    child.kill();
    await rm(home, { recursive: true, force: true });
  }
});
