"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Icon, Ltr, cn } from "@fastgo/ui";
import {
  FIT_MIN_SPAN,
  ZOOM_MIN_SPAN,
  ZOOM_STEP,
  boundsOf,
  clampView,
  fitBesideControls,
  fitView,
  isInside,
  outlinePoints,
  panView,
  project,
  spanAround,
  targetOf,
  toPixel,
  zoomView,
  type Size,
  type View,
  type XY,
} from "@/lib/dispatch-map";
import type { QueueItem } from "@/lib/dispatch";
import { Loading } from "../../orders/read-states";
import { ClusterList } from "./cluster-list";
import { MARKER_STATES, MarkerDot } from "./marker";
import { MarkerLayer, type Route } from "./marker-layer";
import { SelectedDriver } from "./selected-driver";
import type { MapData } from "./use-map-data";
import { ZoneLayer } from "./zone-layer";

/** The driver chosen on the map or in the list: a new object on every choice, so choosing again centers again. */
export type Selection = { id: string } | null;

const PAN_STEP = 60;
const ARROWS: Record<string, XY> = {
  ArrowLeft: { x: PAN_STEP, y: 0 },
  ArrowRight: { x: -PAN_STEP, y: 0 },
  ArrowUp: { x: 0, y: PAN_STEP },
  ArrowDown: { x: 0, y: -PAN_STEP },
};

/**
 * BO-02 DR07 (A06): the live map. Our own drawing, no tile provider and no new library. It fails alone: an error stays inside this card,
 * so the queue and the assignment go on (BO-07). The geometry never mirrors in Arabic (`dir="ltr"`).
 */
