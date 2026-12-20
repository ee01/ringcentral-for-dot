import { describe, it, expect } from "vitest";
import { Vault, equal } from "../../src/crypto.js";
import {
  publicIP,
  resolvePublic,
  publicPost,
  callbackURL,
  signedHeaders,
  Callbacks,
} from "../../src/mcp/callback.js";
import { Webhook } from "standardwebhooks";
import { splitText } from "../../src/bridge.js";
import { fixtureConfig, event, signingSecret } from "../fixtures/config.js";
import { inboundCandidate, verifyMessage } from "../../src/policy/admission.js";
import { RingCentral, ProviderError } from "../../src/ringcentral/client.js";
import { loadConfig } from "../../src/config.js";
import { generateKeyPair, SignJWT } from "jose";
import { OAuth } from "../../src/auth/oauth.js";
describe("encryption and input boundaries", () => {
  it("authenticated ciphertext, tamper detection and old-key rotation", () => {
    const a = new Vault("v1", Buffer.alloc(32, 1).toString("base64"));
    const b = new Vault("v2", Buffer.alloc(32, 2).toString("base64"), {
      v1: Buffer.alloc(32, 1).toString("base64"),
    });
    const s = a.encrypt("私聊🔐");
    expect(s).not.toContain("私聊");
    expect(b.decrypt(s)).toBe("私聊🔐");
    expect(() => b.decrypt(s + "AA")).toThrow();
    expect(equal("a", "a")).toBe(true);
    expect(equal("a", "ab")).toBe(false);
  });
  it("configuration rejects unsafe defaults without printing values", () => {
    expect(() =>
      loadConfig({ RC_BOT_ACCESS_TOKEN: "must-never-echo" }),
    ).toThrow(/Invalid configuration fields/);
    try {
      loadConfig({ RC_BOT_ACCESS_TOKEN: "must-never-echo" });
    } catch (e) {
      expect(String(e)).not.toContain("must-never-echo");
    }
  });
  it("Unicode parts preserve graphemes and text exactly", () => {
    const s = "A👨‍👩‍👧‍👦e\u0301你好";
    const p = splitText(s, 12);
    expect(p.join("")).toBe(s);
    expect(p.every((x) => x.length <= 12)).toBe(true);
    expect(() => splitText("👨‍👩‍👧‍👦", 1)).toThrow();
  });
});
describe("callback security", () => {
  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "192.168.0.1",
    "::1",
    "::",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "224.0.0.1",
    "100.64.0.1",
    "192.0.2.1",
  ])("blocks %s", (ip) => expect(publicIP(ip)).toBe(false));
  it("allows public addresses only", () => {
    expect(publicIP("8.8.8.8")).toBe(true);
    expect(publicIP("2606:4700:4700::1111")).toBe(true);
  });
  it.each([
    "http://host.test/x",
    "https://user:pass@host.test/x",
    "https://host.test:444/x",
    "https://host.test/x#secret",
  ])("rejects unsafe URL %s", (url) =>
    expect(() => callbackURL(url)).toThrow(),
  );
  it("signs exact bytes and rejects mutated payloads", () => {
    const body = JSON.stringify({ text: "你好 😀" });
    const h = signedHeaders(signingSecret, "sub", "event", body);
    const verifier = new Webhook(signingSecret);
    expect(verifier.verify(body, h)).toEqual({ text: "你好 😀" });
    expect(() => verifier.verify(body + " ", h)).toThrow();
  });
  it("does not accept non-2xx or incorrect challenges", async () => {
    await expect(
      new Callbacks(async () => ({ status: 302, body: "{}" })).verify(
        "https://host.test/cb",
        signingSecret,
        "s",
      ),
    ).rejects.toThrow();
    await expect(
      new Callbacks(async () => ({
        status: 200,
        body: '{"challenge":"wrong"}',
      })).verify("https://host.test/cb", signingSecret, "s"),
    ).rejects.toThrow();
  });
});
describe("provider and admission contract", () => {
  it.each([
    { creatorId: "stranger" },
    { groupId: "group" },
    { creatorId: "bot" },
    { eventType: "PostChanged" },
    { type: "File" },
  ])("rejects %j before API work", (body) =>
    expect(inboundCandidate(event("e", "p", body), fixtureConfig())).toBe(
      false,
    ),
  );
  it("requires API Direct with exact unique members", async () => {
    for (const c of [
      { id: "dm", type: "Personal", members: [{ id: "human" }] },
      { id: "dm", type: "Direct", members: [{ id: "human" }, { id: "human" }] },
      {
        id: "dm",
        type: "Direct",
        members: [{ id: "human" }, { id: "bot" }, { id: "other" }],
      },
    ]) {
      const rc = new RingCentral(fixtureConfig(), async () => Response.json(c));
      await expect(rc.verifyChat()).rejects.toThrow("invalid_direct_binding");
    }
  });
  it("uses API text instead of notification text", async () => {
    const rc = new RingCentral(fixtureConfig(), async (u) =>
      Response.json(
        String(u).includes("/conversations/")
          ? {
              id: "dm",
              type: "Direct",
              members: [{ id: "human" }, { id: "bot" }],
            }
          : {
              id: "post-1",
              groupId: "dm",
              creatorId: "human",
              type: "TextMessage",
              text: "verified API text",
              creationTime: new Date().toISOString(),
            },
      ),
    );
    expect((await verifyMessage(event(), fixtureConfig(), rc)).text).toBe(
      "verified API text",
    );
  });
  it("honors rate-limit Retry-After", async () => {
    const rc = new RingCentral(
      fixtureConfig(),
      async () =>
        new Response("", { status: 429, headers: { "Retry-After": "90" } }),
    );
    try {
      await rc.identity();
      throw new Error("should fail");
    } catch (e) {
      expect(e).toBeInstanceOf(ProviderError);
      expect((e as ProviderError).retryAfter).toBe(90000);
    }
  });
});
describe("OAuth resource verification", () => {
  it("verifies signature, audience, issuer, subject, expiry, lifetime", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const cfg = fixtureConfig();
    const auth = new OAuth(cfg, publicKey);
    const token = async (overrides: Record<string, unknown> = {}) =>
      new SignJWT({ scope: "bridge:read", ...overrides })
        .setProtectedHeader({ alg: "RS256" })
        .setIssuer(String(overrides.iss ?? cfg.OAUTH_ISSUER))
        .setAudience(String(overrides.aud ?? cfg.OAUTH_AUDIENCE))
        .setSubject(String(overrides.sub ?? "subject"))
        .setIssuedAt()
        .setExpirationTime(String(overrides.expiration ?? "5m"))
        .sign(privateKey);
    expect((await auth.authenticate("Bearer " + (await token()))).subject).toBe(
      "subject",
    );
    for (const v of [
      { aud: "wrong" },
      { iss: "https://wrong.test" },
      { sub: "other" },
      { expiration: "-1s" },
      { expiration: "1h" },
    ])
      await expect(
        auth.authenticate("Bearer " + (await token(v))),
      ).rejects.toThrow("unauthorized");
    await expect(auth.authenticate("Bearer invalid")).rejects.toThrow();
  });
});

