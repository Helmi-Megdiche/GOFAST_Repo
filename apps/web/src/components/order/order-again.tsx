"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, cn, Dialog } from "@fastgo/ui";
import { useSignInRedirect } from "@/components/account/use-sign-in-redirect";
import { useRouter } from "@/i18n/navigation";
import { ServerError } from "@/lib/api/errors";
import { ordersPort } from "@/lib/data";
import type { OrderDetail } from "@/lib/data/account-orders";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import { NetworkError } from "@/lib/data/orders";
import type { OrderCopyView } from "@/lib/data/ports";
import { getSession, sessionOwner, type Session } from "@/lib/data/session";
import { FINAL_ORDER_STATES } from "@/lib/data/states";
import { now } from "@/lib/order/clock";
import { loadDraft } from "@/lib/order/draft";
import { exampleAvailableSlots } from "@/lib/order/example-data";
import { draftHasInput, draftUntouchable, seedFromOrder } from "@/lib/order/reorder";

type Ask = { copy: OrderCopyView; session: Session; replace: boolean; cod: boolean };

/**
 * CMD-11: "Order again" on a finished order, on C03 and in the Android app. `inApp`: full width, and
 * the first pickup slot is set as for any order started in the app, so it opens on the offers.
 */
export function OrderAgain({ order, inApp = false }: { order: OrderDetail; inApp?: boolean }) {
  const t = useTranslations("orders.again");
  const router = useRouter();
  const signInAgain = useSignInRedirect();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const closed = [order.sender.name, order.recipient.name].includes(CLOSED_ACCOUNT_NAME);
  if (!FINAL_ORDER_STATES.includes(order.status) || closed) return null;

  function working(value: boolean) {
    busyRef.current = value;
    setBusy(value);
  }

  async function seed(copy: OrderCopyView, session: Session) {
    working(true);
    const slot = inApp ? (exampleAvailableSlots(now())[0] ?? null) : null;
    const outcome = await seedFromOrder(copy, session, { slot, wanted: () => mounted.current });
    // Busy until the order flow replaces this screen: a second tap starts nothing.
    if (outcome === "dropped") working(false);
    else router.push("/commander");
  }

  async function start() {
    const session = getSession();
    if (busyRef.current || !session) return;
    setFailed(false);
    // R202, GH-143: /commander already shows the order that waits.
    if (draftUntouchable()) return router.push("/commander");
    working(true);
    try {
      const result = await ordersPort().getOrderCopy(session, order.code);
      if (!mounted.current || sessionOwner() !== session.userId) return working(false);
      if (result.status === "notFound") {
        setFailed(true);
        return working(false);
      }
      if (draftUntouchable()) return router.push("/commander");
      const replace = draftHasInput(loadDraft(), inApp);
      const cod = result.copy.parcel.codMillimes.some((millimes) => millimes > 0);
      if (!replace && !cod) return void (await seed(result.copy, session));
      setAsk({ copy: result.copy, session, replace, cod });
      working(false);
    } catch (error) {
      working(false);
      if (signInAgain(error)) return;
      if (!(error instanceof NetworkError || error instanceof ServerError)) throw error;
      setFailed(true);
    }
  }

  return (
    <div className={cn("flex flex-col gap-2", !inApp && "max-w-full min-w-0 items-start")}>
      <Button
        size={inApp ? "lg" : undefined}
        fullWidth={inApp}
        aria-disabled={busy || undefined}
        onClick={() => void start()}
      >
        {busy ? t("busy") : t("button")}
      </Button>
      {failed ? <Alert tone="error">{t("failed")}</Alert> : null}
      <Dialog
        open={ask !== null}
        onClose={() => setAsk(null)}
        title={t("title")}
        actions={
          <>
            <Button type="submit" variant="ghost" autoFocus>
              {t("cancel")}
            </Button>
            <Button type="submit" onClick={() => ask && void seed(ask.copy, ask.session)}>
              {t("continue")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          {ask?.replace ? <p>{t("replace")}</p> : null}
          {ask?.cod ? <p>{t("cod")}</p> : null}
        </div>
      </Dialog>
    </div>
  );
}
