import { useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, type NavigateOptions } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { Alert, Badge, Button, Icon, Ltr } from "@fastgo/ui";
import { DeliveryGate } from "@/components/delivery-gate";
import { useFlight } from "@/components/use-flight";
import { useMissions } from "@/components/missions-provider";
import { BackLink, RefusalAlert, StepHeading } from "@/components/pickup-parts";
import {
  missionPort,
  type Mission,
  type MissionRefusal,
  type ProofOutcome,
  type ProofPosition,
  type ProofRefusal,
} from "@/lib/data";
import { proofProcessed } from "@/components/delivery-memory";
import { checkOfflineProof } from "@/lib/delivery-proof";
import { currentPosition } from "@/lib/position";

/** The recipient's code has 4 digits (`checkOfflineCode`, contract `OfflineCheck`). */
const CODE_LENGTH = 4;
/** R403: the position of a code proof is best effort: one short try. */
const BEST_EFFORT_POSITION_MS = 3000;
const KEY =
  "flex h-15 cursor-pointer items-center justify-center rounded-lg border border-line bg-surface font-mono text-2xl font-semibold text-ink disabled:cursor-not-allowed disabled:opacity-50";

type Message =
  | { kind: "wrong"; left: number | null }
  | { kind: "locked" | "cannotCheck" | "held" }
  | { kind: "refusal"; reason: MissionRefusal }
  | null;

/** A proof refusal as the shared error line explains it. */
const asRefusal = (
  reason: Exclude<ProofRefusal, "codeInvalid" | "agentRequired">,
): MissionRefusal =>
  reason === "positionRequired" || reason === "proofKindNotAllowed" ? "invalidRequest" : reason;

/**
 * AL10 (LIV-06, R401, R402, T15, T16): the recipient's 4-digit code. Online first. When the request got no answer (`offline` only, never
 * `unavailable`: a 401 or a 503 is not "no network") the phone checks the fingerprint (R402); a match is kept pending in memory and sent
 * again when the network is back. LIV-10: while older actions still wait, no code proof is sent: the same phone check queues it
 * behind them. The code is never logged; it is stored only in the queued item (R402 ruling).
 */
