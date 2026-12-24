"use client";

import { useTranslations } from "next-intl";
import { Badge, Card } from "@fastgo/ui";
import { STATUS_TONE, type RoundSummary } from "@/lib/rounds";
import { DateTime } from "../format";

/** "{name}, 14 h" of a round, the name isolated inside Arabic text. */
export function useRoundTitle() {
  const t = useTranslations("backoffice.rounds.card");
  return (round: { name: string; start_at: string; recurring_round_id?: string | null }) =>
    t.rich(round.recurring_round_id ? "titleRecurring" : "title", {
      name: () => <bdi>{round.name}</bdi>,
      time: () => <DateTime value={round.start_at} style="time" />,
    });
}

/** One card per round. The title is the button, stretched over the whole card. */
export function RoundList({
  items,
  selected,
  onSelect,
}: {
  items: RoundSummary[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const t = useTranslations("backoffice.rounds");
  const vehicles = useTranslations("backoffice.dispatch.drivers.vehicles");
  const title = useRoundTitle();
  return (
    <ul aria-label={t("list.label")} className="flex flex-col gap-3">
      {items.map((round) => (
        <li key={round.id}>
          <Card
            className={`relative flex flex-col gap-2 ${round.id === selected ? "border-orange" : ""}`}
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-col gap-0.5">
                <h2 className="text-h4">
                  <button
                    type="button"
                    className="cursor-pointer text-start after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-offset-2"
                    aria-current={round.id === selected ? "true" : undefined}
                    onClick={() => onSelect(round.id)}
                  >
                    {title(round)}
                  </button>
                </h2>
                <p className="text-sm text-muted">
                  {!round.driver
                    ? t("card.unassignedStops", { count: round.stop_count })
                    : round.driver.vehicle_kind
                      ? t.rich("card.driverVehicle", {
                          name: () => <bdi>{round.driver?.name}</bdi>,
                          vehicle: vehicles(round.driver.vehicle_kind),
                          count: round.stop_count,
                        })
                      : t.rich("card.driver", {
                          name: () => <bdi>{round.driver?.name}</bdi>,
                          count: round.stop_count,
                        })}
                </p>
              </div>
              <Badge tone={STATUS_TONE[round.status]}>{t(`status.${round.status}`)}</Badge>
            </div>
            {round.driver ? (
              <>
                <div
                  role="progressbar"
                  aria-label={t("card.progressLabel", { name: round.name })}
                  aria-valuemin={0}
                  aria-valuemax={round.stop_count}
                  aria-valuenow={round.done_count}
                  className="h-1.5 overflow-hidden rounded-full bg-neutral-light"
                >
                  <div
                    className="h-full rounded-full bg-orange"
                    style={{
                      width: `${round.stop_count ? (100 * round.done_count) / round.stop_count : 0}%`,
                    }}
                  />
                </div>
                <p className="text-sm text-muted">
                  {t("card.progress", { done: round.done_count, total: round.stop_count })}
                </p>
              </>
            ) : null}
          </Card>
        </li>
      ))}
    </ul>
  );
}
