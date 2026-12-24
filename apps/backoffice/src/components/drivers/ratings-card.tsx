"use client";

import { useTranslations } from "next-intl";
import { isBackofficeRole, type BackofficeRole } from "@fastgo/domain";
import { Badge, Card, Icon, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canReadOrderFile } from "@/lib/claims";
import { fetchDriverRatings, type DriverRating } from "@/lib/drivers";
import { DateTime } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";

/** A13 (ESP-07, BO-11, DR19): the latest ratings of the last 30 days. Read on its own, with its own loading, error and retry. */
export function RatingsCard({ driverId }: { driverId: string }) {
  const t = useTranslations("backoffice.drivers.detail.ratings");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  // The order page reads the order file (DR03): the other roles get the tracking number as text.
  const canOrder = isBackofficeRole(role) && canReadOrderFile(role as BackofficeRole);
  const { answer, reload } = useRead(
    (client) => fetchDriverRatings(client, driverId),
    `ratings:${driverId}`,
  );
  if (answer?.status === "forbidden") return null;
  return (
    <Card as="section" aria-labelledby="ratings-title" className="flex flex-col gap-3">
      <div>
        <h2 id="ratings-title" className="text-h4">
          {t("title")}
        </h2>
        <p className="text-2xs text-muted">{t("hint")}</p>
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : answer.data.items.length === 0 ? (
        <p className="text-muted">{t("empty")}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-row-line">
          {answer.data.items.map((rating) => (
            <Rating key={rating.id} rating={rating} canOrder={canOrder} />
          ))}
        </ul>
      )}
    </Card>
  );
}

function Rating({ rating, canOrder }: { rating: DriverRating; canOrder: boolean }) {
  const t = useTranslations("backoffice.drivers.detail.ratings");
  const number = <Ltr mono>{rating.tracking_number}</Ltr>;
  return (
    <li data-rating={rating.id} className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="inline-flex items-center gap-1 font-semibold">
          <Icon name="star" size="sm" className="fill-current text-orange" />
          <span aria-hidden="true">
            <Ltr>{rating.stars} / 5</Ltr>
          </span>
          <span className="sr-only">{t("stars", { count: rating.stars })}</span>
        </span>
        <span className="text-muted">
          <DateTime value={rating.rated_at} style="date" />
        </span>
        <span>{t(`by.${rating.rated_by}`)}</span>
        <span className="ms-auto">
          {canOrder ? (
            <Link
              href={`/commandes/${rating.order_id}`}
              className="font-semibold text-orange-dark underline"
            >
              {number}
            </Link>
          ) : (
            number
          )}
        </span>
      </div>
      {rating.tags.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {rating.tags.map((tag) => (
            <Badge key={tag} tone={tag === "late" ? "warning" : "neutral"}>
              {t(`tags.${tag}`)}
            </Badge>
          ))}
        </div>
      ) : null}
      {rating.comment ? (
        // The writer's own text: its direction comes from its first letter, never read as markup.
        <p dir="auto" className="text-sm break-words whitespace-pre-wrap">
          {rating.comment}
        </p>
      ) : null}
    </li>
  );
}
