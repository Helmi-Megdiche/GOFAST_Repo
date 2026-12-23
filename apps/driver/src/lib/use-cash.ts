import { useCallback, useEffect, useRef, useState } from "react";
import { cashPort, type CashSession } from "@/lib/data";
import { POLL_MS } from "@/lib/poll";

export type CashLoad =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "ok";
      /** The driver's `open` session with its entries, or null. */
      open: CashSession | null;
      /** The sessions the driver still has something to follow or answer: `declared`, `counted`, then the gaps settled without them (GH-466). */
      pending: CashSession[];
    };

/** The driver's own cash, read again every POLL_MS, on focus and on demand. A failed read is an error, never "no cash" (RV-28). */
export function useCash(): { load: CashLoad; reload(): Promise<void> } {
  const [load, setLoad] = useState<CashLoad>({ status: "loading" });
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const [list, settled] = await Promise.all([
        cashPort().sessions(["open", "declared", "counted"]),
        cashPort().settledUnanswered(),
      ]);
      const openRow = list.find((s) => s.status === "open");
      const open = openRow === undefined ? null : await cashPort().session(openRow.id);
      // A gap settled between the two reads is in both: its newer state is the one shown.
      const pending = [
        ...list.filter((s) => s.status !== "open" && !settled.some((x) => x.id === s.id)),
        ...settled,
      ];
      if (mine === latest.current) setLoad({ status: "ok", open, pending });
    } catch {
      // A read that failed after a good one keeps the last good screen: only the first read shows the error.
      if (mine === latest.current)
        setLoad((was) => (was.status === "ok" ? was : { status: "error" }));
    }
  }, []);
  useEffect(() => {
    const again = () => void reload();
    queueMicrotask(again);
    const timer = window.setInterval(again, POLL_MS);
    window.addEventListener("focus", again);
    window.addEventListener("storage", again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", again);
      window.removeEventListener("storage", again);
    };
  }, [reload]);
  return { load, reload };
}
