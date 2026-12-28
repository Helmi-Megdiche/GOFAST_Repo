"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { Badge, Button, Card, Dialog, Ltr } from "@fastgo/ui";
import { chosenName, fetchChoices, type AutoCandidate, type AutoChoice } from "@/lib/dispatch";
import { DateTime, Name } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { DistanceLine, ReasonBadges } from "./drivers-panel";

// BO-15 XA6 (A06): why automatic dispatch offered an order to a driver, or found nobody. Read only; the drivers carry no phone here.

const useChoices = (orderId: string) =>
  useRead((client) => fetchChoices(client, orderId), `choices:${orderId}`, [
    "mission.status",
    "order.status",
  ]);

/** Under the drivers of the chosen order: shown only when there is at least one choice (a failed read says so). */
export function AutoChoicesSection({ orderId }: { orderId: string }) {
  const t = useTranslations("backoffice.dispatch.choices");
  const panel = useTranslations("backoffice.dispatch");
  const title = useId();
  const { answer, reload } = useChoices(orderId);
  if (answer === null || answer.status === "forbidden" || answer.status === "notFound") return null;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={panel("retry")} onRetry={reload} />;
  if (answer.choices.length === 0) return null;
  return (
    <section aria-labelledby={title} className="flex flex-col gap-3">
      <h2 id={title} className="text-h4">
        {t("title")}
      </h2>
      <ChoiceList choices={answer.choices} />
    </section>
  );
}

/** The same choices for an unanswered offer, whose order has left the queue. */
export function AutoChoicesDialog({
  orderId,
  code,
  onClose,
}: {
  orderId: string;
  code: string;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.dispatch.choices");
  const panel = useTranslations("backoffice.dispatch");
  const { answer, reload } = useChoices(orderId);
  const content = () => {
    if (answer === null) return <Loading>{t("loading")}</Loading>;
    if (answer.status !== "ok")
      return <ReadError message={t("error")} retry={panel("retry")} onRetry={reload} />;
    if (answer.choices.length === 0) return <p>{t("empty")}</p>;
    return <ChoiceList choices={answer.choices} />;
  };
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={t.rich("dialogTitle", { code: () => <Ltr mono>{code}</Ltr> })}
      actions={
        <Button type="submit" variant="ghost" autoFocus>
          {t("close")}
        </Button>
      }
    >
      <div className="text-start">{content()}</div>
    </Dialog>
  );
}

/** Newest first, as the API sends them: the newest open, the older ones closed. */
function ChoiceList({ choices }: { choices: AutoChoice[] }) {
  return (
    <ul className="flex flex-col gap-3">
      {choices.map((choice, index) => (
        <li key={choice.id}>
          <Choice choice={choice} open={index === 0} />
        </li>
      ))}
    </ul>
  );
}

function Choice({ choice, open }: { choice: AutoChoice; open: boolean }) {
  const t = useTranslations("backoffice.dispatch.choices");
  const offers = useTranslations("backoffice.dispatch.offers");
  return (
    <Card>
      <details open={open}>
        <summary className="cursor-pointer text-sm leading-7 text-ink outline-offset-2 focus-visible:outline-2">
          <span className="me-2 text-muted">
            <DateTime value={choice.decided_at} />
          </span>
          <span className="me-2 font-semibold">
            {choice.outcome === "offered"
              ? // isolated (FSI, PDI): the dot of "Sami T." stays with the name in Arabic
                t("offeredTo", { name: `\u2068${chosenName(choice) ?? "–"}\u2069` })
              : t("nobody")}
          </span>
          <Badge tone={choice.leg === "delivery" ? "info" : "neutral"}>{offers(choice.leg)}</Badge>
        </summary>
        <ol aria-label={t("drivers")} className="mt-2 flex flex-col">
          {choice.candidates.map((candidate) => (
            <Candidate key={candidate.driver_id} candidate={candidate} />
          ))}
        </ol>
      </details>
    </Card>
  );
}

const RESULT_TONE = { chosen: "success", eligible: "neutral", excluded: "warning" } as const;

function Candidate({ candidate }: { candidate: AutoCandidate }) {
  const t = useTranslations("backoffice.dispatch.choices");
  const drivers = useTranslations("backoffice.dispatch.drivers");
  return (
    <li className="flex flex-col gap-2 border-t border-row-line py-3 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold text-ink">
          <Name>{candidate.name ?? "–"}</Name>
        </span>
        <Badge tone={RESULT_TONE[candidate.result]} className="whitespace-normal!">
          {t(`results.${candidate.result}`)}
        </Badge>
      </div>
      <ReasonBadges reasons={candidate.reasons} />
      <div className="flex flex-col gap-1 text-sm text-muted">
        <p>{drivers("missions", { count: candidate.active_missions })}</p>
        <DistanceLine driver={candidate} />
      </div>
    </li>
  );
}
