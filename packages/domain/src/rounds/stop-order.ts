/** BO-15 A07: one stop of a round, as the order suggestion reads it. */
export type StopToOrder = {
  key: string;
  windowStart: string | null;
  windowEnd: string | null;
  point: { lat: number; lng: number } | null;
  /** Started or ended: it does not move. */
  fixed: boolean;
};

type Point = NonNullable<StopToOrder["point"]>;

/** Straight line, good enough to compare places of one town. */
function squared(a: Point, b: Point): number {
  const x = (a.lng - b.lng) * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  const y = a.lat - b.lat;
  return x * x + y * y;
}

const endOf = (stop: StopToOrder): number =>
  stop.windowEnd === null ? Infinity : Date.parse(stop.windowEnd);

/**
 * A suggested order: the fixed stops first, then the others by window (the earliest end first, no window last), and inside one window
 * (same start) the nearest point from the last placed one. A stop with no point closes its window. Ties keep the given order.
 */
export function suggestStopOrder<T extends StopToOrder>(stops: readonly T[]): T[] {
  const placed = stops.filter((s) => s.fixed);
  let last: Point | null = null;
  for (const s of placed) last = s.point ?? last;
  const groups = new Map<string | null, T[]>();
  for (const s of stops) {
    if (s.fixed) continue;
    const group = groups.get(s.windowStart);
    if (group) group.push(s);
    else groups.set(s.windowStart, [s]);
  }
  // `sort` is stable: windows that end together keep the order they were first listed in.
  const ordered = [...groups.values()].sort((a, b) => {
    const left = Math.min(...a.map(endOf));
    const right = Math.min(...b.map(endOf));
    return left === right ? 0 : left - right;
  });
  for (const group of ordered) {
    const near = group.filter((s) => s.point !== null);
    while (near.length > 0) {
      const from: Point = last ?? near[0]!.point!;
      let best = 0;
      for (let i = 1; i < near.length; i++)
        if (squared(from, near[i]!.point!) < squared(from, near[best]!.point!)) best = i;
      const [next] = near.splice(best, 1);
      placed.push(next!);
      last = next!.point;
    }
    placed.push(...group.filter((s) => s.point === null));
  }
  return placed;
}
