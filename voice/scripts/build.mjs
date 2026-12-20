import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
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
