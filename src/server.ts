import Fastify from "fastify";
import { z } from "zod";
import type { Bridge } from "./bridge.js";
import { OAuth } from "./auth/oauth.js";
import { Fault } from "./types/domain.js";
import { equal } from "./crypto.js";
import { PROTOCOL } from "./mcp/schemas.js";
const rpc = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number().int(), z.null()]).optional(),
    method: z.string(),
    params: z.unknown().optional(),
  })
  .strict();
export function buildServer(bridge: Bridge, oauth = new OAuth(bridge.config)) {
  const app = Fastify({
    logger: false,
    bodyLimit: 262144,
    requestTimeout: 15000,
  });
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, body, done) => {
      try {
        done(null, body ? JSON.parse(String(body)) : undefined);
      } catch {
        done(new Fault("invalid_json"), undefined);
      }
    },
  );
  app.setErrorHandler((error, _request, reply) => {
    const status =
      error instanceof Fault
        ? error.status
        : error instanceof Error &&
            "statusCode" in error &&
            typeof error.statusCode === "number"
          ? error.statusCode
          : 500;
    reply.code(status).send({
      error:
        status === 500
          ? "internal_error"
          : error instanceof Fault
            ? error.code
            : "invalid_request",
    });
  });
  app.get("/health/live", async () => ({ status: "live" }));
  app.get("/health/ready", async (_req, reply) => {
    try {
      await bridge.db.pool.query(
        "SELECT version FROM schema_migrations LIMIT 1",
      );
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "not_ready" });
    }
  });
  app.get("/.well-known/oauth-protected-resource", async () => ({
    resource: bridge.config.OAUTH_AUDIENCE,
    authorization_servers: [bridge.config.OAUTH_ISSUER],
    scopes_supported: ["bridge:read", "bridge:events", "bridge:reply"],
  }));
  app.post<{ Params: { installationRoute: string } }>(
    "/webhooks/ringcentral/:installationRoute",
    async (req, reply) => {
      if (
        !equal(
          req.params.installationRoute,
          bridge.config.RC_INSTALLATION_ROUTE,
        )
      )
        throw new Fault("not_found", 404);
      const token = req.headers["validation-token"];
      if (
        typeof token === "string" &&
        token.length <= 512 &&
        req.body === undefined
      )
        return reply.code(200).header("Validation-Token", token).send();
      const verify = req.headers["verification-token"];
      if (
        typeof verify !== "string" ||
        !equal(verify, bridge.config.RC_WEBHOOK_VERIFICATION_TOKEN)
      )
        throw new Fault("unauthorized", 401);
      await bridge.receive(req.body);
      return reply.code(200).send({ accepted: true });
    },
  );
  app.post("/mcp", async (req, reply) => {
    let principal;
    try {
      principal = await oauth.authenticate(req.headers.authorization);
    } catch {
      reply.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${bridge.config.PUBLIC_BASE_URL}/.well-known/oauth-protected-resource", scope="bridge:read bridge:events bridge:reply"`,
      );
      throw new Fault("unauthorized", 401);
    }
    if (
      req.headers.origin &&
      req.headers.origin !== bridge.config.PUBLIC_BASE_URL
    )
      throw new Fault("invalid_origin", 403);
    const protocol = req.headers["mcp-protocol-version"];
    if (protocol && ![PROTOCOL, "2025-11-25"].includes(String(protocol)))
      throw new Fault("unsupported_protocol");
    const parsed = rpc.safeParse(req.body);
    if (!parsed.success)
      return reply.code(200).send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid request" },
      });
    const r = parsed.data;
    if (r.id === undefined) {
      if (r.method === "notifications/initialized")
        return reply.code(202).send();
      return reply.code(400).send({ error: "unsupported_notification" });
    }
    try {
      return {
        jsonrpc: "2.0",
        id: r.id,
        result: await bridge.rpc(principal, r.method, r.params),
      };
    } catch (e) {
      const code =
        e instanceof z.ZodError
          ? -32602
          : e instanceof Fault
            ? e.code === "method_not_found"
              ? -32601
              : e.code === "callback_verification_failed"
                ? -32015
                : e.status === 403
                  ? -32024
                  : -32000
            : -32603;
      if (e instanceof Fault && e.code === "insufficient_scope") {
        reply.header("WWW-Authenticate", 'Bearer error="insufficient_scope"');
        if (r.method === "tools/call")
          return {
            jsonrpc: "2.0",
            id: r.id,
            result: {
              isError: true,
              content: [
                { type: "text", text: "Additional Bridge scope required" },
              ],
              _meta: {
                "mcp/www_authenticate": [
                  'Bearer error="insufficient_scope", scope="bridge:read bridge:events bridge:reply"',
                ],
              },
            },
          };
      }
      return {
        jsonrpc: "2.0",
        id: r.id,
        error: {
          code,
          message:
            e instanceof Fault
              ? e.code
              : e instanceof z.ZodError
                ? "Invalid params"
                : "Internal error",
          ...(code === -32015 ? { data: { reason: "challenge_failed" } } : {}),
        },
      };
    }
  });
  app.get("/mcp", async (_r, reply) =>
    reply.code(405).send({ error: "SSE_not_supported" }),
  );
  app.delete("/mcp", async (_r, reply) => reply.code(405).send());
  return app;
}
