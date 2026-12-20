import { readFile, readdir } from "node:fs/promises";
import { z } from "zod";
const manifest = z
  .object({
    name: z.literal("ringcentral-dot-bridge"),
    version: z.literal("0.1.0"),
    description: z.string().min(1),
  })
  .passthrough();
manifest.parse(JSON.parse(await readFile("plugin/plugin.json", "utf8")));
const mcp = JSON.parse(await readFile("plugin/mcp.json", "utf8"));
const config = mcp.mcpServers["ringcentral-dot-bridge"];
z.object({ type: z.literal("streamable-http"), url: z.string().url() })
  .strict()
  .parse(config);
if (!config.url.startsWith("https://"))
  throw new Error("HTTPS MCP endpoint required");
const roots = [
  "src",
  "tests",
  "plugin",
  "docs",
  "migrations",
  ".github",
  "scripts",
];
let files = 0;
async function walk(path: string) {
  for (const e of await readdir(path, { withFileTypes: true })) {
    const p = path + "/" + e.name;
    if (e.isDirectory()) await walk(p);
    else {
      const s = await readFile(p, "utf8");
      if (
        /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(s) ||
        /\bsk-(?:proj-)?[A-Za-z0-9_-]{30,}/.test(s)
      )
        throw new Error("potential secret in " + p);
      if (!p.endsWith(".md") && s.split("\n").some((l) => /[\t ]+$/.test(l)))
        throw new Error("trailing whitespace in " + p);
      files++;
    }
  }
}
for (const p of roots) await walk(p);
console.info(
  `Artifact/schema/basic secret-pattern checks passed for ${files} files. This is not a full DLP/security audit.`,
);
