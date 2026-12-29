"use client";

import { useState, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@fastgo/ui";
import { PauseBand } from "../auto-pause";
import { LazyMapCard, MapPlaceholder } from "../map/lazy-map-card";
import type { Dispatch } from "../use-dispatch";
import { Head } from "./head";
import { NoticeSlot } from "./notice-slot";
import { QueueColumn } from "./queue-column";
import { SuggestionsColumn } from "./suggestions-column";

const WIDE = "(min-width: 75rem)";
const ONE_COLUMN = "(max-width: 44.99rem)";

const watchWide = (listener: () => void) => {
  const media = window.matchMedia(WIDE);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
};
/** Only drawn in the browser (the stored layout is read first), so there is no server answer to match. */
const useWide = () =>
  useSyncExternalStore(
    watchWide,
    () => window.matchMedia(WIDE).matches,
    () => false,
  );

/**
 * A06 in three columns (BO-06): queue, map, suggestions. From 1200 px they fill the window under the head and each scrolls alone
 * (globals.css, `data-dispatch-columns`); below, the map folds behind a button. The behaviour is `useDispatch`, as in the other layout.
 */
export function ColumnsView({ d }: { d: Dispatch }) {
  const t = useTranslations("backoffice.dispatch.map");
  const wide = useWide();
  const [mapOpen, setMapOpen] = useState(false);
  // Bumped when the dispatcher opens an order and the suggestions have to take the focus.
  const [opened, setOpened] = useState(0);
  const { noticeRef, notice } = d;

  const chooseDriver = (id: string | null) => {
    d.chooseDriver(id);
    // A driver picked in the list is shown on the map: the folded one opens.
    if (id !== null && !wide) setMapOpen(true);
  };
  const open = (orderId: string, byKeyboard: boolean) => {
    if (orderId !== d.filters.order) d.selectOrder(orderId);
    // On one column the suggestions are far below: a click goes there too.
    if (byKeyboard || window.matchMedia(ONE_COLUMN).matches) setOpened((n) => n + 1);
  };
  // The map waits for the queue: neither its code nor its drawing comes before the first answer. After that it stays, so a filter or a
  // page that reads the queue again keeps the dispatcher's view of the map.
  const [answered, setAnswered] = useState(false);
  if (!answered && d.answer !== null) setAnswered(true);
  const map =
    !answered && d.answer === null ? (
      <MapPlaceholder fill={wide} />
    ) : (
      <LazyMapCard
        fill={wide}
        map={d.map}
        selection={d.driver}
        order={d.selected}
        onSelect={d.chooseDriver}
      />
    );

  return (
    <div data-dispatch-columns className="flex min-w-0 flex-col gap-3 lg:min-h-0 lg:flex-1">
      <Head d={d} />
      {wide ? null : <NoticeSlot noticeRef={noticeRef} notice={notice} />}
      {d.autoPause.pause ? (
        <PauseBand
          compact
          pause={d.autoPause.pause}
          running={d.autoPause.running}
          onResume={d.canAssign ? d.autoPause.resume : null}
        />
      ) : null}
      {wide ? null : (
        <>
          <Button
            variant="secondary"
            className="self-start"
            aria-expanded={mapOpen}
            onClick={() => setMapOpen((value) => !value)}
          >
            {t(mapOpen ? "hide" : "show")}
          </Button>
          {mapOpen ? map : null}
        </>
      )}
      <div className="grid items-start gap-4 sm:grid-cols-[20rem_minmax(0,1fr)] lg:min-h-96 lg:flex-1 lg:grid-cols-[20rem_minmax(0,1fr)_20rem] lg:grid-rows-[minmax(0,1fr)] lg:items-stretch">
        <QueueColumn d={d} onOpen={open} />
        {wide ? <div className="min-h-0 min-w-0">{map}</div> : null}
        <SuggestionsColumn d={d} wide={wide} opened={opened} onChooseDriver={chooseDriver} />
      </div>
    </div>
  );
}
