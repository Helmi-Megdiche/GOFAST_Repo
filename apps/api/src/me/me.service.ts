import type { components } from "@fastgo/contract";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

export type SavedAddress = components["schemas"]["SavedAddress"];
// The generated types make the defaulted fields required; a body that omits them reaches the service as is (the guard does not apply defaults).
export type SavedAddressIn = Omit<components["schemas"]["SavedAddressInput"], "landmark"> & {
  landmark?: string;
};
export type SavedRecipient = components["schemas"]["SavedRecipient"];
type Locale = SavedRecipient["locale"];
type Pin = SavedRecipient["pin"];
export type SavedRecipientIn = Omit<
  components["schemas"]["SavedRecipientInput"],
  "landmark" | "locale"
> & { landmark?: string; locale?: Locale };

/** The contract's PhoneE164 (R102). The database CHECK of core.recipients (0001) is wider: it also takes a first digit 0 or 1. */
const PHONE = /^\+216[2-9][0-9]{7}$/;

/** In millimes. The return fees are part of the amount due. */
export type Balance = { returnBalanceMillimes: number; amountDueMillimes: number };

/** What the service asks of the database. Every call runs under the actor (RLS decides who sees what); `null` and `false` mean "not found". */
export interface MePort {
  readAccount(actor: Actor): Promise<{ status: string } | null>;
  listAddresses(actor: Actor): Promise<SavedAddress[]>;
  createAddress(
    actor: Actor,
    v: { label: string; text: string; landmark: string; pin?: Pin; zoneId?: string | null },
    at: Date,
  ): Promise<SavedAddress>;
  updateAddress(
    actor: Actor,
    id: string,
    /** `pin` undefined: the stored pin stays only if the text is unchanged. */
    v: { label: string; text: string; landmark: string; pin?: Pin; zoneId?: string | null },
  ): Promise<SavedAddress | null>;
  /** Archives the address; true when the caller owns it (also when it is already archived), false when it is not theirs or unknown. */
  archiveAddress(actor: Actor, id: string, at: Date): Promise<boolean>;
  listRecipients(actor: Actor): Promise<SavedRecipient[]>;
  createRecipient(
    actor: Actor,
    v: {
      name: string;
      phone: string;
      address: string;
      landmark: string;
      locale: Locale;
      pin?: Pin;
      zoneId?: string | null;
    },
    at: Date,
  ): Promise<SavedRecipient>;
  /** `locale: null` keeps the stored one. */
  updateRecipient(
    actor: Actor,
    id: string,
    v: {
      name: string;
      phone: string;
      address: string;
      landmark: string;
      locale: Locale | null;
      pin?: Pin;
      zoneId?: string | null;
    },
  ): Promise<SavedRecipient | null>;
  archiveRecipient(actor: Actor, id: string, at: Date): Promise<boolean>;
  /**
   * R105 (GH-23): the definer erases the identity and closes the account in one transaction; a refusal of the state is an outcome, not an
   * error. `prove` (SEC4) runs once nothing holds the close back; when it throws, nothing is written.
   */
  closeAccount(
    actor: Actor,
    prove: () => Promise<void>,
  ): Promise<"closed" | "alreadyClosed" | "activeOrder" | "amountDue" | "openClaim" | "lastAdmin">;
  /** R605 ESP-03: the unpaid return fees (core.return_balance) and all that is owed (core.amount_due), own rows only. */
  balance(actor: Actor): Promise<Balance>;
}

/** What ends the sessions of an account once it is closed (after the commit: a Redis step cannot be rolled back, RV-22). */
export interface SessionsPort {
  destroyAll(accountId: string): Promise<number>;
}

/**
 * RV-22: what the contract's `string` allows and the database cannot hold or must not keep. PostgreSQL text cannot hold a NUL
 * character (22021, a 500: Schemathesis found it), and a text that is blank after trimming is no text (`minLength`).
 */
export const bad = (name: string, value: string | undefined, required: boolean): FieldError[] =>
  value?.includes("\u0000")
    ? [{ name, reason: "invalid" }]
    : required && (value ?? "").trim() === ""
      ? [{ name, reason: "minLength" }]
      : [];
export const check = (fields: FieldError[]): void => {
  if (fields.length > 0) throw new ApiError("VALIDATION_FAILED", fields);
};

/**
 * GH-122: the address book and the saved recipients of one account (individual) or one company (merchant). The guard has already
 * checked the role and the shape of the body against the contract; this class refuses what the contract cannot say (a blank text,
 * RV-22), a closed account (RV-19, RV-20), and leaves the rest to the rows' owner (RLS) and the grants of 0014.
 */
