"use client";

import { useEffect, useRef, useState } from "react";
import type { DeliveryDriverView } from "@/lib/data/delivery-driver";
import { watchDriver } from "@/lib/data/driver-watch";

/**
 * SUI-06: the driver of the delivery `id` while `active` (the order is in transit), for C03 and D1.
 * See watchDriver for when it asks. `onOver` reads the page again once the delivery is over; false when that failed.
 */
export function useDeliveryDriver({
  id,
  active,
  read,
  onOver,
}: {
  id: string;
  active: boolean;
  read: () => Promise<DeliveryDriverView | null>;
  onOver: () => Promise<boolean>;
}): DeliveryDriverView | null {
  const [stored, setStored] = useState<{ id: string; view: DeliveryDriverView } | null>(null);
  const latest = useRef({ read, onOver });
  useEffect(() => {
    latest.current = { read, onOver };
  });
  useEffect(() => {
    if (!active) return;
    const stop = watchDriver({
      read: () => latest.current.read(),
      publish: (view) => setStored({ id, view }),
      onOver: () => latest.current.onOver(),
      doc: document,
    });
    return () => {
      stop();
      setStored(null);
    };
  }, [id, active]);
  return active && stored?.id === id ? stored.view : null;
}
