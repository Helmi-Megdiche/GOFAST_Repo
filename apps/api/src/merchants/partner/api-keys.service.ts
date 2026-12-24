import { randomBytes } from "node:crypto";
import type { components } from "@fastgo/contract";
import { jsonbRefuses } from "../../http/text.ts";
import { ApiError } from "../../http/errors.ts";
import type { Actor } from "../../http/session.ts";
import { apiKeyHash } from "./partner-keys.ts";

export type ApiKeyOut = components["schemas"]["ApiKey"];
export type ApiKeyIn = components["schemas"]["ApiKeyInput"];
export type ApiKeyCreatedOut = components["schemas"]["ApiKeyCreated"];
export type NewApiKey = { name: string; mode: ApiKeyOut["mode"]; hash: string; last4: string };
export type ApiKeysPort = {
  list(actor: Actor): Promise<ApiKeyOut[]>;
  create(actor: Actor, key: NewApiKey, at: Date): Promise<string>;
  revoke(actor: Actor, id: string, at: Date): Promise<void>;
};

/** XA3 (PRO-07, EX13, screen P08): the keys of the merchant's company. The database decides who may do what. */
export class ApiKeysService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: ApiKeysPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  list(actor: Actor): Promise<ApiKeyOut[]> {
    return this.d.port.list(actor);
  }

  /** The key is in this answer and nowhere else: the database gets its hash and its last 4 characters. */
  async create(actor: Actor, body: ApiKeyIn): Promise<ApiKeyCreatedOut> {
    const name = body.name.trim();
    if (!name || jsonbRefuses(name))
      throw new ApiError("VALIDATION_FAILED", [{ name: "name", reason: "invalid" }]);
    const secret = `fg_${body.mode}_${randomBytes(32).toString("hex")}`;
    const last4 = secret.slice(-4);
    const at = this.now();
    const id = await this.d.port.create(
      actor,
      { name, mode: body.mode, hash: apiKeyHash(secret), last4 },
      at,
    );
    return {
      key: {
        id,
        name,
        mode: body.mode,
        last4,
        created_at: at.toISOString(),
        last_used_at: null,
        revoked_at: null,
      },
      secret,
    };
  }

  revoke(actor: Actor, id: string): Promise<void> {
    return this.d.port.revoke(actor, id, this.now());
  }
}
