import { useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Badge, Icon, Ltr } from "@fastgo/ui";
import { BackArrow, TitleBar } from "@/components/title-bar";
import { BigButton } from "@/components/big-button";
import { FootLink, STEP_BODY, StepFoot } from "@/components/step-foot";
import { DeliveryGate } from "@/components/delivery-gate";
import { useLeft } from "@/components/use-left";
import { useMissions } from "@/components/missions-provider";
import { RefusalAlert } from "@/components/pickup-parts";
import { apart } from "@/lib/apart";
import type { Mission, MissionRefusal, ProofPosition, ProofRefusal } from "@/lib/data";
import { checkOfflineProof } from "@/lib/delivery-proof";
import { missionEndOf } from "@/lib/parcel-state";
import { currentPosition } from "@/lib/position";
import { serverClock } from "@/lib/server-clock";

/** The recipient's code has 4 digits (`checkOfflineCode`, contract `OfflineCheck`). */
const CODE_LENGTH = 4;
/** R403: the position of a code proof is best effort: one short try. */
const BEST_EFFORT_POSITION_MS = 3000;
const KEY =
  "flex h-15 cursor-pointer items-center justify-center rounded-lg border border-line bg-surface font-mono text-2xl font-semibold text-ink disabled:cursor-not-allowed disabled:opacity-50 [@media(max-height:44rem)]:h-12! [@media(max-height:44rem)]:min-h-12!";

type Message =
  | { kind: "wrong"; left: number | null }
  | { kind: "locked" | "cannotCheck" | "held" }
  | { kind: "refusal"; reason: MissionRefusal }
  | null;

/** `codeInvalid` and `agentRequired` reach the screen as `wrong` and `locked`. */
type ProofRefusalShown = Exclude<ProofRefusal, "codeInvalid" | "agentRequired">;

/** A proof refusal as the shared error line explains it. */
const asRefusal = (reason: ProofRefusalShown): MissionRefusal =>
  reason === "positionRequired" || reason === "proofKindNotAllowed" ? "invalidRequest" : reason;

/**
 * AL10 (LIV-06, R401, R402, T15, T16): the recipient's 4-digit code. The server judges it first; when the request got no answer
 * (`offline` only, never `unavailable`: a 401 or a 503 is not "no network"), or could not leave behind an earlier action of the mission,
 * the phone checks the fingerprint (R402) and a match waits in the queue (`lib/delivery-sender.ts`). The code is never logged; it is
 * stored only in the queued item (R402 ruling).
 */
