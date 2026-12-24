import { useEffect, useMemo, useState } from "react";
import { Navigate, Outlet, useLocation, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Confirmation } from "@/components/order/confirmation";
import { StepBusy } from "@/components/order/busy";
import { OrderCodeStep } from "@/components/order/order-code-step";
import { OrderEntry } from "@/components/order/order-entry";
import { OutOfZone } from "@/components/order/out-of-zone";
import { ParcelStep } from "@/components/order/parcel-step";
import { RecipientStep } from "@/components/order/recipient-step";
import { ReviewStep } from "@/components/order/review-step";
import { SenderStep } from "@/components/order/sender-step";
import { ServiceStep } from "@/components/order/service-step";
import { OrderChromeProvider } from "@/components/order/step-chrome";
import { StepHeading } from "@/components/order/step-heading";
import { SuspendedGate } from "@/components/order/suspended-gate";
import { signInUrl } from "@/lib/api/unauthorized";
import { useSession } from "@/lib/data/use-session";
import { STEPS, type StepId } from "@/lib/order/steps";
import { SCREEN, ScreenHeader } from "~/components/screen-header";
import { Splash } from "~/components/splash";
import { setBackStep } from "~/lib/back";
import { contactPicker } from "~/lib/contacts";
import { takeWaitingDestination } from "~/lib/destination";
import { prepareSender } from "~/lib/prepare-sender";

/** Ordering needs a signed-in person; the website's steps below are told they are in the app. */
export function OrderLayout() {
  const session = useSession();
  const locale = useLocale();
  const { pathname, search } = useLocation();
  const chrome = useMemo(() => ({ pickContact: contactPicker() }), []);
  if (session === undefined) return <Splash />;
  if (session === null) return <Navigate to={signInUrl(locale, pathname + search)} replace />;
  return (
    <OrderChromeProvider value={chrome}>
      <Outlet />
    </OrderChromeProvider>
  );
}

/** /commander: fills the sender from the account, then opens the first incomplete step. */
export function OrderIndex() {
  const session = useSession();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!session) return;
    let gone = false;
    void Promise.all([prepareSender(session), takeWaitingDestination()]).finally(() => {
      if (!gone) setReady(true);
    });
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per person
  }, [session?.accountId]);
  return (
    <div className={SCREEN}>
      <main id="main" className="px-4 pt-4">
        {ready ? <OrderEntry /> : <StepBusy />}
      </main>
    </div>
  );
}

type ScreenId = StepId | "code" | "outOfZone" | "confirmation";

export function OrderScreen({ screen }: { screen: ScreenId }) {
  const words = useTranslations();
  const t = useTranslations("clientApp.order");
  const step = (STEPS as readonly string[]).indexOf(screen) + 1;
  const [suspended, setSuspended] = useState(false);
  const titles: Record<ScreenId, string | null> = {
    sender: words("order.sender.title"),
    recipient: words("order.recipient.title"),
    parcel: words("order.parcel.title"),
    service: t("when"),
    review: words("order.review.title"),
    code: words("auth.code.title"),
    // The screen itself names the side that is out of zone.
    outOfZone: null,
    confirmation: null,
  };
  const title = suspended ? null : titles[screen];
  const heading = title ? (
    <StepHeading className="text-xl font-semibold outline-none">{title}</StepHeading>
  ) : null;
  return (
    <div className={SCREEN} data-app-order="">
      <ScreenHeader
        heading={heading}
        end={step && !suspended ? t("stepOf", { n: step, total: 5 }) : null}
      />
      <main id="main" className="flex flex-1 flex-col px-4">
        {step ? (
          <SuspendedGate onSuspended={() => setSuspended(true)}>
            <Step id={screen as StepId} />
          </SuspendedGate>
        ) : screen === "code" ? (
          <OrderCodeStep heading={null} />
        ) : screen === "outOfZone" ? (
          <OutOfZone />
        ) : (
          <Done />
        )}
      </main>
    </div>
  );
}

function Step({ id }: { id: StepId }) {
  const Body = {
    sender: SenderStep,
    recipient: RecipientStep,
    parcel: ParcelStep,
    service: ServiceStep,
    review: ReviewStep,
  }[id];
  return <Body heading={null} />;
}

/** AC11. The order is sent: the arrow and Android Back go home, never to an emptied order. */
function Done() {
  const t = useTranslations("clientApp.order");
  const locale = useLocale();
  const navigate = useNavigate();
  useEffect(() => {
    setBackStep(() => void navigate(`/${locale}`, { replace: true }));
    return () => setBackStep(null);
  }, [locale, navigate]);
  return (
    <Confirmation
      heading={
        <StepHeading className="font-display text-2xl font-bold outline-none">
          {t("done")}
        </StepHeading>
      }
    />
  );
}
