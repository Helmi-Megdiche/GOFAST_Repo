"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { isValidTrackingCode } from "@fastgo/domain";
import { Alert, Button, Card, Icon, Ltr, Timeline, TimelineItem } from "@fastgo/ui";
import { ApiFileButton } from "@/components/api-file";
import { DateTime } from "@/components/money";
import { CancelPlacedOrder, CanceledNotice } from "@/components/order/cancel-placed-order";
import { Link } from "@/i18n/navigation";
import { trackOrderCreated } from "@/lib/analytics/matomo";
import { AuthRequiredError } from "@/lib/api/errors";
import { signInUrl } from "@/lib/api/unauthorized";
import { ordersPort } from "@/lib/data";
import type { OrderConfirmation } from "@/lib/data/ports";
import { useSession } from "@/lib/data/use-session";
import { checkingStep } from "@/lib/order/confirmation-step";
import { placedHere } from "@/lib/order/placed-here";
import { StepBusy } from "./busy";
import { StepHeading } from "./step-heading";
import { useAppChrome } from "./step-chrome";

type Result = { status: "error" } | { status: "ready"; order: OrderConfirmation | null };

/**
 * W16 (CMD-06). Only ?n=FG-XXXX-XXXX is in the URL; the order comes from the orders port. On the
 * api it is the account's order, so a missing or expired session goes to sign-in and back here,
 * except for a number this tab just placed without one (CMD-03): the number alone, no read. The
 * mock reads this device's orders, a guest's too. A failed read is an error, never "not found".
 * One read feeds the card and the cancel block. After a cancel the order is read again, and the card
 * stays meanwhile, so the cancel block keeps what it says.
 */
