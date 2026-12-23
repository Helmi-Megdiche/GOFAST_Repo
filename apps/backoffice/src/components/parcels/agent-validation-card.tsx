"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button, Card, Checkbox, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { agentValidationState, validateDelivery, type ParcelDetail } from "@/lib/parcels";
import { DateTime } from "../format";
import { useSession } from "../session";
import { ActionDialog, type ParcelOutcome } from "./shared";

/**
 * LIV-07 R401 (T15): a driver waits for an agent to validate the delivery by phone. No phone number here: a full number is shown on the
 * order only. The validation moves no parcel; the driver then takes the signature and the photo.
 */
export function AgentValidationCard({
  parcel,
  mayValidate,
  onDone,
  onUnavailable,
}: {
  parcel: ParcelDetail;
  mayValidate: boolean;
  onDone: (outcome: ParcelOutcome) => void;
  onUnavailable: () => void;
}) {
  const t = useTranslations("backoffice.parcels.agentValidation");
  // The request as it was when the dialog opened, so the answer is about what the person saw (RV-25).
  const [asked, setAsked] = useState<string | null>(null);
  const request = parcel.agent_validation;
  const state = agentValidationState(parcel);
  if (!request) return null;
  const by = request.validated_by_name;
  const time = () => <DateTime value={request.requested_at} style="time" />;
  return (
    <Card as="section" aria-labelledby="parcel-validation" className="flex flex-col gap-3">
      <h2 id="parcel-validation" className="text-h4">
        {t("title")}
      </h2>
      {state === "waiting" ? (
        <>
          <p className="text-sm font-semibold">
            {request.driver_name
              ? t.rich("asked", { name: () => <bdi>{request.driver_name}</bdi>, time })
              : t.rich("askedNoName", { time })}
          </p>
          <p className="text-sm">{t("instruction")}</p>
          <Link
            href={`/commandes/${parcel.order_id}`}
            className="self-start text-sm font-semibold text-orange-dark underline"
          >
            {t("orderLink")}
          </Link>
          {mayValidate ? (
            <Button className="self-start" onClick={() => setAsked(request.request_id)}>
              {t("validate")}
            </Button>
          ) : null}
        </>
      ) : null}
      {request.validated_at ? (
        <p className="text-sm font-semibold">
          {by
            ? t.rich("validatedBy", {
                name: () => <bdi>{by}</bdi>,
                time: () => <DateTime value={request.validated_at!} style="time" />,
              })
            : t.rich("validated", {
                time: () => <DateTime value={request.validated_at!} style="time" />,
              })}
        </p>
      ) : null}
      {state === "validated" ? <p className="text-sm">{t("awaitingProof")}</p> : null}
      {state === "used" ? <p className="text-sm">{t("used")}</p> : null}
      {state === "over" || state === "lapsed" ? (
        <p className="text-sm text-muted">{t("over")}</p>
      ) : null}
      {asked ? (
        <ValidateDialog
          parcel={parcel}
          requestId={asked}
          onClose={() => setAsked(null)}
          onDone={onDone}
          onUnavailable={onUnavailable}
        />
      ) : null}
    </Card>
  );
}

function ValidateDialog({
  parcel,
  requestId,
  onClose,
  onDone,
  onUnavailable,
}: {
  parcel: ParcelDetail;
  requestId: string;
  onClose: () => void;
  onDone: (outcome: ParcelOutcome) => void;
  onUnavailable: () => void;
}) {
  const t = useTranslations("backoffice.parcels.agentValidation");
  const { client } = useSession();
  const [called, setCalled] = useState(false);
  const [tried, setTried] = useState(false);
  return (
    <ActionDialog
      title={t.rich("dialogTitle", { code: () => <Ltr mono>{parcel.barcode}</Ltr> })}
      submit={t("submit")}
      done="agentValidated"
      ready={() => {
        setTried(true);
        return called;
      }}
      run={() => validateDelivery(client, parcel.parcel_id, requestId)}
      onClose={onClose}
      onDone={onDone}
      onUnavailable={onUnavailable}
    >
      <Checkbox
        id="validation-called"
        label={t("called")}
        required
        checked={called}
        error={tried && !called ? t("calledRequired") : undefined}
        onChange={(e) => setCalled(e.target.checked)}
      />
    </ActionDialog>
  );
}
