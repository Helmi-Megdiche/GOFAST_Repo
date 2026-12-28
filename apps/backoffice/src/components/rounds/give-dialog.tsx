"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Dialog, Ltr } from "@fastgo/ui";
import { formatPhone } from "@fastgo/domain";
import {
  assignRound,
  fetchRoundDrivers,
  dropsKey,
  isFinal,
  positionOf,
  type Round,
  type RoundDriver,
  type RoundRefusal,
} from "@/lib/rounds";
import { reasonTone, type DriverReason } from "@/lib/dispatch";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { useStopRefusal } from "./stop-refusal";

/**
 * The give with no final answer of each round: it is sent again as it was (same key, driver and revision) until the server answers, even
 * from a dialog opened again (R202, RV-39).
 */
export type Attempts = Map<string, { key: string; round: Round; driver: RoundDriver }>;

/** Refusals about the round itself: the dialog closes, the screen says so and reads the round again. */
const ABOUT_ROUND: RoundRefusal[] = [
  "roundChanged",
  "roundOver",
  "tooEarly",
  "nothingToGive",
  "otherDriver",
  "notFound",
];

/** A07, DR08, BO-07: the dispatcher calls a driver, then gives every waiting stop of the round at once. */
export function GiveDialog({
  round: live,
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
  /** `resent`: an earlier try of this give had no answer, so this success may be that of the first one (#537). */
  onGiven: (driver: RoundDriver, resent: boolean) => void;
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
  // The round as it was when the dialog opened: a live re-read behind it changes nothing here.
  const [frozen, setFrozen] = useState<Round | null>(null);
  if (open && !frozen) setFrozen(attempts.get(live.id)?.round ?? live);
  if (!open && frozen) setFrozen(null);
  const round = frozen ?? live;
  const pending = attempts.get(round.id) ?? null;
  const picked =
    pending?.driver ??
    drivers?.find((d) => d.driver_id === (chosen ?? round.driver?.driver_id) && d.eligible) ??
    null;
  const locked = running || pending !== null;
  // Opened again with an attempt still unanswered: say so.
  const shown = refusal ?? (pending && !running ? { refusal: "unavailable", stop: null } : null);
  const { client, reload: reloadSession } = useSession();
  const stopRefusal = useStopRefusal();

  const send = async () => {
    if (!picked || running) return;
    const attempt = pending ?? { key: crypto.randomUUID(), round, driver: picked };
    attempts.set(round.id, attempt);
    setRunning(true);
    setRefusal(null);
    const result = await assignRound(client, round.id, attempt.key, {
      driver_id: attempt.driver.driver_id,
      revision: attempt.round.revision,
    });
    setRunning(false);
    if (result.status === "unauthorized") {
      reloadSession();
      return;
    }
    // RV-39: a 400, 403, 404 or KEY_REUSED proves nothing about the first send: the attempt stays.
    if (dropsKey(result)) attempts.delete(round.id);
    if (result.status === "ok") onGiven(attempt.driver, pending !== null);
    else if (isFinal(result) && ABOUT_ROUND.includes(result.refusal)) onStale(result.refusal);
    else setRefusal({ refusal: result.refusal, stop: result.stop });
  };

  const stop = shown?.stop != null ? round.stops[shown.stop] : undefined;

  return (
    <Dialog
      open={open}
      onClose={() => {
        // A pending attempt stays in `attempts`; the message of a final refusal goes.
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
              : pending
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
            {shown ? (
              <Alert tone="error">
                {stop && shown.stop !== null
                  ? stopRefusal(
                      stop.tracking_number,
                      positionOf(round.stops, shown.stop),
                      shown.refusal,
                    )
                  : t(`refusals.${shown.refusal}`)}
                {shown.refusal === "cashCeiling" ? <> {t("approveAlone")}</> : null}
              </Alert>
            ) : null}
          </div>
          <Drivers
            round={round}
            picked={picked?.driver_id ?? null}
            held={pending?.driver ?? null}
            disabled={locked}
            onLoad={setDrivers}
            onPick={(id) => {
              setChosen(id);
              setRefusal(null);
            }}
          />
          {picked?.on_leave ? <Alert tone="warning">{g("onLeave")}</Alert> : null}
        </div>
      ) : null}
    </Dialog>
  );
}

/** Read each time the dialog opens: the eligible ones as radios, the others with why not. */
function Drivers({
  round,
  picked,
  held,
  disabled,
  onLoad,
  onPick,
}: {
  round: Round;
  picked: string | null;
  /** The driver of an unanswered give: kept among the radios whatever the list says of them now. */
  held: RoundDriver | null;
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
  if (answer.item.length === 0 && !held) return <p>{g("none")}</p>;
  const isHeld = (d: RoundDriver) => d.driver_id === held?.driver_id;
  const listed = held && !answer.item.some(isHeld) ? [held, ...answer.item] : answer.item;
  const eligible = listed.filter((d) => d.eligible || isHeld(d));
  const others = listed.filter((d) => !d.eligible && !isHeld(d));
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
                      <Badge tone="danger" className="whitespace-normal!">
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

function Reason({ reason }: { reason: DriverReason }) {
  return useTranslations("backoffice.dispatch.reasons")(reason);
}

function Who({ driver, current }: { driver: RoundDriver; current: boolean }) {
  const g = useTranslations("backoffice.rounds.give");
  const vehicles = useTranslations("backoffice.dispatch.drivers.vehicles");
  return (
    <span className="flex min-w-0 flex-col">
      <span className="font-semibold">
        <bdi>{driver.name}</bdi>
      </span>
      {driver.on_leave ? (
        <Badge tone={reasonTone("onLeave")} className="self-start whitespace-normal!">
          <Reason reason="onLeave" />
        </Badge>
      ) : null}
      {current ? <span>{g("current")}</span> : null}
      <span className="text-muted">
        {driver.vehicle_kind
          ? g("vehicleMissions", {
              vehicle: vehicles(driver.vehicle_kind),
              count: driver.active_missions,
            })
          : g("missions", { count: driver.active_missions })}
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