export function Confirmation({ heading }: { heading: ReactNode }) {
  const t = useTranslations("order.confirmation");
  const tError = useTranslations("orders.detail");
  const tCanceled = useTranslations("orders.cancel");
  const locale = useLocale();
  const app = useAppChrome();
  const params = useSearchParams();
  const code = params.get("n") ?? "";
  // CLX1: the confirmation e-mail links here; opening it later is not a new order for the analytics (FE-09).
  const fromEmail = params.get("from") === "email";
  const session = useSession();
  const [attempt, setAttempt] = useState(0);
  // The answer is kept with what it answers: an old one is never shown for a new number.
  const [stored, setStored] = useState<{ id: string; scope: string; result: Result } | null>(null);
  const scope = `${session?.accountId ?? ""}|${code}`;
  const id = `${scope}|${attempt}`;
  const guestPlaced = session === null && ordersPort().kind === "api" && placedHere(code);

  useEffect(() => {
    if (session === undefined || guestPlaced) return;
    const port = ordersPort();
    const signIn = () =>
      window.location.assign(signInUrl(locale, window.location.pathname + window.location.search));
    // A missing or malformed number is "not found" for anyone: no sign-in first.
    if (port.kind === "api" && !session && isValidTrackingCode(code)) {
      signIn();
      return;
    }
    let cancelled = false;
    port.getConfirmation(session, code).then(
      (order) => {
        if (!cancelled) setStored({ id, scope, result: { status: "ready", order } });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof AuthRequiredError) {
          signIn();
          return;
        }
        setStored({ id, scope, result: { status: "error" } });
      },
    );
    return () => {
      cancelled = true;
    };
    // `id` covers the account, the number and the retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, session]);

  // FE-09: "order created" when an order is really shown (never for "not found"); once per order and tab.
  const created = useRef(false);
  const shown = guestPlaced || (stored?.result.status === "ready" && stored.result.order !== null);
  useEffect(() => {
    if (!shown || fromEmail || created.current) return;
    created.current = true;
    trackOrderCreated(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  // The tab's title follows: "… | brand", its first part changes, as on the code page.
  const canceledTitle = tCanceled("canceled.title");
  const isCanceled =
    stored?.result.status === "ready" && stored.result.order?.status === "canceled";
  useEffect(() => {
    if (isCanceled) document.title = document.title.replace(/^[^|]*/, `${canceledTitle} `);
  }, [isCanceled, canceledTitle]);

  if (guestPlaced) return <GuestPlaced heading={heading} code={code} />;

  // A new read of the same account and number keeps the order it shows until the answer arrives.
  const rereading =
    stored?.scope === scope && stored.result.status === "ready" && stored.result.order !== null;
  if (!stored || (stored.id !== id && !rereading)) return <StepBusy />;
  const { result } = stored;

  if (result.status === "error") {
    return (
      <Alert tone="error">
        <span className="flex flex-col items-start gap-2">
          <h1 className="text-h4">{tError("error.title")}</h1>
          <Button size="sm" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
            {tError("error.retry")}
          </Button>
        </span>
      </Alert>
    );
  }

  const { order } = result;
  if (order === null) {
    // R202: a guest's order replayed after a sign-in belongs to the light account, not to this one.
    if (placedHere(code)) return <GuestPlaced heading={heading} code={code} />;
    return (
      <Card className="mx-auto flex w-full max-w-[640px] flex-col items-center gap-4 px-6 py-12 text-center">
        <h1 className="text-d2">{t("notFound.title")}</h1>
        <p className="text-lead">
          {ordersPort().kind === "api" ? t("notFound.textAccount") : t("notFound.text")}
        </p>
        <Button as={Link} href="/commander">
          {t("newOrder")}
        </Button>
      </Card>
    );
  }

  const { pickup, slipHref, cancelOffer } = order;
  if (order.status === "canceled") {
    // Nothing is placed any more: no tick, no tracking, no slip (also after a reload).
    return (
      <Frame app={app !== null}>
        <div className="flex flex-col gap-2">
          <StepHeading>{tCanceled("canceled.title")}</StepHeading>
          <OrderNumber code={order.code} />
        </div>
        <CanceledNotice cancel={order.cancel} titled={false} />
        {app ? (
          <HomeButton />
        ) : (
          <Button as={Link} href="/commander" size="lg">
            {t("newOrder")}
          </Button>
        )}
      </Frame>
    );
  }
  const checking = checkingStep(order.status);
  return (
    <Frame app={app !== null}>
      <Placed heading={heading} code={order.code} />
      {checking ? (
        <Timeline className="text-start">
          <TimelineItem state={checking}>{t("steps.checking")}</TimelineItem>
          {pickup ? (
            <TimelineItem state="todo">
              {t.rich("steps.pickup", {
                date: () => <DateTime value={pickup.startUtc} style="date" />,
                start: () => <DateTime value={pickup.startUtc} style="time" />,
                end: () => <DateTime value={pickup.endUtc} style="time" />,
              })}
            </TimelineItem>
          ) : null}
        </Timeline>
      ) : null}
      {app ? null : (
        <div className="flex flex-wrap justify-center gap-3">
          <Button as={Link} href={{ pathname: "/suivi", query: { n: order.code } }} size="lg">
            {t("track")}
          </Button>
          {slipHref ? (
            <Button as="a" href={slipHref(locale)} download variant="secondary" size="lg">
              <Icon name="dl" />
              {/* RV-28: only the mock serves a sample file. */}
              {t(ordersPort().kind === "api" ? "slip" : "slipExample")}
            </Button>
          ) : null}
          <Button
            as={Link}
            href="/commander"
            variant="ghost"
            className="border-transparent text-orange-dark"
          >
            {t("newOrder")}
          </Button>
        </div>
      )}
      {/* CMD-08: the same cancel as on C03, for the signed-in sender. */}
      {cancelOffer === null ? null : (
        <CancelPlacedOrder
          code={order.code}
          offer={cancelOffer}
          look="link"
          onChanged={() => setAttempt((n) => n + 1)}
        />
      )}
      {app ? <AppActions code={order.code} slip={slipHref?.(locale) ?? null} /> : null}
    </Frame>
  );
}

function Frame({ app, children }: { app: boolean; children: ReactNode }) {
  return app ? (
    <div className="flex w-full flex-1 flex-col items-center gap-6 pt-8 pb-[calc(1rem+var(--inset-bottom))] text-center">
      {children}
    </div>
  ) : (
    <Card className="flex w-full flex-col items-center gap-6 px-6 py-12 text-center">
      {children}
    </Card>
  );
}

/** AC11 in the app: the order's own screen, then home. */
function AppActions({ code, slip }: { code: string; slip: string | null }) {
  const t = useTranslations("order.confirmation");
  const c = useTranslations("notFound");
  const detail = useTranslations("orders.detail");
  return (
    <div className="mt-auto flex w-full flex-col gap-3">
      <Button as={Link} href={`/compte/commandes/${code}`} size="lg" fullWidth>
        {t("track")}
      </Button>
      {slip ? (
        <ApiFileButton href={slip} fileName={`${code}.pdf`} variant="secondary" size="lg" fullWidth>
          <Icon name="dl" />
          {detail("slip")}
        </ApiFileButton>
      ) : null}
      <Button as={Link} href="/" variant="ghost" size="lg" fullWidth>
        {c("home")}
      </Button>
    </div>
  );
}

/** The check mark, the title and the order number. */
function Placed({ heading, code }: { heading: ReactNode; code: string }) {
  return (
    <>
      <span className="flex size-16 motion-safe:animate-pop items-center justify-center rounded-full bg-success-light text-success">
        <Icon name="check" size="lg" />
      </span>
      <div className="flex flex-col gap-2">
        {heading}
        <OrderNumber code={code} />
      </div>
    </>
  );
}

function OrderNumber({ code }: { code: string }) {
  const t = useTranslations("order.confirmation");
  return (
    <p className="text-lead">
      {t.rich("number", {
        code: () => (
          <Ltr mono className="font-semibold text-ink">
            {code}
          </Ltr>
        ),
      })}
    </p>
  );
}

function HomeButton() {
  const t = useTranslations("notFound");
  return (
    <div className="mt-auto w-full">
      <Button as={Link} href="/" size="lg" fullWidth>
        {t("home")}
      </Button>
    </div>
  );
}

/** CMD-03: the order of a guest with no session on this tab. Only its number is known here. */
function GuestPlaced({ heading, code }: { heading: ReactNode; code: string }) {
  const t = useTranslations("order.confirmation");
  if (useAppChrome())
    return (
      <Frame app>
        <Placed heading={heading} code={code} />
        <HomeButton />
      </Frame>
    );
  return (
    <Card className="flex w-full flex-col items-center gap-6 px-6 py-12 text-center">
      <Placed heading={heading} code={code} />
      <div className="flex flex-wrap justify-center gap-3">
        <Button as={Link} href={{ pathname: "/suivi", query: { n: code } }} size="lg">
          {t("track")}
        </Button>
        <Button
          as={Link}
          href="/commander"
          variant="ghost"
          className="border-transparent text-orange-dark"
        >
          {t("newOrder")}
        </Button>
      </div>
      <div className="flex flex-col items-center gap-3">
        <p className="text-sm">{t("guest.text")}</p>
        <Button as={Link} href="/mot-de-passe" variant="secondary">
          {t("guest.password")}
        </Button>
      </div>
    </Card>
  );
}
