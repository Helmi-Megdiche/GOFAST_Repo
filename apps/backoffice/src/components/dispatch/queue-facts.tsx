"use client";

import { useTranslations } from "next-intl";
import { Link } from "@/i18n/navigation";
import { todayTunis } from "@/lib/dates";
import type { QueueItem } from "@/lib/dispatch";
import { roundsSearch } from "@/lib/rounds";
import { DateTime } from "../format";

// The facts of a queue row that both layouts of A06 show the same way.

export const tunisDay = (value: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(new Date(value));

export function SlotWindow({ slot }: { slot: NonNullable<QueueItem["delivery_slot"]> }) {
  const t = useTranslations("backoffice.dispatch.queue");
  return t.rich("slot", {
    from: () => <DateTime value={slot.start_at} />,
    // A slot that ends on another day (Africa/Tunis) shows the date of its end too.
    to: () => (
      <DateTime
        value={slot.end_at}
        style={tunisDay(slot.start_at) === tunisDay(slot.end_at) ? "time" : "dateTime"}
      />
    ),
  });
}

/** BO-15, A07: the round this order waits in. */
export function RoundLine({ round }: { round: NonNullable<QueueItem["round"]> }) {
  const t = useTranslations("backoffice.dispatch.queue");
  const search = roundsSearch({ day: tunisDay(round.start_at), round: round.id });
  return (
    <span className="text-xs">
      <Link href={`/tournees?${search}`} className="underline">
        {t.rich("inRound", {
          name: () => <bdi>{round.name}</bdi>,
          // the date too when the round is not today
          time: () => (
            <DateTime
              value={round.start_at}
              style={tunisDay(round.start_at) === todayTunis() ? "time" : "dateTime"}
            />
          ),
        })}
      </Link>
    </span>
  );
}
