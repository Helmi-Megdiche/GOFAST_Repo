import { useEffect } from "react";
import { Link, useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Badge, Button, Icon, Ltr } from "@fastgo/ui";
import { BackArrow, TitleBar, TitleNote } from "@/components/title-bar";
import { BigButton } from "@/components/big-button";
import { CallButton } from "@/components/call-button";
import { useChats } from "@/components/chat-provider";
import { Time } from "@/components/format";
import { Directions, PointDirections } from "@/components/missions-list";
import { useMissions } from "@/components/missions-provider";
import {
  MissionWaiting,
  MoveProblems,
  RefusalAlert,
  useArrive,
  useBase,
} from "@/components/pickup-parts";
import { CashTile, FootLink, STEP_BODY, StepFoot } from "@/components/step-foot";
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
  const next = mission.items.find((_, index) => states[index] === "inTransit");
  const hand = (parcelId: string) => `/${locale}/missions/${mission.id}/remise/${parcelId}`;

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
    <div className={STEP_BODY}>
      <TitleBar
        focusKey="step"
        back={<BackArrow to={base} label={tp("back")} />}
        end={<TitleNote>{t("step")}</TitleNote>}
      >
        {t("title")}
      </TitleBar>

      <section
        aria-labelledby="delivery-stop"
        className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <h2 id="delivery-stop" className="text-sm font-semibold text-muted">
            {t("stop")}
          </h2>
          <Ltr mono className="text-sm">
            {mission.trackingCode}
          </Ltr>
        </div>
        {stop.name === null ? null : (
          <p className="font-display text-lg font-semibold">
            <bdi>{stop.name}</bdi>
          </p>
        )}
        <p className="text-lg font-semibold">{`${apart(stop.street)}, ${apart(stop.delegation)}`}</p>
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
        <CashTile label={t("cashTitle")} millimes={mission.cashMillimes} />
      )}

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
        <section aria-labelledby="delivery-parcels" className="flex flex-col gap-2">
          <h2 id="delivery-parcels" className="text-sm font-semibold text-muted">
            {t("listTitle")}
          </h2>
          <ul aria-label={t("listLabel")} className="flex flex-col gap-2">
            {mission.items.map((item, index) => {
              const state = states[index] ?? "inTransit";
              const problem = delivery.problem(mission.id, item.parcelId);
              const line = (
                <>
                  <Ltr mono className="me-auto">
                    {item.barcode}
                  </Ltr>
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
                </>
              );
              const row = "flex min-h-14 items-center justify-between gap-3 px-4 py-3";
              return (
                <li key={item.parcelId} className="rounded-lg border border-line bg-surface">
                  {/* The next parcel is the action below; any other one still to hand over opens from its line. */}
                  {state === "inTransit" && item !== next ? (
                    <Link to={hand(item.parcelId)} className={`${row} rounded-lg`}>
                      {line}
                      <Icon name="cr" size="sm" className="flex-none text-muted" />
                    </Link>
                  ) : (
                    <div className={row}>{line}</div>
                  )}
                  {problem === null ? null : (
                    <Alert tone="error" className="mx-4 mb-3 text-start">
                      {t(
                        `problem.${problemKey(
                          problem,
                          delivery.problemAction(mission.id, item.parcelId),
                          delivery.problemProof(mission.id, item.parcelId),
                        )}`,
                      )}
                    </Alert>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <StepFoot>
        {refusal === null ? null : <RefusalAlert reason={refusal} />}
        {!arrived ? (
          <BigButton disabled={busy} onClick={arrive}>
            {tp("arrive")}
          </BigButton>
        ) : next === undefined ? (
          <p role="status" className="py-2 text-sm text-muted">
            {t("allSettled")}
          </p>
        ) : (
          <>
            <BigButton as={Link} to={hand(next.parcelId)}>
              <span>
                {t("hand")}{" "}
                <Ltr mono className="whitespace-nowrap">
                  {next.barcode}
                </Ltr>
              </span>
            </BigButton>
            <FootLink danger to={`/${locale}/missions/${mission.id}/echec`}>
              {t("fail")}
            </FootLink>
          </>
        )}
      </StepFoot>
    </div>
  );
}
