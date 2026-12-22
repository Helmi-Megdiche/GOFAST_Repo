"use client";

import { useEffect, useState } from "react";
import { orderAccountPort } from "@/lib/data";
import { getSession } from "@/lib/data/session";

/**
 * R605: the unpaid return fees of the signed-in customer, asked when a screen opens (GH-125); null
 * while loading or unknown. Kept for this screen only. `asked` asks again for the same account.
 */
export function useReturnBalance(asked: number): number | null {
  const session = getSession();
  const accountId = session?.accountId ?? null;
  const key = `${accountId ?? ""}|${session?.userId ?? ""}`;
  const [answer, setAnswer] = useState<{ key: string; millimes: number | null } | null>(null);
  useEffect(() => {
    let live = true;
    void orderAccountPort()
      .returnBalanceMillimes(accountId)
      .then((millimes) => {
        if (live) setAnswer({ key, millimes });
      });
    return () => {
      live = false;
    };
  }, [key, accountId, asked]);
  return answer && answer.key === key ? answer.millimes : null;
}
