import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useLocale, useTranslations } from "use-intl";
import {
  REFUSAL_REASON_MAX_LENGTH,
  REFUSAL_REASON_MIN_LENGTH,
  cleanRefusalReason,
  formatKg,
} from "@fastgo/domain";
import { Badge, Button, Field, Icon, Ltr, Textarea } from "@fastgo/ui";
import { BigButton } from "@/components/big-button";
import { useMissions } from "@/components/missions-provider";
import { CashTile, STEP_BODY, StepFoot } from "@/components/step-foot";
import { apart } from "@/lib/apart";
import { alertSound } from "@/lib/alert-sound";
import { countdownFraction, formatCountdown, remainingSeconds } from "@/lib/countdown";
import { missionPort, type Mission, type MissionRefusal } from "@/lib/data";

/** Numbers stay left-to-right inside Arabic text: the catalogs wrap them in <ltr>. */
const ltr = (chunks: ReactNode) => <Ltr>{chunks}</Ltr>;

/** What a refused answer means for the screen. */
type Outcome = "expired" | "gone" | "offDuty";

function outcomeOf(reason: MissionRefusal): Outcome | null {
  switch (reason) {
    case "expired":
      return "expired";
    case "offDuty":
      return "offDuty";
    case "notOffered":
    case "notFound":
      return "gone";
    // `invalidTime`, `eventReused` and `illegalMove` answer the arrived event only. The reason is checked on the screen first; a storage problem can simply be sent again (the server replays by state).
    case "invalidReason":
    case "unavailable":
    case "invalidTime":
    case "eventReused":
    case "illegalMove":
    case "unknownBarcode":
    case "reasonNoteRequired":
    case "photoUsed":
    case "invalidRequest":
    case "unknownParcel":
    case "parcelState":
    case "offline":
      return null;
  }
}

function Stop({
  label,
  mission,
  kind,
}: {
  label: string;
  mission: Mission;
  kind: "pickup" | "delivery";
}) {
  const t = useTranslations("driverApp.missions");
  const stop = kind === "pickup" ? mission.pickup : mission.delivery;
  return (
    <li className="flex flex-col gap-0.5">
      <span className="text-sm text-muted">{label}</span>
      {stop.name === null ? null : (
        <span className="font-display text-lg font-semibold">
          <bdi>{stop.name}</bdi>
        </span>
      )}
      <span className="text-lg font-semibold">
        {t("address", { street: apart(stop.street), delegation: apart(stop.delegation) })}
      </span>
      {stop.note === null ? null : (
        <span>
          <bdi>{stop.note}</bdi>
        </span>
      )}
    </li>
  );
}

