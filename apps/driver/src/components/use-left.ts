import { useCallback, useEffect, useRef } from "react";

/** LIV-10: gives the signal that is aborted when the screen is left, for the sender (`submit`'s `left`). */
export function useLeft(): () => AbortSignal {
  const controller = useRef(new AbortController());
  useEffect(() => {
    // A new one after a remount of the effect (StrictMode): an aborted signal stays aborted.
    if (controller.current.signal.aborted) controller.current = new AbortController();
    const mine = controller.current;
    return () => mine.abort();
  }, []);
  return useCallback(() => controller.current.signal, []);
}