export function CodeStep({ mission, parcelId }: { mission: Mission; parcelId: string }) {
  const t = useTranslations("driverApp.code");
  const td = useTranslations("driverApp.delivery");
  const to = useTranslations("driverApp.offline");
  const locale = useLocale();
  const navigate = useNavigate();
  const { noteServerTime, serverNowMs, refresh, delivery } = useMissions();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  // R401: locked on this screen, on the photo screen or by an earlier answer: the agent message, no more entry.
  const [blocked, setBlockedState] = useState(() => delivery.isLocked(mission.id, parcelId));
  const [message, setMessage] = useState<Message>(() =>
    delivery.isLocked(mission.id, parcelId) ? { kind: "locked" } : null,
  );
  // The same code after an unanswered send is the same event (replay by event id); a new code is a new event. `reported` freezes the
  // offline wrongs the event carries: the server adds them once per processed event, so they come off the memory when it answers.
  const attempt = useRef<{
    code: string;
    eventId: string;
    occurredAt: string;
    reported: number;
    position?: ProofPosition;
  } | null>(null);
  const setBlocked = (value: boolean) => {
    if (value) delivery.lock(mission.id, parcelId);
    setBlockedState(value);
  };
  const item = mission.items.find((i) => i.parcelId === parcelId);
  const detail = `/${locale}/missions/${mission.id}`;

  const { mounted, fly } = useFlight(delivery, mission.id);

  /** Not once the driver left the screen, unless the cash is still to be entered (`due`), and never after a sign-out. */
  const go = (to: string, options: NavigateOptions, due = false) => {
    if (delivery.active() && (mounted.current || due)) void navigate(to, options);
  };

  function press(digit: string) {
    if (busy || blocked) return;
    setCode((c) => (c.length < CODE_LENGTH ? c + digit : c));
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (code.length !== CODE_LENGTH || busy || blocked || item === undefined) return;
    setBusy(true);
    setMessage(null);
    // LIV-10: nothing live may overtake a proof that waits; asked first, so that it does not wait for this one.
    const ahead = delivery.drain();
    // Until answered or queued, this proof holds back the actions asked from now on (the offer alert).
    const at =
      attempt.current?.code === code ? attempt.current.occurredAt : new Date().toISOString();
    const send = async () => {
      try {
        if (attempt.current?.code !== code) {
          // R403: the position is optional for a code: one short try, never a reason to wait longer or to refuse.
          const here = await currentPosition(BEST_EFFORT_POSITION_MS);
          attempt.current = {
            code,
            eventId: crypto.randomUUID(),
            occurredAt: at,
            reported: delivery.wrongCount(mission.id, parcelId),
            ...(here === null ? {} : { position: here }),
          };
        }
        const { eventId, occurredAt, reported, position } = attempt.current;
        const wrong = delivery.wrongCount(mission.id, parcelId);
        const request = {
          eventId,
          occurredAt,
          clientSentAt: new Date().toISOString(),
          ...(position === undefined ? {} : { position }),
          proof: {
            kind: "code" as const,
            code,
            checkedOffline: false,
            offlineFailedAttempts: reported,
          },
        };
        // While a proof waits, this is the `offline` case.
        const live = (await ahead) && delivery.active();
        const out: ProofOutcome = live
          ? await missionPort().submitProof(mission.id, parcelId, request)
          : { ok: false, reason: "offline", serverNow: request.clientSentAt };
        if (live) noteServerTime(out.serverNow);
        // The server processed the event (200, 422 codeInvalid or agentRequired): it counted the offline wrongs it carried.
        if (proofProcessed(out)) {
          delivery.reported(mission.id, parcelId, reported);
          if (!out.ok) void refresh();
        }
        if (out.ok) {
          if (out.status === "verified") {
            delivery.settle(mission.id, parcelId, "handedOver");
            if (out.missionStatus === "finished") {
              const due = delivery.finish(mission.id, {
                trackingCode: mission.trackingCode,
                at: occurredAt,
                cashMillimes: mission.cashMillimes,
              });
              // LIV-08: a mission with cash goes through AL12 before AL13.
              go(
                `/${locale}/missions/${mission.id}/${mission.cashMillimes === null ? "termine" : "especes"}`,
                { replace: true },
                due && mission.cashMillimes !== null,
              );
            } else go(detail, { replace: true });
            void refresh();
            return;
          }
          // 200 `rejected`: show its reason; the code is not kept.
          attempt.current = null;
          setCode("");
          setMessage({ kind: "refusal", reason: "illegalMove" });
          return;
        }
        attempt.current = null;
        switch (out.reason) {
          case "codeInvalid":
            setCode("");
            setMessage({ kind: "wrong", left: out.attemptsLeft });
            break;
          case "agentRequired":
            setBlocked(true);
            setMessage({ kind: "locked" });
            break;
          case "offline": {
            // R402: no answer at all. Keep the same event for the retry.
            attempt.current = {
              code,
              eventId,
              occurredAt,
              reported,
              ...(position === undefined ? {} : { position }),
            };
            const check = await checkOfflineProof({
              offlineCheck: item.offlineCheck,
              parcelId,
              code,
              wrongCount: wrong,
              nowMs: serverNowMs(),
            });
            if (check.result === "match") {
              delivery.queue({
                missionId: mission.id,
                parcelId,
                trackingCode: mission.trackingCode,
                request: {
                  ...request,
                  proof: {
                    kind: "code",
                    code,
                    checkedOffline: true,
                    offlineFailedAttempts: reported,
                  },
                },
              });
              // LIV-08: the last parcel of a mission with cash. The server answers later, but the cash is in the driver's hands now: AL12
              // opens at once, and its entry waits in the queue behind this proof (the contract takes the entry after the finish).
              const last = delivery.isLast(mission, parcelId);
              if (last && mission.cashMillimes !== null) {
                const due = delivery.finish(mission.id, {
                  trackingCode: mission.trackingCode,
                  at: occurredAt,
                  cashMillimes: mission.cashMillimes,
                });
                go(`/${locale}/missions/${mission.id}/especes`, { replace: true }, due);
                return;
              }
              go(detail, { replace: true });
              return;
            }
            if (check.result === "wrong") {
              const count = delivery.addWrong(mission.id, parcelId);
              attempt.current = null;
              setCode("");
              const max = item.offlineCheck?.maxAttempts ?? count;
              if (count >= max) {
                setBlocked(true);
                setMessage({ kind: "locked" });
              } else setMessage({ kind: "wrong", left: max - count });
            } else if (check.result === "locked") {
              setBlocked(true);
              setMessage({ kind: "locked" });
            } else setMessage({ kind: live ? "cannotCheck" : "held" });
            break;
          }
          case "unavailable":
            // The server did not give an answer we can use (401, 5xx): not "no network", no offline check. Same event on the retry.
            attempt.current = {
              code,
              eventId,
              occurredAt,
              reported,
              ...(position === undefined ? {} : { position }),
            };
            setMessage({ kind: "refusal", reason: "unavailable" });
            break;
          default:
            setMessage({ kind: "refusal", reason: asRefusal(out.reason) });
        }
      } catch {
        setMessage({ kind: "refusal", reason: "unavailable" });
      } finally {
        setBusy(false);
      }
    };
    await fly([parcelId], "pendingCheck", () => delivery.liveProof(at, send));
  }

  const name = mission.delivery.name;
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
  const off = busy || blocked;
  return (
    <form
      onSubmit={(event) => void submit(event)}
      noValidate
      className="flex flex-col gap-5 px-4 py-4"
    >
      <BackLink to={detail}>{td("title")}</BackLink>
      <div className="flex items-center justify-between gap-2">
        <StepHeading focusKey="code">{t("title")}</StepHeading>
        {message?.kind === "cannotCheck" ? <Badge tone="warning">{t("offline")}</Badge> : null}
      </div>
      {item === undefined ? null : (
        <p className="text-sm text-muted">
          {t.rich("parcel", { barcode: item.barcode, ltr: (c) => <Ltr mono>{c}</Ltr> })}
        </p>
      )}
      <p>{name === null ? t("ask") : t("askNamed", { name })}</p>

      <div dir="ltr" className="flex justify-center gap-2.5">
        {Array.from({ length: CODE_LENGTH }, (_, index) => (
          <span
            key={index}
            aria-hidden="true"
            className={`flex h-16 w-14 items-center justify-center rounded-lg border-[1.5px] bg-surface font-mono text-2xl text-ink ${
              index === code.length && !blocked ? "border-2 border-orange" : "border-field-border"
            }`}
          >
            {code[index] ?? ""}
          </span>
        ))}
      </div>
      <label className="flex flex-col gap-1 text-sm font-semibold">
        {t("inputLabel")}
        <input
          dir="ltr"
          value={code}
          disabled={off}
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="off"
          onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))}
          className="h-12 rounded-lg border-[1.5px] border-field-border bg-surface px-3 font-mono text-lg font-normal tracking-widest text-ink"
        />
      </label>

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

      <Button type="submit" size="lg" fullWidth disabled={code.length !== CODE_LENGTH || off}>
        {busy ? t("sending") : t("submit")}
      </Button>
      {/* At the cash-on-delivery level, and once locked, the screen behind it asks an agent first (R401). */}
      <Button
        as={Link}
        to={`${detail}/remise/${parcelId}/photo`}
        size="lg"
        fullWidth
        variant="secondary"
      >
        {t("noCode")}
      </Button>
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