/** The alert for one offer. It is keyed by the offer id, so its state starts fresh for each offer. */
function OfferDialog({
  offer,
  stillOffered,
  onClose,
}: {
  offer: Mission;
  /** False once the port no longer lists the offer (expired, answered elsewhere, off duty). */
  stillOffered: boolean;
  /** `remember` is true when the driver answered, or read the expiry (or "gone") view: the offer is not shown again. */
  onClose: (remember: boolean) => void;
}) {
  const t = useTranslations("driverApp");
  const offers = useTranslations("offers");
  const locale = useLocale();
  const { duty, refresh, learned, serverNowMs, noteServerTime } = useMissions();
  const sound = alertSound();
  const { status: soundStatus } = useSyncExternalStore(sound.subscribe, sound.getSnapshot);
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const offerId = useId();

  const [step, setStep] = useState<"offer" | "refuse">("offer");
  const [reason, setReason] = useState("");
  const [reasonInvalid, setReasonInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [nowMs, setNowMs] = useState(serverNowMs);
  // `inFlight` is read before the state has re-rendered: a double click sends one request.
  const inFlight = useRef(false);

  // The countdown runs to the server's expires_at, read on the server's time (the phone clock can be wrong).
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(serverNowMs()), 250);
    return () => window.clearInterval(timer);
  }, [serverNowMs]);
  // expiresAt null: no delay is set, the offer does not expire (no countdown, no expiry view).
  const seconds = offer.expiresAt === null ? null : remainingSeconds(offer.expiresAt, nowMs);
  const expired = seconds === 0;
  const shown: Outcome | null = outcome ?? (expired ? "expired" : null);
  const answerable = shown === null;

  // The dialog is modal: the page behind is inert and the focus stays inside (native <dialog>).
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);

  // The focus goes to the safe next action of each view: Accept, the reason field, or OK.
  const view = shown ?? step;
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
  }, [view]);

  // The sound plays while the offer is shown and can be answered; it stops on refuse, accept, expiry and close (unmount).
  const ringing = answerable && step === "offer";
  useEffect(() => {
    if (!ringing) return;
    sound.start();
    return () => sound.stop();
  }, [ringing, sound]);

  // At 0 the mock server marks the mission expired (the real server does it by itself); then the list is read again.
  useEffect(() => {
    if (!expired) return;
    void missionPort()
      .expireDue(serverNowMs())
      .catch(() => [])
      .then(() => refresh());
  }, [expired, refresh, serverNowMs]);

  // The port no longer lists this offer and it did not run out: off duty, or answered somewhere else. Close without accepting
  // (RV-33). The offer is not remembered as closed: if the driver is on duty again before it expires, it is offered again.
  const offDuty = duty !== null && !duty.onDuty;
  useEffect(() => {
    if (
      answerable &&
      (offDuty || !stillOffered) &&
      (offer.expiresAt === null || remainingSeconds(offer.expiresAt, serverNowMs()) > 0)
    )
      onClose(false);
  }, [answerable, offDuty, stillOffered, offer.expiresAt, onClose, serverNowMs]);

  const answer = useCallback(
    async (action: "accept" | "refuse") => {
      if (inFlight.current) return;
      let cleaned: string | null = null;
      if (action === "refuse") {
        cleaned = cleanRefusalReason(reason);
        if (cleaned === null) {
          setReasonInvalid(true);
          return;
        }
      }
      inFlight.current = true;
      setBusy(true);
      setFailed(false);
      try {
        const result =
          action === "accept"
            ? await missionPort().accept(offer.id)
            : await missionPort().refuse(offer.id, cleaned ?? "");
        noteServerTime(result.serverNow);
        if (result.ok) {
          if ("mission" in result) {
            const taken = result.mission;
            // The answer carries the whole mission: it must not wait for a read the network may lose.
            learned((known) =>
              known.some((m) => m.id === taken.id)
                ? known.map((m) => (m.id === taken.id ? taken : m))
                : [...known, taken],
            );
          }
          void refresh();
          onClose(true);
          return;
        }
        const next = outcomeOf(result.reason);
        if (next === null) {
          if (result.reason === "invalidReason") setReasonInvalid(true);
          else setFailed(true);
        } else {
          setOutcome(next);
          void refresh();
        }
      } catch {
        setFailed(true);
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [offer.id, onClose, reason, refresh, learned, noteServerTime],
  );

  const title =
    shown === "expired"
      ? t("alert.expiredTitle")
      : shown === "gone"
        ? t("alert.goneTitle")
        : shown === "offDuty"
          ? t("alert.offDutyTitle")
          : step === "refuse"
            ? t("alert.refuseTitle")
            : t("alert.title");
  const message: ReactNode =
    shown === "expired"
      ? t("alert.expiredBody")
      : shown === "gone"
        ? t("alert.goneBody")
        : shown === "offDuty"
          ? t("alert.offDutyBody")
          : null;

  return (
    <dialog
      ref={ref}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={message === null ? offerId : bodyId}
      // An alert is answered, not dismissed: Escape does nothing here.
      onCancel={(event) => event.preventDefault()}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-y-auto bg-page p-0 text-ink"
    >
      <div className="flex min-h-full flex-col">
        {/* The bar and the answers stay in place while a long offer scrolls between them (DR4). */}
        <div
          data-inverse
          className="sticky top-0 z-20 flex-none bg-inverse pt-[var(--inset-top)] text-on-inverse"
        >
          <div className="mx-auto flex min-h-14 w-full max-w-xl items-center justify-between gap-3 px-4 py-2">
            <h1 id={titleId} className="font-display text-lg font-semibold">
              {title}
            </h1>
            {answerable && step === "offer" && seconds !== null ? (
              <p
                role="timer"
                aria-label={t("alert.timeLeft", { time: formatCountdown(seconds) })}
                className="flex-none font-display text-xl font-bold"
              >
                <Ltr>{formatCountdown(seconds)}</Ltr>
              </p>
            ) : null}
          </div>
        </div>
        <div className={`mx-auto w-full max-w-xl ${STEP_BODY}`}>
          {message !== null ? (
            <>
              <p id={bodyId} className="rounded-xl border border-line bg-surface p-4">
                {message}
              </p>
              <StepFoot>
                <BigButton data-initial-focus onClick={() => onClose(true)}>
                  {t("alert.ok")}
                </BigButton>
              </StepFoot>
            </>
          ) : step === "offer" ? (
            <>
              {offer.expiresAt === null ? null : (
                <div
                  aria-hidden="true"
                  className="h-2 flex-none overflow-hidden rounded-full bg-line"
                >
                  <div
                    className="h-full origin-left rounded-full bg-orange transition-transform duration-250 ease-linear rtl:origin-right motion-reduce:transition-none"
                    style={{
                      // Moved by the graphics chip, with no layout: the page stays free to answer the tap.
                      transform: `scaleX(${countdownFraction(offer.offeredAt, offer.expiresAt, nowMs).toFixed(3)})`,
                    }}
                  />
                </div>
              )}
              <section
                id={offerId}
                className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <Badge tone="orange">
                    {offer.offer === "express" ? <Icon name="bolt" size="sm" /> : null}
                    {offers(`${offer.offer}.name`)}
                  </Badge>
                  <Ltr mono>{offer.trackingCode}</Ltr>
                </div>
                <ul className="flex flex-col gap-4">
                  <Stop label={t("alert.pickup")} mission={offer} kind="pickup" />
                  <Stop label={t("alert.delivery")} mission={offer} kind="delivery" />
                </ul>
                {offer.cashMillimes === null ? null : (
                  <CashTile label={t("alert.cash")} millimes={offer.cashMillimes} />
                )}
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-line pt-4 text-sm">
                  <div>
                    <dt className="text-muted">{t("alert.parcels")}</dt>
                    <dd className="font-semibold">
                      {t("alert.parcelsValue", {
                        type: offer.parcels.size,
                        count: offer.parcels.count,
                        weight: formatKg(offer.parcels.weightGrams, locale),
                      })}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted">{t("alert.proof")}</dt>
                    <dd className="font-semibold">{t(`proof.${offer.proofLevel}`)}</dd>
                  </div>
                </dl>
              </section>
              {soundStatus === "blocked" || soundStatus === "unsupported" ? (
                <p className="flex items-center gap-2 text-sm">
                  <Icon name="bell" size="sm" />
                  {t("alert.soundOff")}
                </p>
              ) : null}
              <StepFoot>
                {failed ? (
                  <p role="alert" className="font-medium text-danger">
                    {t("genericError")}
                  </p>
                ) : null}
                <Button
                  data-initial-focus
                  size="lg"
                  fullWidth
                  className="h-auto! min-h-16 py-2 text-lg! whitespace-normal!"
                  disabled={busy}
                  onClick={() => void answer("accept")}
                >
                  {t("alert.accept")}
                </Button>
                {/* 20 px apart: a thumb that misses one does not press the other. */}
                <Button
                  size="lg"
                  fullWidth
                  variant="secondary"
                  className="mt-3"
                  disabled={busy}
                  onClick={() => setStep("refuse")}
                >
                  {t("alert.refuse")}
                </Button>
              </StepFoot>
            </>
          ) : (
            <form
              className="flex flex-1 flex-col gap-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void answer("refuse");
              }}
            >
              <div className="rounded-2xl border border-line bg-surface p-4">
                <Field
                  label={t("alert.reasonLabel")}
                  required
                  hint={t.rich("alert.reasonCount", {
                    count: Array.from(reason).length,
                    max: REFUSAL_REASON_MAX_LENGTH,
                    ltr,
                  })}
                  error={
                    reasonInvalid
                      ? t.rich("alert.reasonError", {
                          min: REFUSAL_REASON_MIN_LENGTH,
                          max: REFUSAL_REASON_MAX_LENGTH,
                          ltr,
                        })
                      : undefined
                  }
                >
                  <Textarea
                    data-initial-focus
                    value={reason}
                    maxLength={REFUSAL_REASON_MAX_LENGTH}
                    onChange={(event) => {
                      setReason(event.target.value);
                      setReasonInvalid(false);
                    }}
                  />
                </Field>
              </div>
              <StepFoot>
                {failed ? (
                  <p role="alert" className="font-medium text-danger">
                    {t("genericError")}
                  </p>
                ) : null}
                <BigButton type="submit" disabled={busy}>
                  {t("alert.send")}
                </BigButton>
                <Button
                  type="button"
                  size="lg"
                  fullWidth
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    setStep("offer");
                    setReasonInvalid(false);
                  }}
                >
                  {t("alert.back")}
                </Button>
              </StepFoot>
            </form>
          )}
        </div>
      </div>
    </dialog>
  );
}

