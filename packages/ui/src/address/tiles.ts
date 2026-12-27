/** The one tile file (Protomaps basemap v4), served by Caddy on the site's origin, never by Next. */
export const TILES_PATH = "/tiles/tunisia.pmtiles";

let origin = "";

/** The Android app (APP-03) asks the API's server: on its own origin, Capacitor would answer. */
export function setTilesOrigin(value: string): void {
  origin = value;
}

/** Where the file is: the path alone on the page's own origin, the website's case. */
export const tilesUrl = (): string => `${origin}${TILES_PATH}`;

const MAGIC = "PMTiles";

let probe: Promise<boolean> | null = null;

async function read(fetcher: typeof fetch): Promise<boolean> {
  try {
    const response = await fetcher(tilesUrl(), { headers: { Range: "bytes=0-126" } });
    // An answer that is not read is let go, or its request stays open.
    if (!response.ok) void response.body?.cancel();
    const reader = response.ok ? response.body?.getReader() : undefined;
    if (!reader) return false;
    let head = "";
    // A server that ignores Range sends the whole file: only its start is read.
    while (head.length < MAGIC.length) {
      const { value, done } = await reader.read();
      if (done) break;
      head += String.fromCharCode(...value.subarray(0, MAGIC.length));
    }
    void reader.cancel();
    return head.startsWith(MAGIC);
  } catch {
    return false;
  }
}

/** Whether the tile file is there, asked once for the page; a failure is asked again next time. */
export function hasTiles(fetcher: typeof fetch = (...args) => fetch(...args)): Promise<boolean> {
  probe ??= read(fetcher).then((found) => {
    if (!found) probe = null;
    return found;
  });
  return probe;
}

/** Unit tests only. */
export function resetTiles(): void {
  probe = null;
  origin = "";
}
