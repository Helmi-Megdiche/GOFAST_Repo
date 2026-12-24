import { useCallback, useEffect, useRef, useState } from "react";
import type { ActivityRefusal, ActivityResult } from "@/lib/data";

export type ActivityLoad<T> =
  { status: "loading" } | { status: "error"; reason: ActivityRefusal } | { status: "ok"; value: T };

/**
 * One read of the history or the planning, read again when `key` changes, when the app comes back to the foreground and on demand.
 * A lost or failed refresh keeps the last good answer of the same key; `outOfRange` and an ended session do not.
 */
export function useActivity<T>(
  key: string,
  read: () => Promise<ActivityResult<T>>,
): { load: ActivityLoad<T>; reload(): Promise<void> } {
  const [state, setState] = useState<{ key: string; load: ActivityLoad<T> }>({
    key,
    load: { status: "loading" },
  });
  const latest = useRef(0);
  const reader = useRef(read);
  useEffect(() => {
    reader.current = read;
  });

  const reload = useCallback(async () => {
    const mine = ++latest.current;
    let result: ActivityResult<T>;
    try {
      result = await reader.current();
    } catch {
      result = { ok: false, reason: "unavailable" };
    }
    if (mine !== latest.current) return;
    setState((was) => {
      if (result.ok) return { key, load: { status: "ok", value: result.value } };
      const transient = result.reason === "offline" || result.reason === "unavailable";
      if (transient && was.key === key && was.load.status === "ok") return was;
      return { key, load: { status: "error", reason: result.reason } };
    });
  }, [key]);

  useEffect(() => {
    const again = () => void reload();
    const shown = () => {
      if (document.visibilityState === "visible") again();
    };
    queueMicrotask(again);
    window.addEventListener("focus", again);
    window.addEventListener("storage", again);
    document.addEventListener("visibilitychange", shown);
    return () => {
      window.removeEventListener("focus", again);
      window.removeEventListener("storage", again);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [reload]);

  const retry = useCallback(async () => {
    setState({ key, load: { status: "loading" } });
    await reload();
  }, [key, reload]);

  return { load: state.key === key ? state.load : { status: "loading" }, reload: retry };
}
