import { useCallback, useEffect, useRef } from "react";
import type { DeliveryMemory, ParcelState } from "@/components/delivery-memory";

type Flight = { parcelIds: string[]; state: ParcelState; done: Promise<unknown> };

/**
 * LIV-10: a screen that sends an action live. The driver may leave it before the answer: its parcels then count as waiting until the
 * answer (or until the action is in the queue), so the same parcel cannot be started again behind it.
 */
export function useFlight(delivery: DeliveryMemory, missionId: string) {
  const mounted = useRef(true);
  const flight = useRef<Flight | null>(null);
  const leave = useRef(delivery.leave);
  useEffect(() => {
    leave.current = delivery.leave;
  }, [delivery.leave]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const now = flight.current;
      if (now !== null) leave.current(missionId, now.parcelIds, now.state, now.done);
    };
  }, [missionId]);
  const fly = useCallback(
    async (parcelIds: string[], state: ParcelState, work: () => Promise<void>): Promise<void> => {
      const done = work();
      const mine = { parcelIds, state, done };
      flight.current = mine;
      if (!mounted.current) leave.current(missionId, parcelIds, state, done);
      try {
        await done;
      } finally {
        if (flight.current === mine) flight.current = null;
      }
    },
    [missionId],
  );
  return { mounted, fly };
}
