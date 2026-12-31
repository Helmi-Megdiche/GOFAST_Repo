"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Ltr, RadioCard } from "@fastgo/ui";
import { formatDate, type Locale } from "@fastgo/i18n";
import { DateTime } from "@/components/money";
import { ordersPort } from "@/lib/data";
import type { RecipientLinkView, SlotWindow } from "@/lib/data/recipient-links";
import { isTunisToday, isTunisTomorrow, whenStyle } from "./tunis-day";

type Message = "notOffered" | "ended" | "error" | null;

/** "08 h 00 à 10 h 00": both times left-to-right inside the sentence, in Africa/Tunis. */
function Range({ window }: { window: SlotWindow }) {
  const t = useTranslations("recipientLink.slot");
  const locale = useLocale() as Locale;
  return t.rich("range", {
    start: () => <Ltr>{formatDate(window.startUtc, locale, "time")}</Ltr>,
    end: () => <Ltr>{formatDate(window.endUtc, locale, "time")}</Ltr>,
  });
}

function useDayLabel() {
  const t = useTranslations("recipientLink.slot");
  const locale = useLocale() as Locale;
  return (iso: string, now: number) =>
    isTunisToday(iso, now)
      ? t("today")
      : isTunisTomorrow(iso, now)
        ? t("tomorrow")
        : formatDate(iso, locale, "date");
}

/** D4: the reason from the R502 list and when, under the title of the page. */
export function FailureReason({
  failure,
}: {
  failure: NonNullable<RecipientLinkView["lastFailure"]>;
}) {
  const t = useTranslations("recipientLink.failure");
  const reasons = useTranslations("parcels.failure");
  return t.rich("reason", {
    reason: reasons(failure.reason),
    time: () => <DateTime value={failure.atUtc} style={whenStyle(failure.atUtc)} />,
  });
}

/** R501: the parcels whose last try failed go back to the sender. Named by their number when the delivery has several. */
export function LastTry({ parcels }: { parcels: RecipientLinkView["parcels"] }) {
  const t = useTranslations("recipientLink.failure");
  return (
    <Card className="flex flex-col gap-1" data-testid="last-try">
      {parcels.length === 1 ? (
        <p>{t("lastTry")}</p>
      ) : (
        parcels
          .filter((parcel) => parcel.noTryLeft)
          .map((parcel) => (
            <p key={parcel.position}>
              {t.rich("lastTryParcel", { n: () => <Ltr>{parcel.position}</Ltr> })}
            </p>
          ))
      )}
    </Card>
  );
}

/**
 * SUI-03 (D4, D3, R503): after a failed delivery, the windows the API offers
 * (grouped by day, "Aujourd'hui", "Demain", then the date) and the time to answer by. Shows the window already chosen; while the
 * offer is open another one can be picked. Without an offer and without a choice, the time to answer has passed.
 */
export function RecipientFailure({
  token,
  link,
  onLink,
}: {
  token: string;
  link: RecipientLinkView;
  onLink: (link: RecipientLinkView) => void;
}) {
  const t = useTranslations("recipientLink");
  const dayLabel = useDayLabel();
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const [now] = useState(() => Date.now());
  const offer = link.slotOffer;
  const chosen = link.chosenSlot;

  const days: { key: string; label: string; windows: SlotWindow[] }[] = [];
  for (const w of offer?.windows ?? []) {
    const key = formatDate(w.startUtc, "en", "date");
    const day = days.find((d) => d.key === key);
    if (day) day.windows.push(w);
    else days.push({ key, label: dayLabel(w.startUtc, now), windows: [w] });
  }
  const selected = offer?.windows.find((w) => w.startUtc === picked) ?? null;

  async function confirm() {
    if (!selected) return;
    setBusy(true);
    setMessage(null);
    const result = await ordersPort().updateRecipientLink(token, {
      slot: { startUtc: selected.startUtc, endUtc: selected.endUtc },
    });
    setBusy(false);
    if (result.status === "found") {
      onLink(result.link);
      setPicked(null);
    } else if (result.status === "refused" && result.reason === "orderEnded") setMessage("ended");
    else if (result.status === "refused" && result.reason !== "invalid") {
      // The offer moved on: show the list as it is now.
      setMessage("notOffered");
      const fresh = await ordersPort().lookupRecipientLink(token);
      if (fresh.status === "found") onLink(fresh.link);
      setPicked(null);
    } else setMessage("error");
  }

  return (
    <Card className="flex flex-col gap-3" data-testid="slot-offer">
      <h2 className="font-semibold">{t("failure.question")}</h2>
      {chosen ? (
        <p role="status" className="font-semibold" data-testid="chosen-slot">
          {t.rich("slot.chosen", {
            when: () => (
              <>
                {dayLabel(chosen.startUtc, now)}, <Range window={chosen} />
              </>
            ),
          })}
        </p>
      ) : null}
      {offer ? (
        <p className="text-sm text-muted">
          {t.rich(chosen ? "slot.changeNote" : "failure.answerBy", {
            time: () => <DateTime value={offer.answerByUtc} style={whenStyle(offer.answerByUtc)} />,
          })}
        </p>
      ) : chosen ? null : (
        <p className="text-sm text-muted">{t("failure.closed")}</p>
      )}
      {message === "notOffered" ? <Alert tone="warning">{t("slot.notOffered")}</Alert> : null}
      {message === "ended" ? <Alert tone="warning">{t("slot.ended")}</Alert> : null}
      {message === "error" ? <Alert tone="error">{t("slot.error")}</Alert> : null}
      {offer ? (
        <fieldset className="flex flex-col gap-3">
          <legend className="mb-1 font-semibold">{t("slot.legend")}</legend>
          {days.map((day) => (
            <div key={day.key} className="flex flex-col gap-2">
              <h3 className="text-sm font-semibold text-muted">{day.label}</h3>
              <div className="grid grid-cols-2 gap-2">
                {day.windows.map((w) => (
                  <RadioCard
                    key={w.startUtc}
                    tile
                    name="slot"
                    value={w.startUtc}
                    checked={picked === w.startUtc}
                    onChange={() => setPicked(w.startUtc)}
                    title={<Range window={w} />}
                  />
                ))}
              </div>
            </div>
          ))}
          <Button
            type="button"
            fullWidth
            disabled={busy || !selected}
            onClick={() => void confirm()}
          >
            {t("slot.confirm")}
          </Button>
        </fieldset>
      ) : null}
    </Card>
  );
}
