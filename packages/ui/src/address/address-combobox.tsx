"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslations } from "use-intl";
import { Input, type InputProps } from "../components/input";
import { createAddressSearcher } from "./address-search";
import { OsmCredit } from "./osm-credit";
import type { AddressSearchAnswer, AddressSuggestion } from "./types";

/**
 * CMD-02: the address text as a combobox of places (W11, W12, C08). The search only helps: when it
 * is off, slow or refused this is a plain text field.
 */
export function AddressCombobox({
  value,
  onType,
  onPick,
  hasMap,
  onBlur,
  search,
  delegationName,
  ...input
}: Omit<InputProps, "value" | "onChange" | "onBlur"> & {
  value: string;
  onType: (text: string) => void;
  onPick: (suggestion: AddressSuggestion) => void;
  /** False: there is no map to place a pin on. Undefined: not known yet. */
  hasMap: boolean | undefined;
  onBlur?: () => void;
  /** The places for a text. */
  search: (text: string, signal: AbortSignal) => Promise<AddressSearchAnswer>;
  /** A délégation's name in the page's language, "" when not known. */
  delegationName: (zoneId: string) => string;
}) {
  const t = useTranslations("order.address.search");
  const listId = useId();
  const [found, setFound] = useState<AddressSuggestion[] | null>(null);
  const [active, setActive] = useState(-1);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const latestSearch = useRef(search);
  useEffect(() => {
    latestSearch.current = search;
  });
  // The ref is read when a search runs, never during render.
  // eslint-disable-next-line react-hooks/refs
  const [searcher] = useState(() =>
    createAddressSearcher({
      initial: value,
      search: (text, signal) => latestSearch.current(text, signal),
      onResults: (next) => {
        setFound(next);
        setActive(-1);
      },
    }),
  );
  useEffect(() => () => searcher.stop(), [searcher]);

  // A text that did not come from the keyboard is not searched.
  const typed = useRef(value);
  useEffect(() => {
    if (value === typed.current) return;
    typed.current = value;
    searcher.fill(value);
  }, [value, searcher]);

  const count = found?.length ?? 0;
  const open = focused && !dismissed && count > 0;
  const none = focused && !dismissed && found !== null && count === 0;
  const optionId = (index: number) => `${listId}-${index}`;

  useEffect(() => {
    if (open && active >= 0)
      document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, listId]);

  function pick(suggestion: AddressSuggestion) {
    const max = input.maxLength;
    const text = max ? suggestion.text.slice(0, max) : suggestion.text;
    typed.current = text;
    searcher.fill(text);
    onPick({ ...suggestion, text });
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    const down = event.key === "ArrowDown";
    if ((down || event.key === "ArrowUp") && count > 0) {
      event.preventDefault();
      if (!open) {
        setDismissed(false);
        setActive(down ? 0 : count - 1);
      } else if (down) setActive((at) => (at + 1) % count);
      else setActive((at) => (at <= 0 ? count - 1 : at - 1));
    } else if (event.key === "Enter" && open) {
      const chosen = found?.[active];
      if (chosen) {
        event.preventDefault();
        pick(chosen);
      } else setDismissed(true);
    } else if (event.key === "Escape" && (open || none)) {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(true);
      setActive(-1);
    } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      setActive(-1);
    }
  }

  return (
    <div
      className="relative"
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <Input
        {...input}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        value={value}
        // A French address on the Arabic page keeps its number in front.
        dir={value ? "auto" : undefined}
        onChange={(event) => {
          const text = event.target.value;
          typed.current = text;
          setDismissed(false);
          // A browser that fills a field the visitor is not in asks nothing.
          if (document.activeElement === event.target) searcher.type(text);
          else searcher.fill(text);
          onType(text);
        }}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
      />
      {/* mousedown is stopped so a click or tap in the list keeps the field focused. */}
      {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
      <div
        hidden={!open}
        onMouseDown={(event) => event.preventDefault()}
        className="absolute inset-x-0 top-full z-30 mt-1 overflow-hidden rounded-md border border-field-border bg-surface shadow-card"
      >
        <Places
          id={listId}
          places={open ? found! : []}
          active={active}
          onActive={setActive}
          onPick={pick}
          optionId={optionId}
          delegationName={delegationName}
        />
      </div>
      <p role="status" className={none ? "mt-1.5 text-2xs font-medium text-ink" : "sr-only"}>
        {none ? t(hasMap === false ? "noneNoMap" : "none") : open ? t("count", { count }) : ""}
      </p>
    </div>
  );
}

function Places({
  id,
  places,
  active,
  onActive,
  onPick,
  optionId,
  delegationName,
}: {
  id: string;
  places: AddressSuggestion[];
  active: number;
  onActive: (index: number) => void;
  onPick: (place: AddressSuggestion) => void;
  optionId: (index: number) => string;
  delegationName: (zoneId: string) => string;
}) {
  const t = useTranslations("order.address");
  return (
    <figure>
      <ul id={id} role="listbox" aria-label={t("search.listLabel")}>
        {places.map((place, index) => (
          // The keys are on the combobox: the focus never leaves it (aria-activedescendant).
          // eslint-disable-next-line jsx-a11y/click-events-have-key-events
          <li
            key={index}
            id={optionId(index)}
            role="option"
            aria-selected={index === active}
            onMouseMove={() => onActive(index)}
            onClick={() => onPick(place)}
            className="flex min-h-11 cursor-pointer flex-col justify-center gap-0.5 border-b border-line px-3 py-2 aria-selected:bg-fill aria-selected:shadow-[inset_0_0_0_2px_var(--fg-orange)]"
          >
            {/* self-start: a name in the other script still lines up with the page. */}
            <bdi
              dir="auto"
              className="max-w-full self-start text-sm font-medium break-words text-ink"
            >
              {place.name}
            </bdi>
            <PlaceWhere place={place} delegationName={delegationName} />
          </li>
        ))}
      </ul>
      {places.length > 0 ? (
        <div className="px-3">
          <OsmCredit />
        </div>
      ) : null}
    </figure>
  );
}

/** Under the name: the area, then the délégation in the page's language or "not served". */
function PlaceWhere({
  place,
  delegationName,
}: {
  place: AddressSuggestion;
  delegationName: (zoneId: string) => string;
}) {
  const t = useTranslations("order.address");
  const delegation = place.zoneId ? delegationName(place.zoneId) : "";
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs">
      {place.area ? (
        <bdi dir="auto" className="break-words text-muted">
          {place.area}
        </bdi>
      ) : null}
      {place.zoneId === null ? (
        <span className="font-medium text-danger">{t("outOfZone")}</span>
      ) : delegation ? (
        <span className="rounded-full border border-line px-2 text-ink">
          <bdi>{delegation}</bdi>
        </span>
      ) : null}
    </span>
  );
}
