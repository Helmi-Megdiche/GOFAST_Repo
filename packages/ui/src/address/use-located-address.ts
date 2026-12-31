"use client";

import { useEffect, useRef, useState } from "react";
import {
  samePin,
  withDelegation,
  withPin,
  withPinCheck,
  withSuggestion,
  type LocatedAddress,
  type Pin,
  type ZoneResult,
} from "@fastgo/domain";
import type { AddressSuggestion } from "./types";

/** What a zone check answers: "limited" after too many tries, "unavailable" for no usable answer. */
export type ZoneCheck = ZoneResult | { status: "limited" } | { status: "unavailable" };

/**
 * An address with a délégation and a pin (GH-158): the pick and its zone check. The check runs on the
 * pin when there is one (CMD-02), else on the délégation; typing never changes either.
 */
export function useLocatedAddress<A extends LocatedAddress>({
  value,
  onChange,
  checkZone,
}: {
  value: A;
  onChange: (next: A) => void;
  checkZone: (address: A) => Promise<ZoneCheck>;
}) {
  const [checking, setChecking] = useState(false);
  const [checkFailed, setCheckFailed] = useState<"failed" | "limited" | null>(null);
  // The zone check answers after the visitor may have typed again: merge into the latest value.
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  }, [value]);
  /** The pin or délégation whose check is on its way. */
  const asked = useRef<string | null>(null);
  const keyOf = (address: A) =>
    address.pin ? `${address.pin.x},${address.pin.y}` : (address.zoneId ?? null);

  async function check(address: A) {
    const key = keyOf(address);
    asked.current = key;
    setChecking(true);
    setCheckFailed(null);
    const zone = await checkZone(address);
    if (asked.current === key) asked.current = null;
    // Another délégation or pin was chosen meanwhile: its own check answers.
    const now = latest.current;
    if (now.zoneId !== address.zoneId || !samePin(now.pin, address.pin)) return;
    setChecking(false);
    if (zone.status === "in-zone" || zone.status === "out-of-zone") {
      onChange(address.pin ? withPinCheck(now, zone) : { ...now, zone });
    } else {
      setCheckFailed(zone.status === "limited" ? "limited" : "failed");
    }
  }

  /** A new pin or délégation: kept, then checked. */
  function locate(next: A) {
    latest.current = next;
    onChange(next);
    setCheckFailed(null);
    if (next.pin || next.zoneId) void check(next);
    else setChecking(false);
  }

  const pick = (zoneId: string) => locate(withDelegation(latest.current, zoneId));
  const place = (pin: Pin | null) => locate(withPin(latest.current, pin));

  // A saved draft whose check never answered (reload, failure) is checked when the step opens.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the check starts on open
    if ((value.zoneId || value.pin) && !value.zone) void check(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A pin or a délégation that arrives from outside with no zone (a saved address, CMD-02) is
  // checked once: the dependency stays the same after a failure, and `asked` skips the check `locate`
  // already sent.
  const unchecked = value.zone ? null : keyOf(value);
  useEffect(() => {
    if (unchecked && asked.current !== unchecked) void check(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unchecked]);

  // A pickup point or a saved address picked during a check takes the délégation away: nothing is checked.
  const located = Boolean(value.zoneId || value.pin);
  const status =
    checking && located
      ? ("checking" as const)
      : value.zone?.status === "in-zone"
        ? ("inZone" as const)
        : value.zone?.status === "out-of-zone"
          ? ("outOfZone" as const)
          : null;

  return {
    pick,
    /** CMD-02: the pin placed, moved or removed (null). */
    place,
    /** CMD-02: a suggestion picked before the map is known: what was located was another place. */
    hold: (text: string) => locate(withDelegation({ ...latest.current, text }, "")),
    /** CMD-02: a picked suggestion; with no map its délégation, never an unseen pin. */
    suggest: ({ text, pin, zoneId }: AddressSuggestion, hasMap: boolean) =>
      locate(
        hasMap
          ? withSuggestion(latest.current, text, pin)
          : withDelegation({ ...latest.current, text }, zoneId ?? ""),
      ),
    /** Checking, served or not served; null when there is nothing to say. */
    status,
    /** The check of the pin or délégation did not answer. */
    checkFailed: checkFailed && !checking && located ? checkFailed : null,
    retryCheck: () => void check(latest.current),
  };
}
