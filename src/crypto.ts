import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export function equal(a: string, b: string): boolean {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export class Vault {
  private keys: Record<string, Buffer>;
  constructor(
    private active: string,
    key: string,
    old: Record<string, string> = {},
  ) {
    this.keys = Object.fromEntries(
      Object.entries({ ...old, [active]: key }).map(([id, s]) => {
        const b = Buffer.from(s, "base64");
        if (b.length !== 32) throw new Error("Invalid encryption key");
        return [id, b];
      }),
    );
  }
  encrypt(s: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.keys[this.active]!, iv);
    const bytes = Buffer.concat([c.update(s, "utf8"), c.final()]);
    return [
      this.active,
      iv.toString("base64"),
      c.getAuthTag().toString("base64"),
      bytes.toString("base64"),
    ].join(".");
  }
  decrypt(s: string): string {
    const fields = s.split(".");
    if (fields.length !== 4) throw new Error("Invalid ciphertext");
    const [kid, iv, tag, body] = fields;
    for (const v of [iv, tag, body])
      if (v === undefined || Buffer.from(v, "base64").toString("base64") !== v)
        throw new Error("Invalid ciphertext");
    const key = kid && this.keys[kid];
    if (!key || !iv || !tag || body === undefined)
      throw new Error("Invalid ciphertext");
    const c = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
    c.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([
      c.update(Buffer.from(body, "base64")),
      c.final(),
    ]).toString("utf8");
  }
}
