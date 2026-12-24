import type { components } from "@fastgo/contract";
import { Logger } from "@nestjs/common";
import type { Keys } from "../auth/crypto.ts";
import { ipKey } from "../auth/ip.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import { ApiError } from "../http/errors.ts";
import { PRICING_LIMITS } from "../pricing/pricing.service.ts";
import { askPhoton, PhotonError, type PhotonPlace } from "./photon.ts";
import {
  asks,
  type Candidate,
  isArabic,
  namedZone,
  pickedText,
  rank,
  type SearchZone,
} from "./query.ts";

// CMD-02 (#163): POST /v1/address-searches. A help, never a condition of an order: a search server that is off or slow is `available: false`.

export type AddressSearchRequest = components["schemas"]["AddressSearchRequest"];
export type AddressSearchOut = components["schemas"]["AddressSearch"];
type Point = { x: number; y: number };

export interface AddressSearchPort {
  /** The active zones that have an outline. */
  zones(): Promise<SearchZone[]>;
  /** `core.zone_at` of each point, in one query, in the same order (R201). */
  zonesAt(points: Point[]): Promise<(string | null)[]>;
}

type Deps = {
  port: AddressSearchPort;
  limiter: Pick<RateLimiter, "hit">;
  keys: Pick<Keys, "mac">;
  /** ADDRESS_SEARCH_URL; unset: the search is off. */
  url?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  warn?: (message: string) => void;
};

/** One budget for the whole search. */
const BUDGET_MS = 1500;
const ZONES_TTL_MS = 60_000;
const WARN_EVERY_MS = 60_000;

type Found = Candidate & Point & { place: PhotonPlace["properties"] };

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const km = (a: Point, b: Point) =>
  Math.hypot((a.y - b.y) * 111.2, (a.x - b.x) * 111.2 * Math.cos((a.y * Math.PI) / 180));

function areaOf({ district, locality, city }: PhotonPlace["properties"], name: string): string {
  const values = [district || locality, city].filter((v): v is string => !!v && v !== name);
  return [...new Set(values)].join(", ");
}

export class AddressSearchService {
  private readonly now: () => Date;
  private cached?: { at: number; zones: SearchZone[] };
  private warnedAt = -Infinity;

  constructor(private readonly d: Deps) {
    this.now = d.now ?? (() => new Date());
  }

  async search(body: AddressSearchRequest, ctx: { ip: string }): Promise<AddressSearchOut> {
    await this.limit(ctx.ip);
    const { url } = this.d;
    if (!url) return { available: false, suggestions: [] };
    const signal = AbortSignal.timeout(this.d.timeoutMs ?? BUDGET_MS);
    const { text } = body;
    const zones = await this.zones();
    const lang = isArabic(text) ? "ar" : "fr";
    const questions = asks(text, zones).filter((ask) => ask.q);
    if (!questions.length) return { available: true, suggestions: [] };
    const answers = await Promise.allSettled(
      questions.map((ask) => askPhoton(this.d.fetch ?? fetch, url, ask, lang, signal)),
    );
    const lists: PhotonPlace[][] = [];
    for (const answer of answers) {
      if (answer.status === "fulfilled") lists.push(answer.value);
      else this.warn(answer.reason instanceof PhotonError ? answer.reason.kind : "network");
    }
    if (!lists.length) return { available: false, suggestions: [] };
    return this.answer(text, zones, lists);
  }

  private async answer(
    text: string,
    zones: SearchZone[],
    lists: PhotonPlace[][],
  ): Promise<AddressSearchOut> {
    const found: Found[][] = lists.map((list) =>
      list.map(({ geometry: { coordinates }, properties: p }) => ({
        name: p.name ?? p.street ?? "",
        street: p.street,
        // What `rank` compares the words with; the answer shows less (areaOf).
        area: [p.locality, p.district, p.city, p.county, p.state].join(" "),
        x: round6(coordinates[0]),
        y: round6(coordinates[1]),
        zoneId: null,
        place: p,
      })),
    );
    const all = found.flat();
    if (all.length) {
      const ids = await this.d.port.zonesAt(all.map(({ x, y }) => ({ x, y })));
      all.forEach((candidate, i) => (candidate.zoneId = ids[i] ?? null));
    }
    const named = namedZone(text, zones);
    const best: Found[] = [];
    for (const c of rank(text, zones, found)) {
      if (!c.name || best.some((o) => o.name === c.name && km(o, c) < 0.4)) continue;
      best.push(c);
      if (best.length === 5) break;
    }
    return {
      available: true,
      suggestions: best.map((c) => ({
        name: c.name,
        area: areaOf(c.place, c.name),
        text: pickedText(text, c.name, named && named.id !== c.zoneId ? named.names : []),
        pin: { x: c.x, y: c.y },
        zone_id: c.zoneId,
      })),
    };
  }

  /** Its own bucket: typing sends several searches, and they never spend the limit of a zone check or an order. */
  private async limit(ip: string): Promise<void> {
    const scope = "address-search-ip";
    const { limit, windowMs } = PRICING_LIMITS.addressSearchPerIp;
    const r = await this.d.limiter.hit(
      `rl:${scope}:${this.d.keys.mac(scope, ipKey(ip))}`,
      limit,
      windowMs,
    );
    if (!r.allowed)
      throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
  }

  private async zones(): Promise<SearchZone[]> {
    const at = this.now().getTime();
    if (this.cached && at - this.cached.at < ZONES_TTL_MS) return this.cached.zones;
    const zones = await this.d.port.zones();
    this.cached = { at, zones };
    return zones;
  }

  private warn(kind: string): void {
    const at = this.now().getTime();
    if (at - this.warnedAt < WARN_EVERY_MS) return;
    this.warnedAt = at;
    const message = JSON.stringify({ event: "address_search_failed", kind });
    if (this.d.warn) this.d.warn(message);
    else new Logger("address-search").warn(message);
  }
}
