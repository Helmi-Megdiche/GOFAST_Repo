import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { parseMillimes } from "@fastgo/domain";
import { formatMillimes } from "@fastgo/i18n";
import { Alert, Field, Input, Ltr, Select, Textarea } from "@fastgo/ui";
import { TitleBar } from "@/components/title-bar";
import { BigAmount } from "@/components/big-amount";
import { BigButton } from "@/components/big-button";
import { useMissions } from "@/components/missions-provider";
import { MISSION_CASH_REASONS, cashPort, type MissionCashReason } from "@/lib/data";

/** The longest note the contract takes (`MissionCashRequest.reason_note`). */
const NOTE_MAX = 500;

/** Where the driver goes once the cash is entered: AL13 for a delivery, the list for a pickup or when the last parcel failed. */
export const afterCash = (
  locale: string,
  missionId: string,
  kind: "pickup" | "delivery",
  deliveryOffered?: boolean,
  failed?: "some" | "last",
) =>
  failed === "last"
    ? { to: `/${locale}/missions`, state: { notice: "deliveryFailed" } }
    : kind === "delivery"
      ? { to: `/${locale}/missions/${missionId}/termine`, state: undefined }
      : {
          to: `/${locale}/missions`,
          // R304: the delivery not offered ends on a warning instead of the success line.
          state: { notice: deliveryOffered === false ? "pickedUpKeep" : "pickedUp" },
        };

/**
 * AL12 (LIV-08, R703, T27): the cash received once a mission with cash is over. "J'ai reçu ce montant" sends null (as expected); another
 * amount needs a reason (and a note for `other`). The entry goes through the offline queue (LIV-10): it is sent at once when the network
 * allows, and later otherwise. The line "Votre caisse passera à" is shown only when the open session could be read. The last line says
 * who will see the amount as a receipt; nothing is sent.
 *
 * The amount is what the server recorded for the mission in the open session, read once nothing of the mission but its cash waits. Until
 * then the phone's own figure is shown, except when a parcel of the delivery failed: that figure counts the failed parcels too.
 */
