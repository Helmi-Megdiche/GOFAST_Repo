import { useEffect, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Button } from "@fastgo/ui";
import { OrderUnavailable, useOrderDetail } from "@/components/account/order-detail";
import { OrderRatingCard } from "@/components/rating/order-rating-card";
import type { OrderDetail } from "@/lib/data/account-orders";
import { ScreenHeader } from "~/components/screen-header";
import { backStepWhenDirect, leaveStep } from "~/lib/back";
import { APP_SCREEN, ORDERS_PATH } from "./order-detail";

/** AC15: the website's rating form on its own screen. */
export function OrderRatingScreen() {
  const { code = "" } = useParams();
  return <Rate key={code} code={code} />;
}

function Rate({ code }: { code: string }) {
  const app = useTranslations("clientApp.orders");
  const words = useTranslations();
  const locale = useLocale();
  const navigate = useNavigate();
  useEffect(
    () =>
      backStepWhenDirect(
        () => void navigate(`/${locale}${ORDERS_PATH}/${code}`, { replace: true }),
      ),
    [locale, navigate, code],
  );
  const { state, reload } = useOrderDetail(code);
  const back = (
    <Button
      variant="secondary"
      size="lg"
      fullWidth
      onClick={() => {
        if (!leaveStep()) void navigate(-1);
      }}
    >
      {words("orders.detail.title")}
    </Button>
  );

  return (
    <div className={`${APP_SCREEN} bg-page`} data-app-orders="">
      <ScreenHeader title={app("rateTitle")} close />
      <main id="main" className="flex flex-col gap-4 px-4 pt-4 pb-[calc(1rem+var(--inset-bottom))]">
        {state.status !== "ready" || state.data.status === "notFound" ? (
          <OrderUnavailable
            state={state}
            reload={reload}
            base={ORDERS_PATH}
            back={words("orders.detail.back")}
          />
        ) : (
          <Rating order={state.data.order} reload={reload} back={back} />
        )}
      </main>
    </div>
  );
}

/** Never an empty screen: rated, open, closed, not read, or not to be rated. */
function Rating({
  order,
  reload,
  back,
}: {
  order: OrderDetail;
  reload: () => void;
  back: ReactNode;
}) {
  const words = useTranslations();
  const state = order.rating?.state;
  if (state === "open" || state === "rated")
    return <OrderRatingCard order={order} onChanged={reload} after={back} />;
  const unread =
    order.rating === null &&
    (order.status === "delivered" || order.status === "partially_delivered");
  return (
    <>
      {unread ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {words("orders.detail.error.title")}
            <Button variant="secondary" onClick={reload}>
              {words("orders.detail.error.retry")}
            </Button>
          </span>
        </Alert>
      ) : (
        <Alert tone="info">
          {words(state === "closed" ? "rating.closed" : "clientApp.orders.notRateable")}
        </Alert>
      )}
      {back}
    </>
  );
}
