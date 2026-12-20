import https from "node:https";
import { lookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import { Webhook } from "standardwebhooks";
import { randomUUID } from "node:crypto";
import { equal } from "../crypto.js";
import { Fault } from "../types/domain.js";
export function publicIP(ip: string): boolean {
  try {
    const a = ipaddr.process(ip);
    return a.range() === "unicast";
  } catch {
    return false;
  }
}
export function callbackURL(raw: string): URL {
  const u = new URL(raw);
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.hash ||
    (u.port && u.port !== "443") ||
    raw.length > 2048
  )
    throw new Fault("unsafe_callback");
  return u;
}
export interface CallbackResponse {
  status: number;
  body: string;
}
export type CallbackHttp = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<CallbackResponse>;
export async function resolvePublic(
  raw: string,
  resolver: (host: string) => Promise<{ address: string; family: number }[]> = (
    h,
  ) => lookup(h, { all: true, verbatim: true }),
) {
  const u = callbackURL(raw);
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  const ips = await resolver(hostname);
  if (!ips.length || ips.some((x) => !publicIP(x.address)))
    throw new Fault("unsafe_callback");
  return { u, ip: ips[0]! };
}
async function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Fault("callback_timeout")), ms);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export const publicPost: CallbackHttp = async (raw, body, headers) => {
  const { u, ip } = await deadline(resolvePublic(raw), 5000);
  return new Promise((resolve, reject) => {
    const req = https.request(
      u,
      {
        method: "POST",
        headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
        agent: false,
        lookup: ((
          _h: unknown,
          _o: unknown,
          cb: (e: null, address: string, family: number) => void,
        ) => cb(null, ip.address, ip.family)) as never,
        timeout: 10000,
        signal: AbortSignal.timeout(10000),
        rejectUnauthorized: true,
        family: ip.family,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
          if (Buffer.byteLength(text) > 16384)
            res.destroy(new Fault("callback_response_too_large"));
        });
        res.on("error", reject);
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 500, body: text }),
        );
      },
    );
    req.on("timeout", () => req.destroy(new Fault("callback_timeout")));
    req.on("error", reject);
    req.end(body);
  });
};
export function signedHeaders(
  secret: string,
  subscription: string,
  eventId: string,
  body: string,
  now = new Date(),
) {
  return {
    "Content-Type": "application/json",
    "webhook-id": eventId,
    "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
    "webhook-signature": new Webhook(secret).sign(eventId, now, body),
    "X-MCP-Subscription-Id": subscription,
  };
}
export class Callbacks {
  constructor(private http: CallbackHttp = publicPost) {}
  async verify(url: string, secret: string, id: string) {
    callbackURL(url);
    const challenge = randomUUID();
    const body = JSON.stringify({ type: "verification", challenge });
    const r = await this.http(
      url,
      body,
      signedHeaders(secret, id, "verify_" + randomUUID(), body),
    );
    if (r.status < 200 || r.status >= 300) throw new Fault("challenge_failed");
    let echoed: unknown;
    try {
      echoed = JSON.parse(r.body).challenge;
    } catch {
      throw new Fault("challenge_failed");
    }
    if (typeof echoed !== "string" || !equal(challenge, echoed))
      throw new Fault("challenge_failed");
  }
  async deliver(
    url: string,
    secret: string,
    subscription: string,
    id: string,
    body: string,
    previousSecret?: string,
  ) {
    callbackURL(url);
    if (Buffer.byteLength(body) > 262144) throw new Fault("payload_too_large");
    const now = new Date();
    const headers = signedHeaders(secret, subscription, id, body, now);
    if (previousSecret)
      headers["webhook-signature"] +=
        " " +
        signedHeaders(previousSecret, subscription, id, body, now)[
          "webhook-signature"
        ];
    return this.http(url, body, headers);
  }
}
