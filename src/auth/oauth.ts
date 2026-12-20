import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTVerifyGetKey,
  type CryptoKey,
} from "jose";
import type { Config } from "../config.js";
import { Fault } from "../types/domain.js";
export interface Principal {
  subject: string;
  scopes: string[];
}
export class OAuth {
  private key: JWTVerifyGetKey | CryptoKey | Uint8Array;
  constructor(
    private config: Config,
    key?: JWTVerifyGetKey | CryptoKey | Uint8Array,
  ) {
    this.key =
      key ??
      createRemoteJWKSet(new URL(config.OAUTH_JWKS_URL), {
        timeoutDuration: 5000,
      });
  }
  async authenticate(header?: string): Promise<Principal> {
    if (!header?.startsWith("Bearer ")) throw new Fault("unauthorized", 401);
    try {
      const { payload: p } = await jwtVerify(
        header.slice(7),
        this.key as JWTVerifyGetKey,
        {
          issuer: this.config.OAUTH_ISSUER,
          audience: this.config.OAUTH_AUDIENCE,
          algorithms: ["RS256", "ES256"],
          requiredClaims: ["sub", "iat", "exp"],
        },
      );
      if (
        p.sub !== this.config.OAUTH_ALLOWED_SUBJECT ||
        !p.exp ||
        !p.iat ||
        p.exp - p.iat > 900
      )
        throw new Error("invalid claims");
      return {
        subject: p.sub,
        scopes: typeof p.scope === "string" ? p.scope.split(" ") : [],
      };
    } catch {
      throw new Fault("unauthorized", 401);
    }
  }
}
