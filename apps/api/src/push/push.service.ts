import { pgCode } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { isPushEndpoint } from "./endpoint.ts";

export type PushSubscriptionIn = { endpoint: string; keys: { p256dh: string; auth: string } };

export interface PushPort {
  save(actor: Actor, subscription: PushSubscriptionIn, at: Date, max: number): Promise<void>;
  saveDevice(actor: Actor, token: string, at: Date, max: number): Promise<void>;
  /** A browser's endpoint or an app's token. */
  remove(actor: Actor, endpoint: string): Promise<void>;
}

/**
 * FE-13 and APP-04: the browsers and app devices of the signed-in private customer. The guard has checked the role and the body against the contract. No audit event, as
 * for the other self-service writes of an account (the address book): nothing of it is business history, and the endpoint is a secret.
 */
export class PushService {
  constructor(
    private readonly d: { port: PushPort; publicKey?: string; app?: boolean; now?: () => Date },
  ) {}

  settings(): { public_key: string | null } {
    return { public_key: this.d.publicKey ?? null };
  }

  async subscribe(actor: Actor, subscription: PushSubscriptionIn): Promise<void> {
    if (!this.d.publicKey) throw new ApiError("PROVIDER_UNAVAILABLE");
    if (!isPushEndpoint(subscription.endpoint))
      throw new ApiError("VALIDATION_FAILED", [{ name: "endpoint", reason: "unknownPushService" }]);
    await this.store((at, max) => this.d.port.save(actor, subscription, at, max));
  }

  appSettings(): { available: boolean } {
    return { available: this.d.app === true };
  }

  async registerDevice(actor: Actor, token: string): Promise<void> {
    if (!this.d.app) throw new ApiError("PROVIDER_UNAVAILABLE");
    await this.store((at, max) => this.d.port.saveDevice(actor, token, at, max));
  }

  private async store(write: (at: Date, max: number) => Promise<void>): Promise<void> {
    try {
      await write(this.d.now?.() ?? new Date(), PROVISIONAL.pushMaxSubscriptions);
    } catch (error) {
      // the account was closed between the session check and the write (RV-20)
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  /** Also when push is off: a browser or a device can always be forgotten. */
  unsubscribe(actor: Actor, endpoint: string): Promise<void> {
    return this.d.port.remove(actor, endpoint);
  }
}
