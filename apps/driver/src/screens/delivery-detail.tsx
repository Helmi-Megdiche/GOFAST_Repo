import { useEffect } from "react";
import { Link, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Badge, Button, Icon, Ltr } from "@fastgo/ui";
import { CallButton } from "@/components/call-button";
import { useChats } from "@/components/chat-provider";
import { Money, Time } from "@/components/format";
import { Directions, PointDirections } from "@/components/missions-list";
import { useMissions } from "@/components/missions-provider";
import {
  BackLink,
  MissionWaiting,
  MoveProblems,
  RefusalAlert,
  StepHeading,
  useArrive,
  useBase,
} from "@/components/pickup-parts";
import { apart } from "@/lib/apart";
import { problemKey } from "@/lib/delivery-proof";
import type { Mission } from "@/lib/data";
import { finishedPath, parcelStateOf } from "@/lib/parcel-state";

/** AL09 (LIV-06, LIV-07): where to hand over, the cash to collect (read only), "Je suis arrivé", then each parcel: hand over, or the delivery is not possible. */
export function DeliveryDetail({ mission }: { mission: Mission }) {
  const t = useTranslations("driverApp.delivery");
  const tp = useTranslations("driverApp.pickup");
  const locale = useLocale();
  const base = useBase();
  const navigate = useNavigate();
  const to = useTranslations("driverApp.offline");
  const { delivery } = useMissions();
  const { busy, refusal, kept: arrivalKept, arrive } = useArrive(mission);
  const tc = useTranslations("driverApp.chat");
  const chat = useChats().view(mission.id).chat;
  const stop = mission.delivery;
  const shared = stop.recipientPosition;
  const arrived = mission.status === "arrived";
  const finished = delivery.finished(mission.id);
  const waiting = delivery.pendingFor(mission.id);
  const failures = delivery.pendingFailureCount(mission.id);
  const states = mission.items.map((i) => parcelStateOf(delivery, mission.id, i));
  const todo = states.filter((s) => s === "inTransit").length;

  // The final check of the last parcel came back: the mission is done (AL13).
  useEffect(() => {
    if (finished !== null)
      void navigate(finishedPath(locale, mission.id, finished), { replace: true });
  }, [finished, navigate, locale, mission.id]);

  const label: Record<string, string> = {
    inTransit: t("inTransit"),
    handedOver: t("handedOver"),
    pendingCheck: t("pendingCheck"),
    pendingFailure: t("pendingFailure"),
    failed: t("failed"),
  };

  return (
    <div className="flex flex-col gap-5 px-4 py-4">
      <BackLink to={base}>{tp("back")}</BackLink>
      <div className="flex flex-col gap-1">
        <p className="text-sm text-muted">{t("step")}</p>
        <StepHeading>{t("title")}</StepHeading>
        <Ltr mono>{mission.trackingCode}</Ltr>
      </div>

      <section
        aria-labelledby="delivery-stop"
        className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4"
      >
        <h2 id="delivery-stop" className="text-sm font-semibold text-muted">
          {t("stop")}
        </h2>
        {stop.name === null ? null : (
          <p className="font-display text-lg font-semibold">
            <bdi>{stop.name}</bdi>
          </p>
        )}
        <p>{`${apart(stop.street)}, ${apart(stop.delegation)}`}</p>
        {stop.note === null ? null : (
          <p className="text-sm font-semibold">
            {t("instructionLine", { note: apart(stop.note) })}
          </p>
        )}
        <CallButton mission={mission} />
        <p className="pt-1 text-sm font-semibold">{t("navigate")}</p>
        <Directions mission={mission} />
        {shared === null ? null : (
          <div className="flex flex-col gap-2 border-t border-line pt-3">
            <p id="recipient-position" className="text-sm font-semibold">
              {t.rich("sharedPosition", {
                time: () => <Time value={shared.sharedAt} />,
              })}
            </p>
            <PointDirections
              point={shared}
              label={t("sharedRoute")}
              googleLabel={t("sharedRouteGoogle")}
              wazeLabel={t("sharedRouteWaze")}
            />
          </div>
        )}
      </section>

      {chat?.state !== "open" ? null : (
        <Button
          as={Link}
          to={`/${locale}/missions/${mission.id}/messages`}
          size="lg"
          fullWidth
          variant="secondary"
        >
          <Icon name="msg" />
          {tc("open")}
          {chat.unread === 0 ? null : (
            <Badge tone="orange">
              <span aria-hidden="true">
                <Ltr>{chat.unread}</Ltr>
              </span>
              <span className="sr-only">
                {tc.rich("unread", { count: () => <Ltr>{chat.unread}</Ltr> })}
              </span>
            </Badge>
          )}
        </Button>
      )}

      {mission.cashMillimes === null ? null : (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface p-4">
          <span className="text-sm text-muted">{t("cashTitle")}</span>
          <span className="font-semibold">
            <Money millimes={mission.cashMillimes} />
          </span>
        </div>
      )}

      {refusal === null ? null : <RefusalAlert reason={refusal} />}
      <MoveProblems missionId={mission.id} />

      {waiting.length === 0 && failures === 0 && !arrivalKept ? null : (
        <MissionWaiting
          title={
            waiting.length > 0
              ? t("pendingTitle")
              : failures > 0
                ? t("pendingFailureTitle")
                : undefined
          }
        >
          {arrivalKept ? <p>{to("arrivalKept")}</p> : null}
          {waiting.length === 0 ? null : (
            <p>{t.rich("pendingBody", { count: waiting.length, ltr: (c) => <Ltr>{c}</Ltr> })}</p>
          )}
          {failures === 0 ? null : (
            <p>{t.rich("pendingFailureBody", { count: failures, ltr: (c) => <Ltr>{c}</Ltr> })}</p>
          )}
        </MissionWaiting>
      )}

      {arrived ? (
        <>
          <section aria-labelledby="delivery-parcels" className="flex flex-col gap-2">
            <h2 id="delivery-parcels" className="text-sm font-semibold text-muted">
              {t("listTitle")}
            </h2>
            <ul aria-label={t("listLabel")} className="flex flex-col gap-2">
              {mission.items.map((item, index) => {
                const state = states[index] ?? "inTransit";
                const problem = delivery.problem(mission.id, item.parcelId);
                return (
                  <li
                    key={item.parcelId}
                    className="flex flex-col gap-2 rounded-lg border border-line bg-surface px-4 py-3"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <Ltr mono>{item.barcode}</Ltr>
                      <Badge
                        tone={
                          state === "handedOver"
                            ? "success"
                            : state === "pendingCheck" || state === "pendingFailure"
                              ? "warning"
                              : "neutral"
                        }
                      >
                        {label[state]}
                      </Badge>
                    </div>
                    {problem === null ? null : (
                      <Alert tone="error" className="text-start">
                        {t(
                          `problem.${problemKey(
                            problem,
                            delivery.problemAction(mission.id, item.parcelId),
                            delivery.problemProof(mission.id, item.parcelId),
                          )}`,
                        )}
                      </Alert>
                    )}
                    {state === "inTransit" ? (
                      <Button
                        as={Link}
                        to={`/${locale}/missions/${mission.id}/remise/${item.parcelId}`}
                        size="lg"
                        fullWidth
                        aria-label={t("handFor", { barcode: item.barcode })}
                      >
                        <Icon name="check" />
                        {t("hand")}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
          {todo === 0 ? (
            <p role="status" className="text-sm text-muted">
              {t("allSettled")}
            </p>
          ) : (
            <Button
              as={Link}
              to={`/${locale}/missions/${mission.id}/echec`}
              size="lg"
              fullWidth
              variant="danger"
            >
              {t("fail")}
            </Button>
          )}
        </>
      ) : (
        <Button size="lg" fullWidth disabled={busy} onClick={arrive}>
          {tp("arrive")}
        </Button>
      )}
    </div>
  );
}