it("re-resolves DNS per attempt and rejects rebinding or mixed private records", async () => {
  let n = 0;
  const resolver = async () => [
    ++n === 1
      ? { address: "8.8.8.8", family: 4 }
      : { address: "127.0.0.1", family: 4 },
  ];
  await expect(
    resolvePublic("https://host.test/cb", resolver),
  ).resolves.toHaveProperty("ip.address", "8.8.8.8");
  await expect(resolvePublic("https://host.test/cb", resolver)).rejects.toThrow(
    "unsafe_callback",
  );
  await expect(
    resolvePublic("https://host.test/cb", async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]),
  ).rejects.toThrow();
});
it("real callback transport refuses literal loopback without making an HTTP connection", async () => {
  await expect(publicPost("https://127.0.0.1/cb", "{}", {})).rejects.toThrow(
    "unsafe_callback",
  );
});

it("malformed old-key map cannot echo secret values in startup errors", () => {
  const base = Object.fromEntries(
    Object.entries(fixtureConfig()).map(([k, v]) => [k, String(v)]),
  );
  try {
    loadConfig({ ...base, DATA_DECRYPTION_KEYS: '{"v0":"must-never-echo"' });
    throw new Error("should fail");
  } catch (e) {
    expect(String(e)).toContain("DATA_DECRYPTION_KEYS");
    expect(String(e)).not.toContain("must-never-echo");
  }
  expect(() => loadConfig({ ...base, NODE_ENV: "production" })).toThrow(
    "Invalid configuration fields",
  );
});