export function CodeStep({ mission, parcelId }: { mission: Mission; parcelId: string }) {
  const t = useTranslations("driverApp.code");
  const td = useTranslations("driverApp.delivery");
  const to = useTranslations("driverApp.offline");
  const locale = useLocale();
  const navigate = useNavigate();
  const { serverNowMs, delivery } = useMissions();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  // R401: locked on this screen, on the photo screen or by an earlier answer: the agent message, no more entry.
  const [blocked, setBlocked] = useState(() => delivery.isLocked(mission.id, parcelId));
  const [message, setMessage] = useState<Message>(() =>
    delivery.isLocked(mission.id, parcelId) ? { kind: "locked" } : null,
  );
  // The same code after an unanswered send is the same event (replay by event id); a new code is a new event. `reported` freezes the
  // offline wrongs the event carries: the server adds them once per processed event.
  const attempt = useRef<{
    code: string;
    eventId: string;
    occurredAt: string;
    reported: number;
    position: Promise<ProofPosition | null>;
  } | null>(null);
  const item = mission.items.find((i) => i.parcelId === parcelId);
  const detail = `/${locale}/missions/${mission.id}`;

  const left = useLeft();

  function press(digit: string) {
    if (busy || blocked) return;
    setCode((c) => (c.length < CODE_LENGTH ? c + digit : c));
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (code.length !== CODE_LENGTH || busy || blocked || item === undefined) return;
    setBusy(true);
    setMessage(null);
    const signal = left();
    if (attempt.current?.code !== code)
      attempt.current = {
        code,
        eventId: crypto.randomUUID(),
        occurredAt: serverClock.press(),
        reported: delivery.wrongCount(mission.id, parcelId),
        // R403: the position is optional for a code: one short try, never a reason to refuse.
        position: currentPosition(BEST_EFFORT_POSITION_MS),
      };
    const { eventId, occurredAt, reported, position } = attempt.current;
    const out = await delivery.submit(
      {
        kind: "proof",
        missionId: mission.id,
        parcelId,
        trackingCode: mission.trackingCode,
        request: {
          eventId,
          occurredAt,
          clientSentAt: occurredAt,
          proof: {
            kind: "code",
            code,
            checkedOffline: false,
            offlineFailedAttempts: reported,
          },
        },
      },
      {
        position,
        check: {
          run: (wrongCount) =>
            checkOfflineProof({
              offlineCheck: item.offlineCheck,
              parcelId,
              code,
              wrongCount,
              nowMs: serverNowMs(),
            }),
          maxAttempts: item.offlineCheck?.maxAttempts ?? null,
        },
        left: signal,
        mission: missionEndOf(mission),
      },
    );
    setBusy(false);
    // The same event again while the code was not judged: no usable answer, no way to check it, or held behind an earlier action.
    if (!["unavailable", "cannotCheck", "held"].includes(out.kind)) attempt.current = null;
    // Not once the driver left the screen: a cash still to enter is then a link on the missions list and on AL15 (`CashDueBanner`).
    const go = (to: string) => {
      if (!signal.aborted) void navigate(to, { replace: true });
    };
    const especes = `${detail}/especes`;
    switch (out.kind) {
      case "done":
        if (out.missionStatus === "finished")
          // LIV-08: a mission with cash goes through AL12 before AL13.
          go(mission.cashMillimes === null ? `${detail}/termine` : especes);
        else go(detail);
        return;
      case "kept":
        // LIV-08: the last parcel of a mission with cash: AL12 opens at once, its entry waits in the queue behind this proof.
        if (out.last && mission.cashMillimes !== null) go(especes);
        else go(detail);
        return;
      case "wrong":
        setCode("");
        setMessage({ kind: "wrong", left: out.left });
        return;
      case "locked":
        setBlocked(true);
        setMessage({ kind: "locked" });
        return;
      case "cannotCheck":
      case "held":
        setMessage({ kind: out.kind });
        return;
      case "waiting":
        setMessage({ kind: "held" });
        return;
      case "gone":
        go(detail);
        return;
      case "unavailable":
        setMessage({ kind: "refusal", reason: "unavailable" });
        return;
      case "refused":
        if (out.stage === "rejected") {
          // 200 `rejected`: the code is not kept.
          setCode("");
          setMessage({ kind: "refusal", reason: "illegalMove" });
        } else if (out.stage === "refusal")
          setMessage({ kind: "refusal", reason: asRefusal(out.reason as ProofRefusalShown) });
        return;
      default:
        return;
    }
  }

  const name = mission.delivery.name;
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
  const off = busy || blocked;
  // On a short phone (640 px) the boxes and the keys are 48 px high, so the last row stays above the action.
  return (
    <form
      onSubmit={(event) => void submit(event)}
      noValidate
      className={`${STEP_BODY} [@media(max-height:44rem)]:gap-3!`}
    >
      <TitleBar
        focusKey="code"
        back={<BackArrow to={detail} label={td("title")} />}
        end={message?.kind === "cannotCheck" ? <Badge tone="warning">{t("offline")}</Badge> : null}
      >
        {t("title")}
      </TitleBar>
      {item === undefined ? null : (
        <p className="text-sm text-muted">
          {t.rich("parcel", { barcode: item.barcode, ltr: (c) => <Ltr mono>{c}</Ltr> })}
        </p>
      )}
      <p>{name === null ? t("ask") : t("askNamed", { name: apart(name) })}</p>

      {/* The boxes show what is typed; the field lies over them, for a real keyboard and a screen reader. The keys are below, so the
          phone's own keyboard stays closed. */}
      <label
        dir="ltr"
        className="relative flex justify-center gap-2.5 self-center rounded-lg has-focus-visible:outline-2 has-focus-visible:outline-offset-4 has-focus-visible:outline-orange-dark"
      >
        <span className="sr-only">{t("inputLabel")}</span>
        <input
          value={code}
          disabled={off}
          inputMode="none"
          pattern="[0-9]*"
          autoComplete="off"
          onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))}
          className="absolute inset-0 size-full opacity-0"
        />
        {Array.from({ length: CODE_LENGTH }, (_, index) => (
          <span
            key={index}
            aria-hidden="true"
            className={`flex h-16 w-14 [@media(max-height:44rem)]:h-12 items-center justify-center rounded-lg border-[1.5px] bg-surface font-mono text-2xl text-ink ${
              index === code.length && !blocked ? "border-2 border-orange" : "border-field-border"
            }`}
          >
            {code[index] ?? ""}
          </span>
        ))}
      </label>

      <div role="group" aria-label={t("keypad")} dir="ltr" className="grid grid-cols-3 gap-2">
        {keys.map((digit) => (
          <button
            key={digit}
            type="button"
            className={KEY}
            disabled={off}
            onClick={() => press(digit)}
          >
            {digit}
          </button>
        ))}
        <button
          type="button"
          className={KEY}
          disabled={off}
          aria-label={t("erase")}
          onClick={() => setCode((c) => c.slice(0, -1))}
        >
          <Icon name="cl" directional={false} />
        </button>
        <button type="button" className={KEY} disabled={off} onClick={() => press("0")}>
          0
        </button>
      </div>

      <StepFoot>
        {message === null ? null : message.kind === "refusal" ? (
          <RefusalAlert reason={message.reason} />
        ) : (
          <Alert tone="error" className="text-start">
            {message.kind === "wrong"
              ? message.left === null
                ? t("wrongNoCount")
                : t.rich("wrong", { count: message.left, ltr: (c) => <Ltr>{c}</Ltr> })
              : message.kind === "held"
                ? to("proofFirst")
                : t(message.kind)}
          </Alert>
        )}
        <BigButton type="submit" disabled={code.length !== CODE_LENGTH || off}>
          {busy ? t("sending") : t("submit")}
        </BigButton>
        {/* At the cash-on-delivery level, and once locked, the screen behind it asks an agent first (R401). */}
        <FootLink to={`${detail}/remise/${parcelId}/photo`}>{t("noCode")}</FootLink>
      </StepFoot>
    </form>
  );
}

/** `missions/:id/remise/:parcelId`. */
export function DeliveryCodeScreen() {
  return (
    <DeliveryGate withParcel>
      {(mission, parcelId) => <CodeStep mission={mission} parcelId={parcelId} />}
    </DeliveryGate>
  );
}
