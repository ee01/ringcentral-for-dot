import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const local = join(root, ".local");
const dist = join(root, "dist");
const extensionOut = join(dist, "extension");
const identityPath = join(local, "extension-identity.json");
const sourceManifest = JSON.parse(await readFile(join(root, "extension", "manifest.json"), "utf8"));

await mkdir(local, { recursive: true, mode: 0o700 });
await mkdir(extensionOut, { recursive: true });
for (const stale of ["relay.html", "relay.css", "relay.js", "relay-core.mjs"]) {
  await rm(join(extensionOut, stale), { force: true });
}

let identity;
try {
  identity = JSON.parse(await readFile(identityPath, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  identity = {
    publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  await writeFile(identityPath, `${JSON.stringify(identity)}\n`, { mode: 0o600, flag: "wx" });
}
await chmod(identityPath, 0o600);
const extensionDigest = createHash("sha256").update(Buffer.from(identity.publicKey, "base64")).digest();
const extensionId = [...extensionDigest.subarray(0, 16)]
  .map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)))
  .join("");

sourceManifest.key = identity.publicKey;
await writeFile(join(extensionOut, "manifest.json"), `${JSON.stringify(sourceManifest, null, 2)}\n`);
await copyFile(join(root, "extension", "service-worker.js"), join(extensionOut, "service-worker.js"));
await copyFile(join(root, "extension", "offscreen.html"), join(extensionOut, "offscreen.html"));
await copyFile(join(root, "extension", "dots-content.js"), join(extensionOut, "dots-content.js"));
await copyFile(join(root, "extension", "dots-main.js"), join(extensionOut, "dots-main.js"));
await copyFile(join(root, "extension", "bridge-protocol.js"), join(extensionOut, "bridge-protocol.js"));
await copyFile(join(root, "extension", "chat-dots.mjs"), join(extensionOut, "chat-dots.mjs"));
await copyFile(join(root, "extension", "rc-markup.mjs"), join(extensionOut, "rc-markup.mjs"));
await copyFile(join(root, "extension", "sync-queue.mjs"), join(extensionOut, "sync-queue.mjs"));
await copyFile(join(root, "extension", "debug-read.mjs"), join(extensionOut, "debug-read.mjs"));
await copyFile(join(root, "extension", "debug-queue.mjs"), join(extensionOut, "debug-queue.mjs"));
await copyFile(join(root, "extension", "debug-content.js"), join(extensionOut, "debug-content.js"));
await copyFile(join(root, "extension", "debug-page.mjs"), join(extensionOut, "debug-page.mjs"));
await copyFile(join(root, "extension", "debug-popup.js"), join(extensionOut, "debug-popup.js"));
await copyFile(join(root, "extension", "dots-messaging.mjs"), join(extensionOut, "dots-messaging.mjs"));
await copyFile(join(root, "extension", "dots-tab-prep.mjs"), join(extensionOut, "dots-tab-prep.mjs"));
await copyFile(join(root, "extension", "chat-composer.mjs"), join(extensionOut, "chat-composer.mjs"));
await copyFile(join(root, "extension", "chat-inject-fallback.js"), join(extensionOut, "chat-inject-fallback.js"));
await copyFile(join(root, "extension", "dots-inject.mjs"), join(extensionOut, "dots-inject.mjs"));
await copyFile(join(root, "extension", "chat-dots-worker.js"), join(extensionOut, "chat-dots-worker.js"));
await copyFile(join(root, "extension", "chat-dom.js"), join(extensionOut, "chat-dom.js"));
await copyFile(join(root, "extension", "chat-read.js"), join(extensionOut, "chat-read.js"));
await copyFile(join(root, "extension", "chat-storage.js"), join(extensionOut, "chat-storage.js"));
await copyFile(join(root, "extension", "popup.html"), join(extensionOut, "popup.html"));
await copyFile(join(root, "extension", "popup.css"), join(extensionOut, "popup.css"));
await copyFile(join(root, "extension", "popup.js"), join(extensionOut, "popup.js"));
await cp(join(root, "extension", "icons"), join(extensionOut, "icons"), { recursive: true });
await build({
  entryPoints: [join(root, "extension", "offscreen.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome116",
  outfile: join(extensionOut, "offscreen.js"),
});
await writeFile(join(dist, "extension-id.txt"), `${extensionId}\n`);

const pkgBin = join(root, "node_modules", "@yao-pkg", "pkg", "lib-es5", "bin.js");
const executable = join(dist, "voice");
const packaged = spawnSync(process.execPath, [
  pkgBin,
  "--targets",
  "node24-macos-arm64",
  "--sea",
  join(root, "src", "voice.cjs"),
  "--output",
  executable,
], { cwd: root, encoding: "utf8" });
if (packaged.status !== 0) {
  process.stderr.write(packaged.stderr || packaged.stdout || "Could not package voice CLI.\n");
  process.exit(packaged.status ?? 1);
}
await chmod(executable, 0o700);
process.stdout.write(`Built extension ${extensionId} and standalone voice CLI.\n`);
