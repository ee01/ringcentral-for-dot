import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../src/voice.cjs", import.meta.url), "utf8");

test("deploy does not replace the native host allow list with only the keyed id", () => {
  assert.match(source, /keyless/);
  assert.match(source, /allowed_origins/);
  assert.doesNotMatch(source, /allowed_origins":\["chrome-extension:\/\/%s\/"\]/);
  assert.match(source, /delete manifest\.key/);
});
