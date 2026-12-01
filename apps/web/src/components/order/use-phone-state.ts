"use client";

import { useEffect, useState } from "react";
import { orderAccountPort } from "@/lib/data";
import type { PhoneState } from "@/lib/data/ports";
import { getSession } from "@/lib/data/session";

/**
 * What the account says about the sender phone, asked when a screen opens (GH-125); null while
 * loading. Kept for this screen only, and asked again when the session account or the phone changes.
 */
export function usePhoneState(phone: string | null): PhoneState | null {
  const key = phone == null ? null : `${getSession()?.userId ?? ""}|${phone}`;
  const [answer, setAnswer] = useState<{ key: string; state: PhoneState } | null>(null);
  useEffect(() => {
    if (key == null || phone == null) return;
    let live = true;
    void orderAccountPort()
      .phoneState(phone)
      .then((state) => {
        if (live) setAnswer({ key, state });
      });
    return () => {
      live = false;
    };
  }, [key, phone]);
  return answer && answer.key === key ? answer.state : null;
}