export function MapCard({
  map,
  selection,
  order,
  onSelect,
}: {
  map: MapData;
  selection: Selection;
  /** The selected waiting order: its two délégations are linked when no driver is chosen. */
  order: QueueItem | null;
  onSelect: (driverId: string | null) => void;
}) {
  const t = useTranslations("backoffice.dispatch.map");
  const { data, zones, now } = map;
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [glide, setGlide] = useState(false);
  const [arrival, setArrival] = useState(data?.receivedAt ?? 0);
  if (data && data.receivedAt !== arrival) {
    setArrival(data.receivedAt);
    setGlide(true);
  }

  const shown = data !== null;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth && el.clientHeight)
        setSize({ width: el.clientWidth, height: el.clientHeight });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [shown]);

  const zonePoints = useMemo(() => (zones ?? []).flatMap((z) => outlinePoints(z.outline)), [zones]);
  const livePoints: XY[] = data
    ? [
        ...data.map.drivers.flatMap((d) => (d.position ? [project(d.position)] : [])),
        ...data.map.rides.flatMap((r) => {
          const point = targetOf(r).point;
          return point ? [project(point)] : [];
        }),
      ]
    : [];
  const rideEnds = (data?.map.rides ?? []).flatMap((r) =>
    [r.pickup.point, r.delivery.point].flatMap((e) => (e ? [project(e)] : [])),
  );
  const all = [...zonePoints, ...livePoints, ...rideEnds];
  const bounds = boundsOf(all);
  const maxSpan = size ? (fitView(all, size)?.span ?? FIT_MIN_SPAN) * 2 : FIT_MIN_SPAN;
  const everything = () =>
    size ? fitBesideControls(livePoints.length ? livePoints : zonePoints, size) : null;

  // The first fit is kept: a new position must not move the view under the dispatcher's eyes.
  const first = view === null && data && (livePoints.length || zones || map.zonesFailed);
  const initial = first ? everything() : null;
  if (initial) setView(initial);
  const current = view ?? initial;

  const move = (next: (from: View) => View) => {
    setGlide(false);
    setView((from) => (from && size ? clampView(next(from), bounds, maxSpan) : from));
  };
  const zoom = (factor: number, anchor?: XY) => {
    if (size) move((from) => zoomView(from, factor, size, anchor));
  };
  const seeEverything = () => {
    setGlide(false);
    const next = everything();
    if (next) setView(next);
  };

  // The selected waiting order, between the centers of its two délégations.
  const center = (zoneId: string): XY | null => {
    const zone = zones?.find((z) => z.zone_id === zoneId);
    return zone ? project(zone.center) : null;
  };
  const chosen = data?.map.drivers.find((d) => d.driver_id === selection?.id) ?? null;
  const chosenRides = chosen ? data!.map.rides.filter((r) => r.driver_id === chosen.driver_id) : [];
  const routes: Route[] = chosen
    ? chosenRides.map((r) => ({
        id: r.mission_id,
        pickup: r.pickup.point ? project(r.pickup.point) : null,
        delivery: r.delivery.point ? project(r.delivery.point) : null,
      }))
    : order
      ? [
          {
            id: order.order_id,
            pickup: center(order.departure.zone_id),
            delivery: center(order.arrival.zone_id),
          },
        ]
      : [];

  // Both adjust the view while rendering, once per choice: choosing a driver centers him; choosing an order whose route is off screen
  // brings it into view.
  const ready = current !== null && size !== null;
  const [centered, setCentered] = useState<Selection>(null);
  if (ready && chosen && selection !== centered) {
    setCentered(selection);
    if (chosen.position) {
      const p = project(chosen.position);
      const ends = chosenRides.flatMap((r) =>
        [r.pickup.point, r.delivery.point].flatMap((e) => (e ? [project(e)] : [])),
      );
      move((from) => ({ x: p.x, y: p.y, span: spanAround(p, ends, size, from.span) }));
    }
  }
  const [routed, setRouted] = useState<string | null>(null);
  if (!order && routed !== null) setRouted(null);
  if (ready && order && !chosen && zones && routed !== order.order_id) {
    setRouted(order.order_id);
    const ends = [center(order.departure.zone_id), center(order.arrival.zone_id)].filter(
      (p): p is XY => p !== null,
    );
    const off = ends.some((p) => !isInside(toPixel(p, current, size), size));
    const next = off ? fitBesideControls([...livePoints, ...ends], size) : null;
    if (next) {
      setGlide(false);
      setView(next);
    }
  }

  // The cluster opened on the map: its members, listed under it. A change of the selected order closes it.
  const orderId = order?.order_id ?? null;
  const [opened, setOpened] = useState<{ ids: string[]; order: string | null } | null>(null);
  if (opened && opened.order !== orderId) setOpened(null);
  const members = opened
    ? (data?.map.drivers.filter((d) => opened.ids.includes(d.driver_id)) ?? [])
    : [];
  const card = useRef<HTMLDivElement>(null);
  // Where the focus goes once the screen is drawn again: the control that had it is gone.
  const [refocus, setRefocus] = useState<{ to: string[] } | null>(null);
  useEffect(() => {
    if (!refocus) return;
    const found = refocus.to
      .map((selector) => document.querySelector<HTMLElement>(selector))
      .find((el) => el !== null);
    (found ?? box.current)?.focus();
  }, [refocus]);
  const openCluster = (ids: string[]) => {
    if (!data || !size) return;
    onSelect(null);
    setOpened({ ids, order: orderId });
    const next = fitView(
      data.map.drivers.flatMap((d) =>
        ids.includes(d.driver_id) && d.position ? [project(d.position)] : [],
      ),
      size,
      ZOOM_MIN_SPAN,
    );
    if (next) {
      setGlide(false);
      setView((from) =>
        clampView({ ...next, span: Math.min(next.span, from?.span ?? next.span) }, bounds, maxSpan),
      );
    }
    setRefocus({ to: ["[data-cluster-member]"] });
  };
  const closeDriver = (id: string) => {
    onSelect(null);
    setRefocus({ to: [`button[data-driver="${id}"]`, `[data-driver-row="${id}"]`] });
  };
  const closeCluster = () => {
    // The marker of a cluster carries its first id, whatever the order of the names.
    const id = opened?.ids[0];
    setOpened(null);
    setRefocus({ to: id ? [`button[data-cluster="${id}"]`, `[data-driver-row="${id}"]`] : [] });
  };

  // One finger pans the map only once it was tapped or focused: before that a swipe scrolls the page.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const outside = (e: PointerEvent) => {
      if (!card.current?.contains(e.target as Node)) setArmed(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [armed]);

  // The wheel zooms only with Ctrl (a pinch on a trackpad does the same): a plain wheel always scrolls the page.
  const wheel = useRef(zoom);
  useEffect(() => {
    wheel.current = zoom;
  });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      wheel.current(Math.exp(-e.deltaY / 200), { x: e.clientX - r.left, y: e.clientY - r.top });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [shown]);

  const drag = useRef<XY | null>(null);
  const onRun = data?.map.drivers.filter((d) => d.state === "onRun").length ?? 0;

  return (
    <Card as="section" flush aria-labelledby="dispatch-map" className="min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line px-4 py-3">
        <h2 id="dispatch-map" className="text-h4">
          {t("title")}
        </h2>
        {data ? (
          <p className="text-sm text-muted">
            {t.rich("counts", {
              n: (chunks) => <Ltr>{chunks}</Ltr>,
              onRun,
              onDuty: data.map.drivers.length,
            })}
          </p>
        ) : null}
      </div>
      {map.failed ? (
        <div className="p-4">
          <Alert tone="error">
            <span className="flex flex-col items-start gap-2">
              {t("error")}
              <Button size="sm" variant="secondary" onClick={map.retry}>
                {t("retry")}
              </Button>
            </span>
          </Alert>
        </div>
      ) : !data ? (
        <div className="flex h-[340px] items-center justify-center bg-map sm:h-[420px]">
          <Loading>{t("loading")}</Loading>
        </div>
      ) : (
        <>
          <div
            ref={card}
            dir="ltr"
            className="relative"
            onFocus={() => setArmed(true)}
            onClick={() => setArmed(true)}
            onBlur={(e) => {
              if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setArmed(false);
            }}
          >
            {/* The drawing takes the keyboard (arrows, plus, minus); the buttons over it do the same by pointer. */}
            <div
              ref={box}
              role="group"
              tabIndex={0}
              aria-label={t("label")}
              aria-describedby="dispatch-map-help"
              data-testid="dispatch-map"
              data-view={
                current
                  ? `${current.x.toFixed(1)} ${current.y.toFixed(1)} ${current.span.toFixed(1)}`
                  : undefined
              }
              className={cn(
                "relative h-[340px] cursor-grab overflow-hidden bg-map select-none focus-visible:-outline-offset-2 active:cursor-grabbing sm:h-[420px] lg:h-[460px]",
                armed ? "touch-none" : "touch-pan-y",
              )}
              onKeyDown={(e) => {
                const arrow = ARROWS[e.key];
                if (arrow && size) {
                  e.preventDefault();
                  move((from) => panView(from, arrow.x, arrow.y, size));
                } else if (e.key === "+" || e.key === "=") {
                  e.preventDefault();
                  zoom(ZOOM_STEP);
                } else if (e.key === "-") {
                  e.preventDefault();
                  zoom(1 / ZOOM_STEP);
                }
              }}
              onPointerDown={(e) => {
                if (e.button !== 0 || (e.target as Element).closest("button")) return;
                if (e.pointerType === "touch" && !armed) return;
                drag.current = { x: e.clientX, y: e.clientY };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                const from = drag.current;
                if (!from || !size) return;
                drag.current = { x: e.clientX, y: e.clientY };
                move((v) => panView(v, e.clientX - from.x, e.clientY - from.y, size));
              }}
              onPointerUp={() => (drag.current = null)}
              onPointerCancel={() => (drag.current = null)}
              // A marker reached by Tab outside the box would scroll it: the box never scrolls, the view does.
              onScroll={(e) => e.currentTarget.scrollTo(0, 0)}
              onFocus={(e) => {
                const { driver: marker, cluster } = (e.target as HTMLElement).dataset;
                const id = marker ?? cluster;
                const driver = data.map.drivers.find((d) => d.driver_id === id);
                if (!driver?.position || !current || !size) return;
                const p = project(driver.position);
                if (!isInside(toPixel(p, current, size), size))
                  move((from) => ({ ...from, x: p.x, y: p.y }));
              }}
            >
              <span id="dispatch-map-help" className="sr-only">
                {t("help")}
              </span>
              {current && size ? (
                <>
                  <ZoneLayer
                    zones={zones ?? []}
                    view={current}
                    size={size}
                    avoid={[
                      ...livePoints,
                      ...routes.flatMap((r) => [r.pickup, r.delivery].filter((p) => p !== null)),
                    ]}
                  />
                  <MarkerLayer
                    data={data}
                    now={now}
                    view={current}
                    size={size}
                    routes={routes}
                    rides={data.map.rides.filter((r) => r.driver_id !== chosen?.driver_id)}
                    selected={chosen?.driver_id ?? null}
                    glide={glide}
                    onSelect={onSelect}
                    onCluster={openCluster}
                  />
                </>
              ) : null}
            </div>
            <div className="absolute end-2 top-2 z-30 flex flex-col gap-1.5">
              <Control icon="plus" label={t("zoomIn")} onClick={() => zoom(ZOOM_STEP)} />
              <Control icon="minus" label={t("zoomOut")} onClick={() => zoom(1 / ZOOM_STEP)} />
              <Control icon="fit" label={t("fit")} onClick={seeEverything} />
            </div>
            <a
              href="https://www.openstreetmap.org/copyright"
              target="_blank"
              rel="noreferrer"
              className="absolute end-0 bottom-0 z-30 rounded-ss-sm bg-surface px-2 py-1 text-2xs text-muted underline"
            >
              © OpenStreetMap contributors
            </a>
          </div>
          {map.zonesFailed ? (
            <div className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-2 text-sm">
              <p className="text-muted">{t("zonesError")}</p>
              <Button size="sm" variant="ghost" onClick={map.retryZones}>
                {t("zonesRetry")}
              </Button>
            </div>
          ) : null}
          {chosen ? (
            <SelectedDriver
              driver={chosen}
              rides={chosenRides}
              data={data}
              now={now}
              onClose={() => closeDriver(chosen.driver_id)}
            />
          ) : null}
          {members.length ? (
            <ClusterList
              drivers={members}
              data={data}
              now={now}
              selected={chosen?.driver_id ?? null}
              onSelect={onSelect}
              onClose={closeCluster}
            />
          ) : null}
          <Legend />
        </>
      )}
    </Card>
  );
}

function Control({
  icon,
  label,
  onClick,
}: {
  icon: "plus" | "minus" | "fit";
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      className="size-11 px-0"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon name={icon} />
    </Button>
  );
}

function Legend() {
  const t = useTranslations("backoffice.dispatch.map");
  const row = "flex flex-wrap gap-x-4 gap-y-2";
  return (
    <div
      role="group"
      aria-label={t("legend")}
      className="flex flex-col gap-2 border-t border-line px-4 py-3 text-2xs text-muted"
    >
      {/* Two rows: the drivers, then the two ends of a ride. */}
      <ul className={row}>
        {MARKER_STATES.map((state) => (
          <li key={state} className="flex items-center gap-1.5">
            <MarkerDot state={state} small />
            {t(`states.${state}`)}
          </li>
        ))}
      </ul>
      <ul className={row}>
        {(["pickup", "delivery"] as const).map((kind) => (
          <li key={kind} className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={cn(
                "size-3 shrink-0 rounded-full",
                kind === "pickup" ? "bg-ink" : "border-[3px] border-ink bg-surface",
              )}
            />
            {t(kind)}
          </li>
        ))}
      </ul>
    </div>
  );
}
