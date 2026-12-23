"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { fetchAlerts } from "@/lib/alerts";
import { useRead } from "../orders/use-read";

type Value = { count: number | null; refresh: () => void };

const AlertCountContext = createContext<Value>({ count: null, refresh: () => {} });

/**
 * The number of open alerts of the role (RA7), read once for the shell: the bell, the tabs of /alertes and the dashboard share it. It is
 * read again on alert.created, alert.updated, a reconnect and a resync. `null` while it is not known: a failed read is never shown as 0.
 */
export function AlertCountProvider({ children }: { children: ReactNode }) {
  const { answer, refresh } = useRead(
    (client) => fetchAlerts(client, { state: "open", limit: 1 }),
    "alert-count",
    ["alert.created", "alert.updated"],
  );
  const count = answer?.status === "ok" ? answer.openCount : null;
  const value = useMemo(() => ({ count, refresh }), [count, refresh]);
  return <AlertCountContext.Provider value={value}>{children}</AlertCountContext.Provider>;
}

export const useAlertCount = (): Value => useContext(AlertCountContext);
