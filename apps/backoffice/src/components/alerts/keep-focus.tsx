"use client";

import {
  Component,
  createRef,
  useCallback,
  useEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import type { FocusStop } from "@/lib/alert-groups";

type Spot = {
  node: Element;
  /** Selectors, the best first: the same control, its row, its card, then the cards that followed. */
  places: string[];
};

const inCard = (key: string, what: string) => `[data-card="${key}"] ${what}`;

function spotOf(root: HTMLElement): Spot | null {
  const node = document.activeElement;
  if (!node || !root.contains(node)) return null;
  const card = node.closest<HTMLElement>("[data-card]");
  if (!card) return null;
  const key = card.dataset.card!;
  const row = node.closest<HTMLElement>("li[data-alert]")?.dataset.alert;
  const control = node.getAttribute("data-control");
  const kind = node.matches("a") ? "a" : "button";
  const cards = [...root.querySelectorAll<HTMLElement>("[data-card]")];
  return {
    node,
    places: [
      ...(row ? [`[data-alert="${row}"] ${kind}`, `[data-alert="${row}"] button`] : []),
      ...(control ? [inCard(key, `[data-control="${control}"]`)] : []),
      // The same group: its head, or its row when one alert is left.
      inCard(key, "button[aria-expanded]"),
      inCard(key, "li[data-alert] button"),
      ...cards.slice(cards.indexOf(card) + 1).flatMap((next) => {
        const after = next.dataset.card!;
        return [inCard(after, "button[aria-expanded]"), inCard(after, "li[data-alert] button")];
      }),
    ],
  };
}

/**
 * Live data reshapes the list: a row becomes a group, a group becomes a row, an alert leaves. When the element that had the focus is
 * gone after an update, the focus goes to the same alert, else to its group, instead of the top of the document. A class because only
 * `getSnapshotBeforeUpdate` reads the page as it was just before the change.
 */
export class KeepFocus extends Component<{
  /** Set while the list has its own place for the focus, after an action of the person. */
  planned: RefObject<unknown>;
  children: ReactNode;
}> {
  private root = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(): Spot | null {
    return this.root.current && spotOf(this.root.current);
  }

  override componentDidUpdate(_: unknown, __: unknown, spot: Spot | null) {
    const root = this.root.current;
    if (!root || !spot || spot.node.isConnected || this.props.planned.current) return;
    for (const place of spot.places) {
      const found = root.querySelector<HTMLElement>(place);
      if (found) return found.focus();
    }
    headingFocus();
  }

  override render() {
    return (
      <div ref={this.root} className="flex flex-col gap-6">
        {this.props.children}
      </div>
    );
  }
}

const headingFocus = () => {
  const heading = document.querySelector<HTMLElement>("main h1");
  heading?.setAttribute("tabindex", "-1");
  heading?.focus();
};

/** Where the focus goes after an action: set the places, and the first one on the page once it has changed takes it, else the title. */
export function usePlannedFocus(root: RefObject<HTMLElement | null>) {
  const planned = useRef<FocusStop[] | null>(null);
  useEffect(() => {
    if (!planned.current) return;
    const button = planned.current
      .map((stop) =>
        root.current?.querySelector<HTMLElement>(
          "alert" in stop
            ? `[data-alert="${stop.alert}"] button`
            : `[data-group="${stop.group}"] button[aria-expanded]`,
        ),
      )
      .find((b) => b);
    planned.current = null;
    if (button) button.focus();
    else headingFocus();
  });
  const plan = useCallback((stops: FocusStop[]) => {
    planned.current = stops;
  }, []);
  return { planned, plan };
}
