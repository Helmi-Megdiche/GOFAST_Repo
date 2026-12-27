import { isMapPin, type LocatedAddress } from "@fastgo/domain";
import type { AddressSearchAnswer, ZoneCheck } from "@fastgo/ui/address";
import type { ZoneShape } from "@fastgo/ui/address/pin-map";
import type { ApiClient } from "./api";

// CMD-02: what the address of the phone order (A04) reads: the places of a text, the zone of a pin or a délégation, the shapes of the
// délégations. Public routes: a 401 says nothing here. None of these throws; the form works without any of them.

/** The searched text is personal data: a POST that is never cached, so it is in no URL. */
export async function searchAddresses(
  client: ApiClient,
  text: string,
  signal: AbortSignal,
): Promise<AddressSearchAnswer> {
  try {
    const { data, response } = await client.POST("/v1/address-searches", {
      body: { text },
      cache: "no-store",
      signal,
    });
    if (response.status !== 200 || !data?.available) return { status: "unavailable" };
    return {
      status: "ok",
      suggestions: data.suggestions
        .filter((item) => isMapPin(item.pin))
        .map((item) => ({
          name: item.name,
          area: item.area,
          text: item.text,
          pin: item.pin,
          zoneId: item.zone_id,
        })),
    };
  } catch {
    return { status: "unavailable" };
  }
}

/** R201: the zone of the pin when there is one, else of the délégation. */
export async function checkZone(client: ApiClient, address: LocatedAddress): Promise<ZoneCheck> {
  const body = address.pin
    ? { pin: address.pin }
    : address.zoneId
      ? { zone_id: address.zoneId }
      : null;
  if (!body) return { status: "unknown" };
  try {
    const { data, response } = await client.POST("/v1/zone-checks", { body });
    if (response.status === 429) return { status: "limited" };
    if (data?.status === "out_of_zone") return { status: "out-of-zone" };
    if (data?.status === "in_zone" && data.zone_id)
      return { status: "in-zone", services: data.services, zone: data.zone_id };
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

const outlines = new WeakMap<ApiClient, Promise<ZoneShape[] | null>>();

async function readOutlines(client: ApiClient): Promise<ZoneShape[] | null> {
  try {
    const { data, response } = await client.GET("/v1/zone-outlines");
    return response.ok && data ? data.items : null;
  } catch {
    return null;
  }
}

/** The délégations' shapes, read once for both maps of the page; a failed read is asked again. */
export function loadOutlines(client: ApiClient): Promise<ZoneShape[] | null> {
  let read = outlines.get(client);
  if (!read) {
    read = readOutlines(client).then((found) => {
      if (!found) outlines.delete(client);
      return found;
    });
    outlines.set(client, read);
  }
  return read;
}