export class MeService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      port: MePort;
      sessions?: SessionsPort;
      now?: () => Date;
      warn?: (message: string) => void;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  /** A closed or suspended account writes nothing: the stored status, not the session, decides (RV-19). */
  private async writable(actor: Actor): Promise<void> {
    const account = await this.d.port.readAccount(actor);
    if (!account || account.status !== "active") throw new ApiError("ACCESS_DENIED");
  }

  listAddresses(actor: Actor): Promise<SavedAddress[]> {
    return this.d.port.listAddresses(actor);
  }

  private addressOf(body: SavedAddressIn) {
    check([
      ...bad("label", body.label, true),
      ...bad("text", body.text, true),
      ...bad("landmark", body.landmark, false),
    ]);
    return {
      label: body.label.trim(),
      text: body.text.trim(),
      landmark: (body.landmark ?? "").trim(),
      pin: body.pin,
      zoneId: body.zone_id,
    };
  }

  async createAddress(actor: Actor, body: SavedAddressIn): Promise<SavedAddress> {
    const v = this.addressOf(body);
    await this.writable(actor);
    return this.d.port.createAddress(actor, v, this.now());
  }

  async updateAddress(actor: Actor, id: string, body: SavedAddressIn): Promise<SavedAddress> {
    const v = this.addressOf(body);
    await this.writable(actor);
    const row = await this.d.port.updateAddress(actor, id, v);
    if (!row) throw new ApiError("NOT_FOUND");
    return row;
  }

  async deleteAddress(actor: Actor, id: string): Promise<void> {
    await this.writable(actor);
    if (!(await this.d.port.archiveAddress(actor, id, this.now()))) throw new ApiError("NOT_FOUND");
  }

  listRecipients(actor: Actor): Promise<SavedRecipient[]> {
    return this.d.port.listRecipients(actor);
  }

  private recipientOf(body: SavedRecipientIn) {
    check([
      ...bad("name", body.name, true),
      ...(PHONE.test(body.phone) ? [] : [{ name: "phone", reason: "pattern" }]),
      ...bad("address", body.address, true),
      ...bad("landmark", body.landmark, false),
    ]);
    return {
      name: body.name.trim(),
      phone: body.phone,
      address: body.address.trim(),
      landmark: (body.landmark ?? "").trim(),
      pin: body.pin,
      zoneId: body.zone_id,
    };
  }

  async createRecipient(actor: Actor, body: SavedRecipientIn): Promise<SavedRecipient> {
    const v = this.recipientOf(body);
    await this.writable(actor);
    // R903: no locale means French. The saved recipient always has its own address row (the address is never null, Q8).
    return this.d.port.createRecipient(actor, { ...v, locale: body.locale ?? "fr" }, this.now());
  }

  async updateRecipient(actor: Actor, id: string, body: SavedRecipientIn): Promise<SavedRecipient> {
    const v = this.recipientOf(body);
    await this.writable(actor);
    // PATCH replaces name, phone, address and landmark; an omitted locale keeps the stored one (Q5, decided).
    const row = await this.d.port.updateRecipient(actor, id, { ...v, locale: body.locale ?? null });
    if (!row) throw new ApiError("NOT_FOUND");
    return row;
  }

  async deleteRecipient(actor: Actor, id: string): Promise<void> {
    await this.writable(actor);
    if (!(await this.d.port.archiveRecipient(actor, id, this.now())))
      throw new ApiError("NOT_FOUND");
  }

  /** GET /v1/me/balance (R605, GH-182). The contract lets individuals only; the reader sees the caller's own rows only. */
  async balance(
    actor: Actor,
  ): Promise<{ return_balance_millimes: number; amount_due_millimes: number }> {
    const b = await this.d.port.balance(actor);
    return {
      return_balance_millimes: b.returnBalanceMillimes,
      amount_due_millimes: b.amountDueMillimes,
    };
  }

  /**
   * DELETE /v1/me (R105). The definer decides and writes in one transaction. The sessions end AFTER the commit; if Redis fails then the
   * answer is still 204: the stored account is closed and `sessions_valid_from` moved, so every session is refused at its next request
   * (RedisSessions.resolve). A second call never gets here (401: its session is already refused); `alreadyClosed` is answered the same way.
   */
  async closeMe(actor: Actor, prove: () => Promise<void>): Promise<void> {
    const outcome = await this.d.port.closeAccount(actor, prove);
    if (outcome === "activeOrder")
      throw new ApiError("STATE_CONFLICT", [{ name: "orders", reason: "activeOrder" }]);
    // GH-182 (R105, R605): what the person owes blocks the close (today the return balance only), nothing written.
    if (outcome === "amountDue")
      throw new ApiError("STATE_CONFLICT", [{ name: "amount_due", reason: "amountDue" }]);
    // GH-24 B3 (PROVISIONAL, G-26): a claim this person opened that is not resolved blocks the close, nothing written.
    if (outcome === "openClaim")
      throw new ApiError("STATE_CONFLICT", [{ name: "claims", reason: "openClaim" }]);
    // MER6 (PRO-01, PROVISIONAL): a company with other members keeps an admin, nothing written.
    if (outcome === "lastAdmin")
      throw new ApiError("STATE_CONFLICT", [{ name: "role", reason: "lastAdmin" }]);
    if (outcome === "alreadyClosed") throw new ApiError("AUTH_REQUIRED");
    try {
      await this.d.sessions?.destroyAll(actor.userId);
    } catch {
      this.d.warn?.(
        "close: the sessions of the closed account could not be destroyed; the stored status refuses them",
      );
    }
  }
}
