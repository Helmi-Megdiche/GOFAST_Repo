"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Avatar, Button, Card, Chip, Field, Textarea } from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import { AuthRequiredError, ServerError } from "@/lib/api/errors";
import { leaveForSignInOnce } from "@/lib/api/unauthorized";
import { ordersPort } from "@/lib/data";
import type { OrderDetail } from "@/lib/data/account-orders";
import { NetworkError } from "@/lib/data/orders";
import { RATING_COMMENT_MAX, RATING_TAGS, type RatingTag } from "@/lib/data/rating";
import { getSession } from "@/lib/data/session";
import { StarDisplay, StarRating } from "./star-rating";

type Outcome = { kind: "thanks"; stars: number } | { kind: "already" } | { kind: "closed" };

/**
 * ESP-07 (AC15), C03: the customer rates the delivery, once. Stays mounted whatever the state, so
 * what happened is still said after the order is read again. AC15 shows the driver's first name.
 */
export function OrderRatingCard({
  order,
  onChanged,
  after,
}: {
  order: OrderDetail;
  onChanged: () => void;
  /** Android app: the way back, under what is said once nothing is left to send. */
  after?: ReactNode;
}) {
  const t = useTranslations("rating");
  const locale = useLocale() as Locale;
  const [stars, setStars] = useState<number | null>(null);
  const [tags, setTags] = useState<RatingTag[]>([]);
  const [comment, setComment] = useState("");
  const [missing, setMissing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const busyRef = useRef(false);
  const firstRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (outcome) messageRef.current?.focus();
  }, [outcome]);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current) return; // a double click sends one rating
    if (stars === null) {
      setMissing(true);
      firstRef.current?.focus();
      return;
    }
    const session = getSession();
    if (!session) return;
    busyRef.current = true;
    setSending(true);
    setFailed(false);
    try {
      const result = await ordersPort().rateOrder(session, order.code, { stars, tags, comment });
      if (result.status === "rated") setOutcome({ kind: "thanks", stars });
      else if (result.status === "refused" && result.reason === "ratingClosed")
        setOutcome({ kind: "closed" });
      else {
        if (result.status === "refused" && result.reason === "alreadyRated")
          setOutcome({ kind: "already" });
        onChanged();
      }
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        leaveForSignInOnce(locale, window.location.pathname);
        return;
      }
      if (!(error instanceof NetworkError || error instanceof ServerError)) throw error;
      // The same values twice are one rating (replay by state): the button is the retry.
      setFailed(true);
    } finally {
      busyRef.current = false;
      setSending(false);
    }
  }

  const view = order.rating;
  const rated = view?.state === "rated" ? view : null;
  const given = rated?.rating?.stars;

  if (outcome) {
    return (
      <Card className="flex flex-col items-center gap-3 text-center">
        <div ref={messageRef} tabIndex={-1} role="status" className="rounded-lg">
          <p className="font-semibold">{t(outcome.kind === "thanks" ? "thanks" : outcome.kind)}</p>
        </div>
        {outcome.kind === "thanks" ? <StarDisplay stars={outcome.stars} /> : null}
        {outcome.kind === "already" && given ? <StarDisplay stars={given} /> : null}
        {outcome.kind === "already" && rated?.ratedBy === "recipient" ? (
          <p className="text-sm text-muted">{t("byRecipient")}</p>
        ) : null}
        {after}
      </Card>
    );
  }
  if (rated) {
    return (
      <Card className="flex flex-col items-center gap-3 text-center">
        {given ? (
          <>
            <p className="font-semibold">{t("thanks")}</p>
            <StarDisplay stars={given} />
          </>
        ) : (
          <p className="text-sm">{t("byRecipient")}</p>
        )}
        {after}
      </Card>
    );
  }
  if (view?.state !== "open") return null;

  return (
    <Card>
      <form
        onSubmit={(e) => void send(e)}
        noValidate
        className="mx-auto flex max-w-[480px] flex-col gap-4"
      >
        {view.driverFirstName ? (
          <div className="flex flex-col items-center gap-2 text-center">
            {/* The name follows in the text: the initial is drawing only. */}
            <span aria-hidden="true">
              <Avatar name={view.driverFirstName} tone="navy" size="lg" />
            </span>
            <p className="max-w-full font-semibold break-words">
              {/* Two drivers may have shared an order of several parcels: the text then says who is rated, not who delivered all of them. */}
              {t.rich("deliveredBy", {
                count: order.parcels.filter((p) => p.status === "handed_over").length,
                name: () => <bdi>{view.driverFirstName}</bdi>,
              })}
            </p>
          </div>
        ) : null}
        <StarRating
          legend={<span className="text-h4">{t("question")}</span>}
          value={stars}
          onChange={(n) => {
            setStars(n);
            setMissing(false);
          }}
          error={missing ? t("noStar") : null}
          firstRef={firstRef}
        />
        <div
          role="group"
          aria-label={t("tagsLabel")}
          className="flex flex-wrap justify-center gap-2"
        >
          {RATING_TAGS.map((tag) => (
            <Chip
              key={tag}
              aria-pressed={tags.includes(tag)}
              onClick={() =>
                setTags((now) => (now.includes(tag) ? now.filter((x) => x !== tag) : [...now, tag]))
              }
            >
              {t(`tags.${tag}`)}
            </Chip>
          ))}
        </div>
        <Field label={t("comment")} hint={t("commentHint")}>
          <Textarea
            value={comment}
            maxLength={RATING_COMMENT_MAX}
            onChange={(e) => setComment(e.target.value)}
          />
        </Field>
        {failed ? <Alert tone="error">{t("failed")}</Alert> : null}
        <Button type="submit" size="lg" fullWidth disabled={sending}>
          {t("send")}
        </Button>
        <p className="text-center text-sm text-muted">{t("privacy")}</p>
      </form>
    </Card>
  );
}
