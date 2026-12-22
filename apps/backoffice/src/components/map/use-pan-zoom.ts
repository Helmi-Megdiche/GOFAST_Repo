"use client";

import {
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type UIEvent,
} from "react";
import { ZOOM_STEP, panView, type Size, type View, type XY } from "@/lib/dispatch-map";

// The gestures of our own maps (dispatch, zones): Ctrl + wheel, drag, arrows, plus and minus. The caller owns the view and its limits.

const PAN_STEP = 60;
const ARROWS: Record<string, XY> = {
  ArrowLeft: { x: PAN_STEP, y: 0 },
  ArrowRight: { x: -PAN_STEP, y: 0 },
  ArrowUp: { x: 0, y: PAN_STEP },
  ArrowDown: { x: 0, y: -PAN_STEP },
};
/** A press that moved less than this many pixels is a tap, not a drag. */
const TAP_SLOP = 6;

/** The size of the map box, once it has one. `shown` says the box is in the page. */
export function useBoxSize(box: RefObject<HTMLDivElement | null>, shown: boolean): Size | null {
  const [size, setSize] = useState<Size | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth && el.clientHeight)
        setSize({ width: el.clientWidth, height: el.clientHeight });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [box, shown]);
  return size;
}

export function usePanZoom({
  box,
  card,
  shown,
  size,
  move,
  zoom,
  onTap,
}: {
  box: RefObject<HTMLDivElement | null>;
  /** The box and the buttons over it: a press outside gives the swipe back to the page. */
  card: RefObject<HTMLDivElement | null>;
  shown: boolean;
  size: Size | null;
  move: (next: (from: View) => View) => void;
  zoom: (factor: number, anchor?: XY) => void;
  /** A click or a tap on the drawing that was not a drag, in pixels of the box. */
  onTap?: (pixel: XY, client: XY) => void;
}) {
  // One finger pans the map only once it was tapped or focused: before that a swipe scrolls the page.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const outside = (e: PointerEvent) => {
      if (!card.current?.contains(e.target as Node)) setArmed(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [armed, card]);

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
  }, [box, shown]);

  const drag = useRef<XY | null>(null);
  const press = useRef<XY | null>(null);
  return {
    armed,
    cardProps: {
      onFocus: () => setArmed(true),
      onClick: () => setArmed(true),
      onBlur: (e: FocusEvent<HTMLDivElement>) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setArmed(false);
      },
    },
    boxProps: {
      onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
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
      },
      onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => {
        press.current = null;
        if (e.button !== 0 || (e.target as Element).closest("button")) return;
        press.current = { x: e.clientX, y: e.clientY };
        if (e.pointerType === "touch" && !armed) return;
        drag.current = { x: e.clientX, y: e.clientY };
        e.currentTarget.setPointerCapture(e.pointerId);
      },
      onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => {
        const start = press.current;
        if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_SLOP)
          press.current = null;
        const from = drag.current;
        if (!from || !size) return;
        drag.current = { x: e.clientX, y: e.clientY };
        move((v) => panView(v, e.clientX - from.x, e.clientY - from.y, size));
      },
      onPointerUp: () => (drag.current = null),
      onPointerCancel: () => {
        drag.current = null;
        press.current = null;
      },
      onClick: (e: { clientX: number; clientY: number; currentTarget: Element }) => {
        if (!onTap || !press.current) return;
        press.current = null;
        const r = e.currentTarget.getBoundingClientRect();
        onTap({ x: e.clientX - r.left, y: e.clientY - r.top }, { x: e.clientX, y: e.clientY });
      },
      // A control reached by Tab outside the box would scroll it: the box never scrolls, the view does.
      onScroll: (e: UIEvent<HTMLDivElement>) => e.currentTarget.scrollTo(0, 0),
    },
    touchClass: armed ? "touch-none" : "touch-pan-y",
  };
}
