import type { components } from "@fastgo/contract";
import { isStorableTimestamp, zoneLoadState } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { governorateNames } from "../pricing/pricing.service.ts";

// ADM6 (BO-13, R201, DR18): the delivery zones. Shape, audit and overlaps are the definers' of migration 0084; a name another zone has
// is refused by the repository.

export type ZoneListOut = components["schemas"]["ZoneList"];
export type ZoneMapOut = components["schemas"]["ZoneMap"];
export type ZoneSavedOut = components["schemas"]["ZoneSaved"];
export type ZoneLoadListOut = components["schemas"]["ZoneLoadList"];
export type ZoneCreateIn = components["schemas"]["ZoneCreate"];
export type ZoneUpdateIn = components["schemas"]["ZoneUpdate"];

type Named = "governorate_ar" | "governorate_en";
/** What the database gives: the governorate's Arabic and English names come from the catalogs. */
export type ZoneRow = Omit<components["schemas"]["ZoneStaff"], Named>;
export type ZoneOnMapRow = Omit<components["schemas"]["ZoneOnMap"], Named | "load">;
export type ZoneLoadRows = {
  day: string;
  items: Omit<components["schemas"]["ZoneLoad"], "load">[];
};
export type ZoneSavedRow = { zone: ZoneOnMapRow; overlaps: ZoneSavedOut["overlaps"] };

export interface ZonesPort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(
    actor: Actor,
    q: { cursor?: string; limit: number },
  ): Promise<{ items: ZoneRow[]; next_cursor: string | null } | "badCursor">;
  map(actor: Actor, at: Date): Promise<ZoneOnMapRow[]>;
  load(actor: Actor, at: Date, day: string | null): Promise<ZoneLoadRows>;
  create(actor: Actor, at: Date, body: ZoneCreateIn): Promise<ZoneSavedRow>;
  update(actor: Actor, at: Date, id: string, body: ZoneUpdateIn): Promise<ZoneSavedRow>;
}

const NAMES = ["name", "name_ar", "name_en"] as const;
/** The one trim of a stored name: white space and control characters (U+0085 is not white space for `String.trim`). */
// eslint-disable-next-line regexp/no-super-linear-move -- a zone name: at most 80 characters, checked by the contract before the handler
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

const named = (zone: ZoneOnMapRow) => ({
  ...zone,
  ...governorateNames(zone.governorate || null),
  load: zoneLoadState(zone.stops_today, zone.daily_capacity),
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
    const items = page.items.map((z) => ({ ...z, ...governorateNames(z.governorate || null) }));
    return { items, next_cursor: page.next_cursor };
  }

  async map(actor: Actor): Promise<ZoneMapOut> {
    return { items: (await this.d.port.map(actor, this.now())).map(named) };
  }

  /** GES-09: the stops of a day against the capacity of each active zone. */
  async load(actor: Actor, day?: string): Promise<ZoneLoadListOut> {
    if (day !== undefined && !isStorableTimestamp(`${day}T00:00:00Z`))
      throw new ApiError("VALIDATION_FAILED", [{ name: "day", reason: "invalid" }]);
    const found = await this.d.port.load(actor, this.now(), day ?? null);
    return {
      day: found.day,
      items: found.items.map((z) => ({ ...z, load: zoneLoadState(z.stops, z.daily_capacity) })),
    };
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
