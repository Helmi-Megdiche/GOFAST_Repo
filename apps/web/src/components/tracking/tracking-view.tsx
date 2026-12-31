"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Card,
  Container,
  Icon,
  Input,
  Section,
  Timeline,
  TimelineItem,
} from "@fastgo/ui";
import { DateTime } from "@/components/money";
import { ArrivalTime } from "@/components/arrival-time";
import { ORDER_STATUS_LOOK, OrderStatusBadge } from "@/components/account/order-status";
import { EndedSummary } from "@/components/ended-summary";
import { PageHero } from "@/components/page-hero";
import { Link, useRouter } from "@/i18n/navigation";
import { FOUND_TRACKING_CODE } from "@/lib/data/fixtures/tracking";
import { FINAL_ORDER_STATES, type OrderStatus } from "@/lib/data/states";
import { ordersPort } from "@/lib/data";
import type { PublicTracking, TrackingResult } from "@/lib/data/tracking";
import { trackingFormSchema, type TrackingFormValues } from "@/lib/forms/schemas";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { returningCount } from "@/lib/order/progress";
import { normalizeTrackingCode } from "@fastgo/domain";

const OUTCOMES: readonly OrderStatus[] = ["delivered", "partially_delivered", "returned", "lost"];

const BADGE_TONE = {
  delivered: "success",
  partially_delivered: "warning",
  pickup_failed: "warning",
  returned: "warning",
  lost: "danger",
  canceled: "danger",
} as const;

/** The states where the parcel is still with the sender. */
const BEFORE_PICKUP = ["received", "confirmed", "assigned", "pickup_failed"];

/** What the parcels say of an order still open, as in the customer space: a failed delivery (R503), or all on their way back (R501). */
function parcelNews({ status, parcelOutcomes }: PublicTracking) {
  if (FINAL_ORDER_STATES.includes(status)) return { failed: false, returning: 0 };
  return {
    failed: parcelOutcomes.includes("delivery_failed"),
    returning: returningCount(parcelOutcomes),
  };
}

/**
 * Public tracking (SUI-01): a form, then status, estimated time and history. No personal data.
 *
 * The URL is the single source of truth: `code` is the raw ?n= value. A valid search replaces
 * the URL, the lookup runs from an effect keyed on the code, and what is shown is derived while
 * rendering from the stored { code, result }.
 */
