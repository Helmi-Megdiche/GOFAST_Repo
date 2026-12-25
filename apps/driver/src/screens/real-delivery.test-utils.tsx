import { createContext, useContext, useEffect, type ReactNode } from "react";
import { useDeliveryMemory, type DeliveryMemory } from "@/components/delivery-memory";
import type { Mission } from "@/lib/data";

/** Tests only: the screens on the real delivery memory and sender (the mission port stays each test's mock). */
export const seen: { delivery: DeliveryMemory | null } = { delivery: null };

const NOW_MS = Date.parse("2026-12-09T10:00:00.000Z");
const noteServerTime = () => {};
const refresh = () => Promise.resolve();
const Context = createContext<unknown>(null);

/** For `vi.mock("@/components/missions-provider", …)`. */
export const providerMock = { useMissions: () => useContext(Context) };

export function RealDelivery({
  children,
  missions,
}: {
  children: ReactNode;
  /** The mission list the routes read, from the live queue as the app's provider does. */
  missions?: (delivery: DeliveryMemory) => Mission[];
}) {
  const delivery = useDeliveryMemory({ driverId: "d1", noteServerTime, refresh });
  useEffect(() => {
    seen.delivery = delivery;
  });
  return (
    <Context
      value={{
        delivery,
        refresh,
        noteServerTime,
        serverNowMs: () => NOW_MS,
        ...(missions === undefined
          ? {}
          : { missions: missions(delivery), duty: { onDuty: true }, failed: false }),
      }}
    >
      {children}
    </Context>
  );
}