export function CashEntryScreen() {
  const t = useTranslations("driverApp.cashEntry");
  const to = useTranslations("driverApp.offline");
  const tApp = useTranslations("driverApp");
  const locale = useLocale() as "fr" | "ar" | "en";
  const navigate = useNavigate();
  const { id = "" } = useParams();
  const { delivery, duty } = useMissions();
  const done = delivery.finished(id);
  const partial = done?.failed !== undefined && !done.cashEntered;
  const waiting = delivery.items.some((i) => i.missionId === id && i.kind !== "cash");
  const blocked = partial && waiting;

  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState<MissionCashReason | "">("");
  const [note, setNote] = useState("");
  const [errors, setErrors] = useState<{ amount?: string; reason?: string; note?: string }>({});
  /** What the open session holds (collected, not expected) and what of it this mission's lines hold, when it could be read. */
  const [held, setHeld] = useState<{ total: number; own: number } | null>(null);
  /** What the open session expects of this mission (null: no line of it). `failed`: the last read did not answer. */
  const [recorded, setRecorded] = useState<{ due: number | null } | "failed" | null>(null);
  /** Bumped to read the session again. */
  const [reads, setReads] = useState(0);
  const due = !waiting && recorded !== null && recorded !== "failed" ? recorded.due : null;
  // The server's figure wins once read: a failure told by another tab may not be known here. The phone's own stands only when no
  // parcel failed.
  const expected = due ?? (partial ? null : (done?.cashMillimes ?? null));

  useEffect(() => {
    if (!partial) return;
    const again = () => setReads((n) => n + 1);
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [partial]);

  useEffect(() => {
    // While an action of the mission waits, the server has not said what is due.
    if (blocked) return;
    let live = true;
    void (async () => {
      try {
        const [open] = await cashPort().sessions(["open"]);
        const session = open === undefined ? null : await cashPort().session(open.id);
        // An open session that cannot be read says nothing about what is due.
        if (open !== undefined && session === null) throw new Error("open session not read");
        if (!live) return;
        const lines = session?.entries.filter((e) => e.missionId === id) ?? [];
        setRecorded({
          due: lines.length === 0 ? null : lines.reduce((sum, e) => sum + e.expectedMillimes, 0),
        });
        // Nothing was due, or the cash was handed over already: there is nothing to ask.
        if (partial && lines.length === 0) return delivery.noCash(id);
        if (session === null) return;
        const own = lines.reduce((sum, e) => sum + e.collectedMillimes, 0);
        // The held total: the ceilings' `held_millimes` of both segments, else the sum of what was collected (not the expected total).
        const total =
          session.ceilings === null
            ? session.entries.reduce((sum, e) => sum + e.collectedMillimes, 0)
            : session.ceilings.b2b.heldMillimes + session.ceilings.b2c.heldMillimes;
        setHeld({ total, own });
      } catch {
        // The held total is not known: the line is left out. A good read stays; `noCash` is never decided on a failed one.
        if (live) setRecorded((was) => (was === null ? "failed" : was));
      }
    })();
    return () => {
      live = false;
    };
    // `delivery` is made again at every change of the queue: only what decides the read is listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, partial, blocked, reads]);

  /** Where the flow goes on. LIV-10: a pickup that still waits on the phone says so, not "recorded". */
  const after = (kind: "pickup" | "delivery") =>
    delivery.items.some((i) => i.kind === "pickup" && i.missionId === id)
      ? { ...afterCash(locale, id, kind), state: { notice: "pickedUpKept" } }
      : afterCash(locale, id, kind, done?.deliveryOffered, done?.failed);

  if (done === null || done.cashMillimes === null || done.cashEntered) {
    // Nothing to enter (a reload keeps the finished delivery, so this is another visit): where the flow goes on.
    if (done === null && duty === null) return null;
    const next = after(done?.kind ?? "delivery");
    return done === null ? (
      <Navigate to={`/${locale}/missions`} replace />
    ) : (
      <Navigate to={next.to} state={next.state} replace />
    );
  }

  if (expected === null) {
    const loading = !waiting && recorded === null;
    return (
      <div className="flex flex-1 flex-col gap-4 bg-surface px-4 py-6">
        <TitleBar focusKey="cash">{t("title")}</TitleBar>
        {loading ? (
          <p role="status" className="text-center text-sm text-muted">
            {tApp("loading")}
          </p>
        ) : (
          <>
            <Alert tone="info" className="text-start">
              {t("partialWaiting")}
            </Alert>
            <BigButton
              onClick={() => {
                setRecorded(null);
                void delivery.retry().then(() => setReads((n) => n + 1));
              }}
            >
              {to("retry")}
            </BigButton>
          </>
        )}
        <BigButton as={Link} to={`/${locale}/missions`} variant="secondary">
          {to("back")}
        </BigButton>
      </div>
    );
  }

  const typed = amount.trim() === "" ? null : parseMillimes(amount, locale);
  const typedMillimes = typed !== null && typed.ok ? typed.millimes : null;
  const projected =
    held === null
      ? null
      : held.total - held.own + (typedMillimes === null ? held.own : typedMillimes);

  function finish(collected: number | null, why?: MissionCashReason, why_note?: string) {
    if (done === null || expected === null) return;
    delivery.queueCash({
      missionId: id,
      trackingCode: done.trackingCode,
      collectedMillimes: collected,
      expectedMillimes: expected,
      ...(why === undefined ? {} : { reason: why }),
      ...(why_note === undefined ? {} : { reasonNote: why_note }),
    });
    const next = after(done.kind);
    void navigate(next.to, { replace: true, state: next.state });
  }

  function submitDifferent(event: FormEvent) {
    event.preventDefault();
    const next: typeof errors = {};
    if (typed === null) next.amount = t("amountMissing");
    else if (!typed.ok || typed.millimes === null) next.amount = t("amountInvalid");
    // The server answers 400 to 0 (a session at 0 could never be handed over): at least 0,001 TND.
    else if (typed.millimes < 1) next.amount = t("amountZero");
    if (reason === "") next.reason = t("reasonMissing");
    if (reason === "other" && note.trim() === "") next.note = t("noteMissing");
    setErrors(next);
    if (Object.keys(next).length > 0 || typedMillimes === null || reason === "") return;
    // The same as the expected amount is the same as "received": no reason is kept.
    if (typedMillimes === expected) return finish(null);
    finish(typedMillimes, reason, reason === "other" ? note.trim() : undefined);
  }

  return (
    <div className="flex flex-1 flex-col gap-4 bg-surface px-4 py-6">
      <TitleBar focusKey="cash">{t("title")}</TitleBar>
      <div className="flex flex-col items-center gap-1 rounded-2xl border border-line bg-orange-light p-4 text-center">
        <p className="text-sm">{t("toCollect")}</p>
        <BigAmount
          millimes={expected}
          className="font-display text-4xl font-bold"
          testId="expected"
        />
      </div>
      {partial || expected < done.cashMillimes ? (
        <p className="-mt-2 text-center text-xs text-muted">{t("partialNote")}</p>
      ) : null}
      <BigButton onClick={() => finish(null)}>{t("asExpected")}</BigButton>
      <div className="flex items-center gap-2 text-xs text-muted" aria-hidden="true">
        <hr className="flex-1 border-line" />
        <span>{t("or")}</span>
        <hr className="flex-1 border-line" />
      </div>
      <form className="flex flex-col gap-4" onSubmit={submitDifferent} noValidate>
        <Field label={t("amountLabel")} error={errors.amount}>
          <Input
            dir="ltr"
            inputMode="decimal"
            autoComplete="off"
            placeholder={t("amountPlaceholder")}
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </Field>
        <Field label={t("reasonLabel")} hint={t("reasonHint")} error={errors.reason}>
          <Select
            value={reason}
            onChange={(event) => setReason(event.target.value as MissionCashReason | "")}
          >
            <option value="">{t("reasonPlaceholder")}</option>
            {MISSION_CASH_REASONS.map((code) => (
              <option key={code} value={code}>
                {t(`reason.${code}`)}
              </option>
            ))}
          </Select>
        </Field>
        {reason === "other" ? (
          <Field label={t("noteLabel")} error={errors.note}>
            <Textarea
              rows={3}
              maxLength={NOTE_MAX}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </Field>
        ) : null}
        {projected === null ? null : (
          <p className="text-center text-xs text-muted">
            {t.rich("newTotal", {
              amount: () => <Ltr>{formatMillimes(projected, locale)}</Ltr>,
            })}
          </p>
        )}
        <BigButton type="submit" variant="secondary">
          {t("submitDifferent")}
        </BigButton>
      </form>
      <p className="text-center text-xs text-muted">
        {t(done.kind === "delivery" ? "recipientSees" : "senderSees")}
      </p>
    </div>
  );
}