export function TrackingView({ code }: { code: string }) {
  const t = useTranslations("tracking");
  const o = useTranslations("orders");
  const parcels = useTranslations("parcels");
  const p = useTranslations("placeholders");
  const message = useErrorMessage();
  const router = useRouter();
  const inputId = useId();
  const current = normalizeTrackingCode(code);
  const [stored, setStored] = useState<{
    code: string;
    attempt: number;
    result: TrackingResult;
  } | null>(null);
  // "Try again" on the same number: the URL does not change, so a counter re-runs the lookup (S5).
  const [attempt, setAttempt] = useState(0);

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<TrackingFormValues>({
    resolver: zodResolver(trackingFormSchema),
    defaultValues: { code: current },
  });

  // The input follows the URL (normalized): a link, the nav link "Suivre un colis" or a search.
  // Only when the number changes: a reset on mount would wipe what was typed while the scripts loaded.
  const inInput = useRef(current);
  useEffect(() => {
    if (inInput.current === current) return;
    inInput.current = current;
    reset({ code: current });
  }, [current, reset]);

  useEffect(() => {
    if (!current) return;
    let cancelled = false;
    ordersPort()
      .lookupTracking(current)
      .then(
        (result) => {
          if (!cancelled) setStored({ code: current, attempt, result });
        },
        // The port does not throw; a mock cut still must not leave "searching" forever.
        () => {
          if (!cancelled) setStored({ code: current, attempt, result: { status: "unavailable" } });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [current, attempt]);

  const result =
    current && stored?.code === current && stored.attempt === attempt ? stored.result : null;
  const loading = current !== "" && result === null;
  // A badly formed number in the field hides the previous answer: it must not look like its result.
  const fieldInvalid = Boolean(errors.code);
  const fieldError = errors.code
    ? message(errors.code.message)
    : result?.status === "invalid-format"
      ? message("trackingInvalid")
      : undefined;
  const shown = fieldInvalid || !current ? null : result;
  const news = shown?.status === "found" ? parcelNews(shown.tracking) : null;
  const off = news !== null && (news.failed || news.returning > 0);

  /** The client wording of the order status (the cahier's "Ce que voit le client"). */
  const clientText = (tracking: PublicTracking) => {
    const { failed, returning } = parcelNews(tracking);
    if (failed) return o("client.delivery_failed", { count: tracking.parcelCount });
    if (returning > 0) return o("client.returning", { count: returning });
    if (tracking.status === "picked_up") {
      return o("client.picked_up", { count: tracking.parcelCount });
    }
    if (OUTCOMES.includes(tracking.status)) {
      return o(`client.${tracking.status}`, { outcome: o(`status.${tracking.status}`) });
    }
    return o(`client.${tracking.status}`);
  };

  const onSubmit = handleSubmit(({ code: typed }) => {
    if (loading) return;
    const typedCode = normalizeTrackingCode(typed);
    if (typedCode === current && result?.status === "unavailable") {
      setAttempt((n) => n + 1);
      return;
    }
    router.replace(`/suivi?n=${encodeURIComponent(typedCode)}`, {
      scroll: false,
    });
  });

  return (
    <>
      <PageHero title={t("title")}>
        <form noValidate onSubmit={onSubmit} className="flex max-w-[560px] flex-col gap-2">
          <div className="flex gap-2">
            <label htmlFor={inputId} className="sr-only">
              {t("label")}
            </label>
            <Input
              id={inputId}
              dir="ltr"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder={FOUND_TRACKING_CODE}
              aria-describedby={fieldError ? `${inputId}-error` : undefined}
              invalid={Boolean(fieldError)}
              className="text-code"
              {...register("code")}
            />
            {/* aria-disabled, not disabled: the button keeps the focus while searching */}
            <Button type="submit" aria-disabled={loading || undefined}>
              {loading ? t("searching") : t("submit")}
            </Button>
          </div>
          {fieldError ? (
            <Alert tone="error">
              <span id={`${inputId}-error`}>{fieldError}</span>
            </Alert>
          ) : null}
        </form>
      </PageHero>

      <Section compact>
        <Container className="grid gap-6 md:grid-cols-[minmax(0,1fr)_340px] md:items-start">
          <div aria-live="polite" className="min-w-0">
            {shown?.status === "found" ? (
              <Card className="flex flex-col gap-6">
                <div className="flex items-start justify-between gap-4">
                  {FINAL_ORDER_STATES.includes(shown.tracking.status) ? (
                    <div data-testid="ended-summary" className="flex min-w-0 flex-col gap-1">
                      <EndedSummary
                        as="p"
                        order={{
                          status: shown.tracking.status,
                          parcelStatuses: shown.tracking.parcelOutcomes,
                          history: shown.tracking.history,
                        }}
                      />
                    </div>
                  ) : off ? (
                    // No time beside a parcel that is not coming: the sentence is the answer.
                    <p className="font-semibold">{clientText(shown.tracking)}</p>
                  ) : (
                    <div>
                      <p className="text-sm text-muted">{t("arrival")}</p>
                      {shown.tracking.etaUtc ? (
                        <p className="font-display text-[44px] leading-tight font-bold">
                          <ArrivalTime
                            value={shown.tracking.etaUtc}
                            from={shown.tracking.etaFromUtc}
                          />
                        </p>
                      ) : (
                        // No time yet: said in words, in the normal size.
                        <p>
                          {t(
                            BEFORE_PICKUP.includes(shown.tracking.status)
                              ? "timeAfterPickup"
                              : "timeUnknown",
                          )}
                        </p>
                      )}
                    </div>
                  )}
                  {off ? (
                    <OrderStatusBadge
                      status={shown.tracking.status}
                      failed={news.failed}
                      returning={news.returning}
                    />
                  ) : (
                    <Badge
                      tone={BADGE_TONE[shown.tracking.status as keyof typeof BADGE_TONE] ?? "info"}
                      icon={
                        FINAL_ORDER_STATES.includes(shown.tracking.status)
                          ? ORDER_STATUS_LOOK[shown.tracking.status].icon
                          : "truck"
                      }
                    >
                      {o(`status.${shown.tracking.status}`)}
                    </Badge>
                  )}
                </div>
                {/* Canceled, or a parcel that is not coming: the line would only repeat the sentence above. */}
                {shown.tracking.status === "canceled" || off ? null : (
                  <p className="font-semibold">{clientText(shown.tracking)}</p>
                )}
                {OUTCOMES.includes(shown.tracking.status) ? (
                  <ul className="flex flex-col gap-1 text-sm text-muted">
                    {shown.tracking.parcelOutcomes.map((outcome, index) => (
                      <li key={index}>
                        {t.rich("parcelLine", {
                          n: () => <span dir="ltr">{index + 1}</span>,
                          status: parcels(`status.${outcome}`),
                        })}
                      </li>
                    ))}
                  </ul>
                ) : null}
                <p className="text-sm text-muted">
                  {t("route", {
                    from: shown.tracking.fromCity ?? p("cityFrom"),
                    to: shown.tracking.toCity ?? p("cityTo"),
                  })}
                </p>
                <hr className="border-line" />
                <Timeline aria-label={t("historyLabel")}>
                  {[...shown.tracking.history].reverse().map((entry, index) => (
                    <TimelineItem
                      key={`${entry.atUtc}-${entry.status}`}
                      state={
                        index === 0 && !FINAL_ORDER_STATES.includes(entry.status)
                          ? "current"
                          : "done"
                      }
                    >
                      <b className="font-semibold">{o(`status.${entry.status}`)}</b>
                      <br />
                      <span className="text-muted">
                        <DateTime value={entry.atUtc} />
                      </span>
                    </TimelineItem>
                  ))}
                </Timeline>
              </Card>
            ) : shown?.status === "not-found" ? (
              <Alert tone="warning">
                <b>{t("notFound.title")}</b>
                <br />
                {t("notFound.text")}
              </Alert>
            ) : shown?.status === "unavailable" ? (
              <Alert tone="error">
                <b>{t("unavailable.title")}</b>
                <br />
                {t("unavailable.text")}
              </Alert>
            ) : loading && !fieldInvalid ? (
              <Card className="flex items-center gap-3 text-muted">
                <Icon name="ref" />
                {t("searching")}
              </Card>
            ) : (
              <Card className="flex items-start gap-3">
                <Icon name="box" size="lg" className="text-orange-dark" />
                <div>
                  <h2 className="text-h4">{t("empty.title")}</h2>
                  <p className="text-sm text-muted">{t("empty.text")}</p>
                </div>
              </Card>
            )}
          </div>

          <aside className="flex flex-col gap-4">
            <Card className="flex flex-col gap-2">
              <h2 className="text-h4">{t("yourParcel.title")}</h2>
              <p className="text-sm text-muted">{t("yourParcel.text")}</p>
            </Card>
            <Card tone="flat" className="flex flex-col items-start gap-2">
              <h2 className="text-h4">{t("problem.title")}</h2>
              <Button as={Link} href="/contact" variant="ghost">
                {t("problem.cta")}
              </Button>
            </Card>
          </aside>
        </Container>
      </Section>
    </>
  );
}
