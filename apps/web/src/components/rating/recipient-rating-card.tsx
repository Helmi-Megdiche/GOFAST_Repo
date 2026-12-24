"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card } from "@fastgo/ui";
import { ordersPort } from "@/lib/data";
import type { RecipientLinkView } from "@/lib/data/recipient-links";
import { StarDisplay, StarRating } from "./star-rating";

/** ESP-07 (D5): the recipient gives stars only, once, through the personal link. */
export function RecipientRatingCard({
  token,
  link,
  onLink,
}: {
  token: string;
  link: RecipientLinkView;
  onLink: (link: RecipientLinkView) => void;
}) {
  const t = useTranslations("rating");
  const dead = useTranslations("recipientLink.dead");
  const [stars, setStars] = useState<number | null>(null);
  const [error, setError] = useState<"noStar" | "failed" | "dead" | null>(null);
  const [sending, setSending] = useState(false);
  // Set once this page has sent: the answer takes the focus, not the one of a page just opened.
  const [sent, setSent] = useState(false);
  const busyRef = useRef(false);
  const firstRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);
  const rating = link.rating;

  useEffect(() => {
    if (sent && rating?.state === "rated") messageRef.current?.focus();
  }, [sent, rating?.state]);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current) return;
    if (stars === null) {
      setError("noStar");
      firstRef.current?.focus();
      return;
    }
    busyRef.current = true;
    setSending(true);
    setError(null);
    const result = await ordersPort().updateRecipientLink(token, { rating: stars });
    if (result.status === "found") {
      setSent(true);
      onLink(result.link);
    } else if (result.status === "refused" && result.reason !== "invalid") {
      // Rated meanwhile, or no longer to rate: show the link as it is now.
      const fresh = await ordersPort().lookupRecipientLink(token);
      if (fresh.status === "found") {
        setSent(true);
        onLink(fresh.link);
      } else setError(fresh.status === "not-found" ? "dead" : "failed");
    } else setError(result.status === "not-found" ? "dead" : "failed");
    busyRef.current = false;
    setSending(false);
  }

  if (!rating) return null;
  if (rating.state === "rated") {
    return (
      <Card className="flex flex-col items-center gap-3 text-center" data-testid="rating">
        <div ref={messageRef} tabIndex={-1} role="status" className="rounded-lg">
          <p className="font-semibold">{t(rating.stars ? "thanks" : "already")}</p>
        </div>
        {rating.stars ? <StarDisplay stars={rating.stars} /> : null}
      </Card>
    );
  }
  return (
    <Card data-testid="rating">
      <form onSubmit={(e) => void send(e)} noValidate className="flex flex-col gap-3">
        <StarRating
          legend={t("question")}
          value={stars}
          onChange={(n) => {
            setStars(n);
            setError(null);
          }}
          error={error === "noStar" ? t("noStar") : null}
          firstRef={firstRef}
        />
        {error === "failed" ? <Alert tone="error">{t("failed")}</Alert> : null}
        {/* The link closed while the page was open: sending again cannot work. */}
        {error === "dead" ? <Alert tone="warning">{dead("text")}</Alert> : null}
        <Button type="submit" fullWidth disabled={sending}>
          {t("send")}
        </Button>
        <p className="text-center text-sm text-muted">{t("privacy")}</p>
      </form>
    </Card>
  );
}
