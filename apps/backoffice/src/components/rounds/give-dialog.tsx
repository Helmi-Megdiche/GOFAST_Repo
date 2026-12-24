"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Dialog, Ltr } from "@fastgo/ui";
import { formatPhone } from "@fastgo/domain";
import {
  assignRound,
  dropsKey,
  fetchRoundDrivers,
  isFinal,
  positionOf,
  type Round,
  type RoundDriver,
  type RoundRefusal,
} from "@/lib/rounds";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { useStopRefusal } from "./stop-refusal";

/** Attempts with no final answer, by round, driver and revision: each keeps its key for the retry (R202, RV-39). */
export type Attempts = Map<string, string>;

/** Refusals about the round itself: the dialog closes, the screen says so and reads the round again. */
const ABOUT_ROUND: RoundRefusal[] = [
  "roundChanged",
  "roundOver",
  "nothingToGive",
  "otherDriver",
  "notFound",
];

/** A07, DR08, BO-07: the dispatcher calls a driver, then gives every waiting stop of the round at once. */
export function GiveDialog({
  round,
  open,
  attempts,
  onClose,
  onGiven,
  onStale,
}: {
  round: Round;
  open: boolean;
  attempts: Attempts;
  onClose: () => void;
  onGiven: (driver: RoundDriver) => void;
  onStale: (refusal: RoundRefusal) => void;
}) {
  const t = useTranslations("backoffice.rounds");
  const g = useTranslations("backoffice.rounds.give");
  const [chosen, setChosen] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [refusal, setRefusal] = useState<{ refusal: RoundRefusal; stop: number | null } | null>(
    null,
  );
  const [drivers, setDrivers] = useState<RoundDriver[] | null>(null);
  const picked =
    drivers?.find((d) => d.driver_id === (chosen ?? round.driver?.driver_id) && d.eligible) ?? null;
  const attemptId = picked ? `${round.id}|${picked.driver_id}|${round.revision}` : "";
  const locked = running || refusal?.refusal === "busy" || refusal?.refusal === "unavailable";
  const { client, reload: reloadSession } = useSession();
  const stopRefusal = useStopRefusal();

  const send = async () => {
    if (!picked || running) return;
    const key = attempts.get(attemptId) ?? crypto.randomUUID();
    attempts.set(attemptId, key);
    setRunning(true);
    setRefusal(null);
    const result = await assignRound(client, round.id, key, {
      driver_id: picked.driver_id,
      revision: round.revision,
    });
    setRunning(false);
    if (result.status === "unauthorized") {
      reloadSession();
      return;
    }
    if (dropsKey(result)) attempts.delete(attemptId);
    if (result.status === "ok") onGiven(picked);
    else if (isFinal(result) && ABOUT_ROUND.includes(result.refusal)) onStale(result.refusal);
    else setRefusal({ refusal: result.refusal, stop: result.stop });
  };

  const stop = refusal?.stop != null ? round.stops[refusal.stop] : undefined;

  return (
    <Dialog
      open={open}
      onClose={() => {
        // A pending attempt keeps its key; the next opening starts with no message.
        setRefusal(null);
        onClose();
      }}
      locked={running}
      title={g("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={running}>
            {g("cancel")}
          </Button>
          <Button disabled={!picked || running} onClick={() => void send()}>
            {running
              ? g("sending")
              : locked
                ? g("resend")
                : picked
                  ? g("confirm", { name: `\u2068${picked.name}\u2069` })
                  : g("choose")}
          </Button>
        </>
      }
    >
      {open ? (
        <div className="flex flex-col gap-3 text-start text-ink">
          <p>{g("text")}</p>
          <div role="alert">
            {refusal ? (
              <Alert tone="error">
                {stop && refusal.stop !== null
                  ? stopRefusal(
                      stop.tracking_number,
                      positionOf(round.stops, refusal.stop),
                      refusal.refusal,
                    )
                  : t(`refusals.${refusal.refusal}`)}
                {refusal.refusal === "cashCeiling" ? <> {t("approveAlone")}</> : null}
              </Alert>
            ) : null}
          </div>
          <Drivers
            round={round}
            picked={picked?.driver_id ?? null}
            disabled={locked}
            onLoad={setDrivers}
            onPick={(id) => {
              setChosen(id);
              setRefusal(null);
            }}
          />
        </div>
      ) : null}
    </Dialog>
  );
}

/** Read each time the dialog opens: the eligible ones as radios, the others with why not. */
function Drivers({
  round,
  picked,
  disabled,
  onLoad,
  onPick,
}: {
  round: Round;
  picked: string | null;
  disabled: boolean;
  onLoad: (drivers: RoundDriver[]) => void;
  onPick: (id: string) => void;
}) {
  const g = useTranslations("backoffice.rounds.give");
  const t = useTranslations("backoffice.rounds");
  const { answer, reload } = useRead(async (client) => {
    const read = await fetchRoundDrivers(client, round.id);
    if (read.status === "ok") onLoad(read.item);
    return read;
  }, `round-drivers:${round.id}:${round.revision}`);
  if (answer === null) return <Loading>{g("loading")}</Loading>;
  if (answer.status !== "ok")
    return <ReadError message={g("error")} retry={t("retry")} onRetry={reload} />;
  if (answer.item.length === 0) return <p>{g("none")}</p>;
  const eligible = answer.item.filter((d) => d.eligible);
  const others = answer.item.filter((d) => !d.eligible);
  const current = round.driver?.driver_id;
  return (
    <>
      {eligible.length > 0 ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 font-semibold">{g("eligible")}</legend>
          {eligible.map((driver) => (
            <div key={driver.driver_id} className="flex flex-col rounded-md border border-line p-3">
              <label className="flex min-h-11 cursor-pointer items-start gap-3">
                <input
                  type="radio"
                  name="round-driver"
                  className="mt-1 size-4"
                  checked={picked === driver.driver_id}
                  disabled={disabled}
                  onChange={() => onPick(driver.driver_id)}
                />
                <Who driver={driver} current={driver.driver_id === current} />
              </label>
              <Phone driver={driver} />
            </div>
          ))}
        </fieldset>
      ) : (
        <p className="font-semibold">{g("noneEligible")}</p>
      )}
      {others.length > 0 ? (
        <div className="flex flex-col gap-2">
          <h3 className="font-semibold">{g("others")}</h3>
          <ul className="flex flex-col gap-2">
            {others.map((driver) => (
              <li
                key={driver.driver_id}
                className="flex flex-col gap-1 rounded-md border border-line p-3"
              >
                <Who driver={driver} current={driver.driver_id === current} />
                <ul className="flex flex-col items-start gap-1">
                  {driver.refusals.map((r) => (
                    <li key={r.reason}>
                      <Badge tone="danger" className="whitespace-normal">
                        <span>
                          {g.rich("blocked", {
                            reason: () => <Reason reason={r.reason} />,
                            count: r.stop_count,
                          })}
                        </span>
                      </Badge>
                    </li>
                  ))}
                </ul>
                <Phone driver={driver} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

function Reason({ reason }: { reason: RoundDriver["refusals"][number]["reason"] }) {
  return useTranslations("backoffice.dispatch.reasons")(reason);
}

function Who({ driver, current }: { driver: RoundDriver; current: boolean }) {
  const g = useTranslations("backoffice.rounds.give");
  const vehicles = useTranslations("backoffice.dispatch.drivers.vehicles");
  const t = useTranslations("backoffice.rounds.list");
  return (
    <span className="flex min-w-0 flex-col">
      <span className="font-semibold">
        <bdi>{driver.name}</bdi>
      </span>
      {current ? <span>{g("current")}</span> : null}
      <span className="text-muted">
        {driver.vehicle_kind ? (
          <>
            {vehicles(driver.vehicle_kind)}
            {t("separator")}
          </>
        ) : null}
        {g("missions", { count: driver.active_missions })}
      </span>
    </span>
  );
}

function Phone({ driver }: { driver: RoundDriver }) {
  const g = useTranslations("backoffice.rounds.give");
  return (
    <a
      href={`tel:${driver.phone}`}
      className="inline-flex min-h-11 items-center self-start underline"
    >
      <span className="sr-only">{g("call", { name: driver.name })}</span>{" "}
      <Ltr>{formatPhone(driver.phone) || driver.phone}</Ltr>
    </a>
  );
}
