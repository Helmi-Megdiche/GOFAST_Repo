import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { SearchZone } from "./query.ts";
import type { AddressSearchPort } from "./service.ts";

/** Public reads of `core.zones`. Each call is its own short transaction: none stays open while Photon answers. */
export class AddressSearchRepo implements AddressSearchPort {
  constructor(private readonly db: Db) {}

  zones(): Promise<SearchZone[]> {
    return this.db.withNoActor(async (tx) => {
      const found = await tx.execute(
        sql`select id, name, coalesce(name_ar, name) as name_ar, coalesce(name_en, name) as name_en,
                   public.ST_XMin(area::public.geometry) as min_lng, public.ST_YMin(area::public.geometry) as min_lat,
                   public.ST_XMax(area::public.geometry) as max_lng, public.ST_YMax(area::public.geometry) as max_lat
              from core.zones where active and area is not null order by name, id`,
      );
      return (found.rows as Record<string, string | number>[]).map((z) => ({
        id: String(z.id),
        names: [String(z.name), String(z.name_ar), String(z.name_en)],
        box: {
          minLng: Number(z.min_lng),
          minLat: Number(z.min_lat),
          maxLng: Number(z.max_lng),
          maxLat: Number(z.max_lat),
        },
      }));
    });
  }

  zonesAt(points: { x: number; y: number }[]): Promise<(string | null)[]> {
    return this.db.withNoActor(async (tx) => {
      const found = await tx.execute(
        sql`select core.zone_at((p->>'x')::double precision, (p->>'y')::double precision) as zone_id
              from jsonb_array_elements(${JSON.stringify(points)}::jsonb) with ordinality as t(p, i) order by i`,
      );
      return (found.rows as { zone_id: string | null }[]).map((r) => r.zone_id);
    });
  }
}
