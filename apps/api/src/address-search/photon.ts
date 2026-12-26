import { z } from "zod";
import type { Ask } from "./query.ts";

// CMD-02: the client of our Photon server. The text typed is personal data: it goes into the query only, never into an error or a log.

/** More than this is not an answer of 15 places. */
export const PHOTON_MAX_BYTES = 1_000_000;

export type PhotonErrorKind = "timeout" | "network" | "status" | "body" | "too_large";
export class PhotonError extends Error {
  constructor(readonly kind: PhotonErrorKind) {
    super(`photon: ${kind}`);
  }
}

const Answer = z.object({
  features: z.array(
    z.object({
      geometry: z.object({
        coordinates: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]),
      }),
      properties: z.object({
        name: z.string().optional(),
        street: z.string().optional(),
        locality: z.string().optional(),
        district: z.string().optional(),
        city: z.string().optional(),
        county: z.string().optional(),
        state: z.string().optional(),
      }),
    }),
  ),
});

export type PhotonPlace = z.infer<typeof Answer>["features"][number];

async function readCapped(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > PHOTON_MAX_BYTES) {
      await reader.cancel();
      throw new PhotonError("too_large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One question, with the parameters the quality figures were measured with. Throws a `PhotonError`, which carries a kind only. */
export async function askPhoton(
  fetcher: typeof fetch,
  baseUrl: string,
  ask: Ask,
  lang: "ar" | "fr",
  signal: AbortSignal,
): Promise<PhotonPlace[]> {
  const params = new URLSearchParams({
    q: ask.q,
    lang,
    limit: "15",
    lat: "36.81",
    lon: "10.18",
    zoom: "8",
    location_bias_scale: "0.2",
    countrycode: "TN",
  });
  const box = ask.box;
  if (box) params.set("bbox", [box.minLng, box.minLat, box.maxLng, box.maxLat].join());
  try {
    // eslint-disable-next-line regexp/no-super-linear-move -- our own setting
    const res = await fetcher(`${baseUrl.replace(/\/+$/, "")}/api?${params}`, {
      signal,
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new PhotonError("status");
    }
    const text = await readCapped(res);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new PhotonError("body");
    }
    const parsed = Answer.safeParse(json);
    if (!parsed.success) throw new PhotonError("body");
    return parsed.data.features;
  } catch (error) {
    if (signal.aborted) throw new PhotonError("timeout");
    throw error instanceof PhotonError ? error : new PhotonError("network");
  }
}