/**
 * AL05 (LIV-03): one alert at a time, the oldest offer first. It shows while the driver is on duty and the app is open; the offers
 * come from the provider's polling (every 5 s and on focus). An offer the driver answered, or whose expiry view was read, is not shown again; one closed because the driver went off duty is shown again if still offered.
 */
export function OfferAlerts() {
  const { offers } = useMissions();
  // The offer on screen is kept by value: when the port stops listing it (expiry), the dialog still has it to say so.
  const [held, setHeld] = useState<Mission | null>(null);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());

  // The second tap of a double tap on "Accepter" would land on the list behind, whose cards open a mission: nothing takes it for a moment.
  const [shield, setShield] = useState(false);
  useEffect(() => {
    if (!shield) return;
    const timer = window.setTimeout(() => setShield(false), 400);
    return () => window.clearTimeout(timer);
  }, [shield]);

  const next = offers.find((offer) => !closed.has(offer.id)) ?? null;
  if (held === null && next !== null) setHeld(next);

  const close = useCallback(
    (remember: boolean) => {
      setClosed((previous) =>
        remember && held !== null ? new Set(previous).add(held.id) : previous,
      );
      setHeld(null);
      setShield(true);
    },
    [held],
  );

  if (held === null)
    return shield ? <div aria-hidden="true" className="fixed inset-0 z-50" /> : null;
  return (
    <OfferDialog
      key={held.id}
      offer={held}
      stillOffered={offers.some((offer) => offer.id === held.id)}
      onClose={close}
    />
  );
}
