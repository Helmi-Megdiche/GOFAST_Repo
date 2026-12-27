"use client";

import { useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Card,
  Field,
  Input,
  KeyValue,
  Ltr,
  RadioCard,
  Textarea,
  Timeline,
  TimelineItem,
} from "@fastgo/ui";
import { formatKg, isBackofficeRole, type ParcelStatus } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import { returnReason, retryParcel } from "@/lib/incidents";
import { canOpen } from "@/lib/nav";
import {
  declareLoss,
  explainKey,
  foundParcel,
  handBackParcel,
  nextLabel,
  openDeclaration,
  receiveParcel,
  validateLoss,
  weighParcel,
  type ActionAnswer,
  type ParcelActions,
  priceRefusal,
  type ParcelDetail,
  type ReturnFault,
} from "@/lib/parcels";
import { parseWeightG } from "@/lib/phone-order";
import { DateTime, Money } from "../format";
import { useRole } from "../orders/order-actions";
import { ReturnDialog } from "../incidents/deliveries-tab";
import { useSession } from "../session";
import { NEXT_TONES, ReturnFee } from "./parcels-screen";
import { WeightPriceState } from "./weight-price";
import {
  ActionDialog,
  RemoveOfferDialog,
  outcomeOf,
  useSend,
  type OfferKeys,
  type ParcelOutcome,
} from "./shared";

// The cards of the parcel page. A dialog keeps the parcel as it was when it opened, so `from` is the state the person saw (RV-25).

type Done = (outcome: ParcelOutcome) => void;
type Step = "retry" | "return" | "handBack" | "removeOffer";

