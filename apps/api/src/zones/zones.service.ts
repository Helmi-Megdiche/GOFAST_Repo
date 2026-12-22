import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { governorateNames } from "../pricing/pricing.service.ts";

// ADM6 (BO-13, R201, DR18): the delivery zones. Shape, audit and overlaps are the definers' of migration 0084; a name another zone has
// is refused by the repository.

export type ZoneListOut = components["schemas"]["ZoneList"];
export type ZoneMapOut = components["schemas"]["ZoneMap"];
export type ZoneSavedOut = components["schemas"]["ZoneSaved"];
export type ZoneCreateIn = components["schemas"]["ZoneCreate"];
export type ZoneUpdateIn = components["schemas"]["ZoneUpdate"];

type Named = "governorate_ar" | "governorate_en";
/** What the database gives: the governorate's Arabic and English names come from the catalogs. */
export type ZoneRow = Omit<components["schemas"]["ZoneStaff"], Named>;
export type ZoneOnMapRow = Omit<components["schemas"]["ZoneOnMap"], Named>;
export type ZoneSavedRow = { zone: ZoneOnMapRow; overlaps: ZoneSavedOut["overlaps"] };

export interface ZonesPort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(
    actor: Actor,
    q: { cursor?: string; limit: number },
  ): Promise<{ items: ZoneRow[]; next_cursor: string | null } | "badCursor">;
  map(actor: Actor, at: Date): Promise<ZoneOnMapRow[]>;
  create(actor: Actor, at: Date, body: ZoneCreateIn): Promise<ZoneSavedRow>;
  update(actor: Actor, at: Date, id: string, body: ZoneUpdateIn): Promise<ZoneSavedRow>;
}

const NAMES = ["name", "name_ar", "name_en"] as const;
/** The one trim of a stored name: white space and control characters (U+0085 is not white space for `String.trim`). */
const EDGES = /^[\s\p{Cc}]+|[\s\p{Cc}]+$/gu;

/** The names as they are stored; 400 on one that PostgreSQL text cannot hold (U+0000, a lone surrogate) or that is empty once trimmed. */
const stored = <T extends ZoneUpdateIn>(body: T): T => {
  const out = { ...body };
  const bad: { name: string; reason: string }[] = [];
  for (const k of NAMES) {
    const sent = body[k];
    if (sent === undefined) continue;
    out[k] = sent.replace(EDGES, "");
    if (sent.includes("\0") || /\p{Surrogate}/u.test(sent))
      bad.push({ name: k, reason: "invalid" });
    else if (!out[k]) bad.push({ name: k, reason: "required" });
  }
  if (bad.length) throw new ApiError("VALIDATION_FAILED", bad);
  return out;
};

const named = <T extends { governorate: string }>(zone: T) => ({
  ...zone,
  ...governorateNames(zone.governorate || null),
});

export class ZonesService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: ZonesPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor, q: { cursor?: string; limit: number }): Promise<ZoneListOut> {
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return { items: page.items.map(named), next_cursor: page.next_cursor };
  }

  async map(actor: Actor): Promise<ZoneMapOut> {
    return { items: (await this.d.port.map(actor, this.now())).map(named) };
  }

  async create(actor: Actor, body: ZoneCreateIn): Promise<ZoneSavedOut> {
    const saved = await this.d.port.create(actor, this.now(), stored(body));
    return { zone: named(saved.zone), overlaps: saved.overlaps };
  }

  async update(actor: Actor, id: string, body: ZoneUpdateIn): Promise<ZoneSavedOut> {
    const saved = await this.d.port.update(actor, this.now(), id, stored(body));
    return { zone: named(saved.zone), overlaps: saved.overlaps };
  }
}