export function NextActionCard({
  parcel,
  actions,
  mayOpenClaim,
  keys,
  onDone,
}: {
  parcel: ParcelDetail;
  actions: ParcelActions;
  mayOpenClaim: boolean;
  keys: OfferKeys;
  onDone: Done;
}) {
  const t = useTranslations("backoffice.parcels");
  const { client } = useSession();
  const [open, setOpen] = useState<{ step: Step; parcel: ParcelDetail } | null>(null);
  const next = parcel.next_action;
  const mission = parcel.delivery_mission;
  const start = (step: Step) => setOpen({ step, parcel });
  const close = () => setOpen(null);
  return (
    <Card as="section" aria-labelledby="parcel-next" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="parcel-next" className="text-h4">
          {t("action.title")}
        </h2>
        {next === "decideReturn" && priceRefusal(parcel) === null ? (
          <Badge tone="danger">{t("action.proposed")}</Badge>
        ) : next ? (
          <Badge tone={NEXT_TONES[next]}>{t(`next.${nextLabel(parcel)!}`)}</Badge>
        ) : null}
      </div>
      <p className="text-sm">{t(`action.explain.${explainKey(parcel)}`)}</p>
      {parcel.recover_from ? <RecoverFrom from={parcel.recover_from} /> : null}
      {next === "decideReturn" || next === "handBack" ? (
        <p className="text-sm font-semibold">
          <ReturnFee millimes={parcel.return_fee_millimes} />
        </p>
      ) : null}
      {mission ? (
        <p className="text-sm text-muted">
          {mission.status !== "proposed"
            ? mission.driver_name
              ? t.rich("action.assigned", { name: () => <bdi>{mission.driver_name}</bdi> })
              : null
            : mission.driver_name
              ? t.rich("action.offer", { name: () => <bdi>{mission.driver_name}</bdi> })
              : t("action.offerNoName")}
        </p>
      ) : null}
      {parcel.claim_ref && mayOpenClaim ? (
        <p className="text-sm">
          <Link
            href={`/reclamations/${parcel.claim_ref}`}
            className="font-semibold text-orange-dark underline"
          >
            {t.rich("action.claim", { code: () => <Ltr mono>{parcel.claim_ref}</Ltr> })}
          </Link>
        </p>
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        {actions.receive ? (
          <DirectAction
            label={parcel.recover_from ? t("action.arrived") : t("action.receive")}
            done={parcel.recover_from ? "recovered" : "received"}
            run={() => receiveParcel(client, parcel.parcel_id, parcel.status)}
            onDone={onDone}
          />
        ) : null}
        {actions.found ? (
          <DirectAction
            label={t("action.found")}
            done="found"
            run={() => foundParcel(client, parcel.parcel_id)}
            onDone={onDone}
          />
        ) : null}
        {actions.retry ? <Button onClick={() => start("retry")}>{t("action.retry")}</Button> : null}
        {actions.returnIt ? (
          <Button
            variant={next === "decideReturn" ? "primary" : "secondary"}
            onClick={() => start("return")}
          >
            {t("action.return")}
          </Button>
        ) : null}
        {actions.handBack ? (
          <Button onClick={() => start("handBack")}>{t("action.handBack")}</Button>
        ) : null}
        {actions.removeOffer ? (
          <Button variant="secondary" onClick={() => start("removeOffer")}>
            {t("action.removeOffer")}
          </Button>
        ) : null}
      </div>
      {open?.step === "retry" ? (
        <RetryStep parcel={open.parcel} onClose={close} onDone={onDone} />
      ) : null}
      {open?.step === "return" ? (
        <ReturnDialog
          parcel={open.parcel}
          from={open.parcel.status}
          note={<ReturnFee millimes={open.parcel.return_fee_millimes} />}
          onClose={close}
          onDone={onDone}
        />
      ) : null}
      {open?.step === "handBack" ? (
        <HandBackDialog parcel={open.parcel} onClose={close} onDone={onDone} />
      ) : null}
      {open?.step === "removeOffer" && open.parcel.delivery_mission ? (
        <RemoveOfferDialog
          missionId={open.parcel.delivery_mission.mission_id}
          trackingNumber={open.parcel.tracking_number}
          keys={keys}
          onClose={close}
          onDone={onDone}
        />
      ) : null}
    </Card>
  );
}

/** A step with nothing to confirm: one request per click; a lost or busy answer says so, and the same button tries again. */
function DirectAction({
  label,
  done,
  run,
  onDone,
}: {
  label: string;
  done: ParcelOutcome;
  run: () => Promise<ActionAnswer>;
  onDone: Done;
}) {
  const t = useTranslations("backoffice.parcels.action");
  const send = useSend(run);
  const click = async () => {
    const answer = await send.start();
    if (answer) onDone(outcomeOf(answer, done));
  };
  return (
    <Button onClick={click} disabled={send.busy} aria-busy={send.busy}>
      {send.busy ? t("busy") : label}
    </Button>
  );
}

/** The new try, with the words and the route of A09. */
function RetryStep({
  parcel,
  onClose,
  onDone,
}: {
  parcel: ParcelDetail;
  onClose: () => void;
  onDone: Done;
}) {
  const t = useTranslations("backoffice.incidents.deliveries.retryDialog");
  const { client } = useSession();
  return (
    <ActionDialog
      title={t.rich("title", { code: () => <Ltr mono>{parcel.barcode}</Ltr> })}
      submit={t("submit")}
      done="retried"
      run={() => retryParcel(client, parcel.parcel_id)}
      onClose={onClose}
      onDone={onDone}
    >
      <p>{t("text")}</p>
    </ActionDialog>
  );
}

function HandBackDialog({
  parcel,
  onClose,
  onDone,
}: {
  parcel: ParcelDetail;
  onClose: () => void;
  onDone: Done;
}) {
  const t = useTranslations("backoffice.parcels.handBack");
  const { client } = useSession();
  const [fault, setFault] = useState<ReturnFault>("none");
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const missing = fault === "gofast" && returnReason(reason) === null;
  const fee = parcel.return_fee_millimes;
  return (
    <ActionDialog
      title={t.rich("title", { code: () => <Ltr mono>{parcel.barcode}</Ltr> })}
      submit={t("submit")}
      done="handedBack"
      ready={() => {
        setTried(true);
        return !missing;
      }}
      run={() => handBackParcel(client, parcel.parcel_id, fault, reason)}
      onClose={onClose}
      onDone={onDone}
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 font-semibold text-ink">{t("legend")}</legend>
        {(["none", "gofast"] as const).map((value) => (
          <RadioCard
            key={value}
            name="fault"
            value={value}
            checked={fault === value}
            onChange={() => setFault(value)}
            title={t(value)}
          />
        ))}
      </fieldset>
      <p className="mt-3 font-semibold text-ink" aria-live="polite">
        {fault === "gofast"
          ? t("free")
          : fee > 0
            ? t.rich("charged", { amount: () => <Money millimes={fee} /> })
            : t("nothing")}
      </p>
      {fault === "gofast" ? (
        <div className="mt-3">
          <Field
            label={t("reason")}
            hint={t("reasonHint")}
            error={tried && missing ? t("required") : undefined}
            required
          >
            <Textarea value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </div>
      ) : null}
    </ActionDialog>
  );
}

/** R208: the declared and the measured weight, the warning above the tolerance, and the weighing (DR10). */
export function WeightCard({
  parcel,
  editable,
  onDone,
}: {
  parcel: ParcelDetail;
  editable: boolean;
  onDone: Done;
}) {
  const t = useTranslations("backoffice.parcels.weight");
  const action = useTranslations("backoffice.parcels");
  const locale = useLocale();
  const { client } = useSession();
  const [text, setText] = useState("");
  const [tried, setTried] = useState(false);
  const grams = parseWeightG(text);
  const send = useSend(() =>
    weighParcel(client, parcel.parcel_id, parcel.status, parseWeightG(text) ?? 0),
  );
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (grams === null) return;
    const answer = await send.start();
    if (!answer || answer.status === "unavailable") return;
    if (answer.status === "ok") {
      setText("");
      setTried(false);
    }
    onDone(outcomeOf(answer, "weighed"));
  };
  const kg = (value: number) =>
    t.rich("kg", { weight: formatKg(value, locale), n: (chunks) => <Ltr>{chunks}</Ltr> });
  return (
    <Card as="section" aria-labelledby="parcel-weight" className="flex flex-col gap-3">
      <h2 id="parcel-weight" className="text-h4">
        {t("title")}
      </h2>
      <KeyValue
        items={[
          { term: t("declared"), value: kg(parcel.weight_declared_g) },
          {
            term: t("measured"),
            value:
              parcel.weight_measured_g === null ? t("notMeasured") : kg(parcel.weight_measured_g),
          },
        ]}
      />
      {/* While a price is open, the block below says it: one warning, not two. */}
      {parcel.weight_over_tolerance &&
      (!parcel.weight_price || parcel.weight_price.status === "accepted") ? (
        <Alert tone="warning">{t(parcel.weight_price ? "gapAccepted" : "gap")}</Alert>
      ) : null}
      {parcel.weight_price ? (
        <WeightPriceState price={parcel.weight_price} refusal={priceRefusal(parcel)} />
      ) : null}
      {editable ? (
        <form onSubmit={submit} noValidate className="flex flex-col gap-2">
          <Field
            label={t("field")}
            hint={t("hint")}
            error={tried && grams === null ? t("invalid") : undefined}
          >
            <Input
              dir="ltr"
              inputMode="decimal"
              autoComplete="off"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
          <p className="text-sm text-muted">{t("merchantNote")}</p>
          <Button
            type="submit"
            variant="secondary"
            className="self-start"
            disabled={send.busy}
            aria-busy={send.busy}
          >
            {send.busy ? action("action.busy") : t("submit")}
          </Button>
          {send.unavailable ? <Alert tone="error">{action("unavailable")}</Alert> : null}
        </form>
      ) : null}
    </Card>
  );
}

/** DR11: the loss, declared by one person and validated by another. Shown when there is something to see or to do. */
export function LossCard({
  parcel,
  actions,
  onDone,
}: {
  parcel: ParcelDetail;
  actions: ParcelActions;
  onDone: Done;
}) {
  const t = useTranslations("backoffice.parcels.loss");
  const { client } = useSession();
  const [step, setStep] = useState<{ kind: "declare" | "validate"; parcel: ParcelDetail } | null>(
    null,
  );
  const [reason, setReason] = useState("");
  const [tried, setTried] = useState(false);
  const declaration = openDeclaration(parcel);
  if (!declaration && !actions.declareLoss) return null;
  const close = () => setStep(null);
  const code = { code: () => <Ltr mono>{parcel.barcode}</Ltr> };
  const missing = returnReason(reason) === null;
  return (
    <Card as="section" aria-labelledby="parcel-loss" className="flex flex-col gap-3">
      <h2 id="parcel-loss" className="text-h4">
        {t("title")}
      </h2>
      {declaration ? (
        <>
          <p className="text-sm font-semibold">{t("open")}</p>
          <p className="text-sm break-words">{t("reason", { reason: declaration.reason })}</p>
          <p className="text-xs text-muted">
            {t.rich("since", { date: () => <DateTime value={declaration.declared_at} /> })}
          </p>
          {actions.validate === "sameActor" ? <Alert tone="info">{t("sameActor")}</Alert> : null}
        </>
      ) : (
        <p className="text-sm text-muted">{t("text")}</p>
      )}
      {actions.validate === "allowed" ? (
        <Button
          variant="danger"
          className="self-start"
          onClick={() => setStep({ kind: "validate", parcel })}
        >
          {t("validate")}
        </Button>
      ) : null}
      {actions.declareLoss ? (
        <Button
          variant="secondary"
          className="self-start"
          onClick={() => {
            setReason("");
            setTried(false);
            setStep({ kind: "declare", parcel });
          }}
        >
          {t("declare")}
        </Button>
      ) : null}
      {step?.kind === "declare" ? (
        <ActionDialog
          title={t.rich("declareTitle", code)}
          submit={t("declareSubmit")}
          variant="danger"
          done="lossDeclared"
          ready={() => {
            setTried(true);
            return !missing;
          }}
          run={() => declareLoss(client, step.parcel.parcel_id, step.parcel.status, reason)}
          onClose={close}
          onDone={onDone}
        >
          <p>{t("declareText")}</p>
          <div className="mt-3">
            <Field
              label={t("declareReason")}
              hint={t("declareHint")}
              error={tried && missing ? t("declareRequired") : undefined}
              required
            >
              <Textarea
                value={reason}
                maxLength={500}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
          </div>
        </ActionDialog>
      ) : null}
      {step?.kind === "validate" && declaration ? (
        <ActionDialog
          title={t.rich("validateTitle", code)}
          submit={t("validate")}
          variant="danger"
          done="lossValidated"
          run={() => validateLoss(client, declaration.id, step.parcel.status)}
          onClose={close}
          onDone={onDone}
        >
          <p>{t("validateText")}</p>
        </ActionDialog>
      ) : null}
    </Card>
  );
}

/** Every change of state, newest first: what, who, when and why. */
export function MovesCard({ moves }: { moves: ParcelDetail["moves"] }) {
  const t = useTranslations("backoffice.parcels.moves");
  const note = useTranslations("backoffice.parcels.detail");
  const status = useTranslations("parcels.status");
  const reasons = useTranslations("parcels.failure");
  const roles = useTranslations("backoffice.roles");
  const who = (move: ParcelDetail["moves"][number]) => {
    if (move.actor_name) return <bdi>{move.actor_name}</bdi>;
    const role = move.actor_role;
    if (role === null) return t("system");
    if (role === "driver") return t("driver");
    if (isBackofficeRole(role)) return roles(role);
    return role === "individual" || role === "merchant" ? t("client") : t("staff");
  };
  const newest = [...moves].reverse();
  return (
    <Card as="section" aria-labelledby="parcel-moves" className="flex flex-col gap-3">
      <h2 id="parcel-moves" className="text-h4">
        {t("title")}
      </h2>
      {newest.length === 0 ? <p className="text-muted">{t("empty")}</p> : null}
      <Timeline>
        {newest.map((move, index) => (
          <TimelineItem key={index} state={index === 0 ? "current" : "done"}>
            <p className="font-semibold">{status(move.to as ParcelStatus)}</p>
            <p className="text-xs text-muted">
              <DateTime value={move.at} />
              {" · "}
              {t.rich("by", { who: () => who(move) })}
            </p>
            {move.reason_code && reasons.has(move.reason_code as never) ? (
              <p className="text-xs">{reasons(move.reason_code as never)}</p>
            ) : null}
            {move.reason_note ? (
              <p className="text-xs break-words text-muted">
                {move.reason_note === "recipientNoAnswer"
                  ? note("noteRecipientNoAnswer")
                  : t("note", { note: move.reason_note })}
              </p>
            ) : null}
          </TimelineItem>
        ))}
      </Timeline>
    </Card>
  );
}

/** WA5: the driver who disappeared with it, with a link to their page for the roles that can open it. */
function RecoverFrom({ from }: { from: NonNullable<ParcelDetail["recover_from"]> }) {
  const t = useTranslations("backoffice.parcels.action");
  const role = useRole();
  const text = t.rich("recoverFrom", { name: () => <bdi>{from.name}</bdi> });
  return (
    <p className="text-sm font-semibold">
      {role !== null && canOpen(role, "livreurs") ? (
        <Link href={`/livreurs/${from.driver_id}`} className="text-orange-dark underline">
          {text}
        </Link>
      ) : (
        text
      )}
    </p>
  );
}
