"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card } from "@fastgo/ui";
import { PhoneRegistration } from "./phone-registration";
import { fetchDevices, revokeDevice, type Device } from "@/lib/drivers";
import { sameId } from "@/lib/live";
import { DateTime } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";

type Outcome = {
  id: string;
  kind: "forbidden" | "busy" | "unavailable" | "unsure" | "gone";
} | null;

/**
 * DR20: the phones of a driver, for Logistique and Admin (GET /v1/devices?driver_id=). With no phone, the registration of one (DR19).
 * "Revoke" asks for a confirmation that says what happens: the phone can no longer sign in and the driver goes off duty (Helmi, 14 Dec 2026).
 * The confirmation is in the page, not a dialog, so Escape cancels it and nothing can close it while the call runs.
 */
export function DevicesCard({
  driverId,
  phone,
  registrationUntil,
  onRegistration,
  onRevoked,
  onActivity,
}: {
  driverId: string;
  phone: string;
  registrationUntil: string | null;
  /** A registration was opened, cancelled or refused: the screen reads the driver again. */
  onRegistration: (
    what: "registrationOpened" | "registrationCancelled" | "activePhone" | "accessClosed",
  ) => void;
  onRevoked: () => void;
  /** Any new action clears the notice of the previous one. */
  onActivity: () => void;
}) {
  const t = useTranslations("backoffice.drivers.detail.devices");
  const { client, reload: reloadSession } = useSession();
  // Live (LIVE2): going on or off duty (a revoke does) reads the phones again, quietly.
  const { answer, reload } = useRead(
    (c) => fetchDevices(c, driverId),
    `devices:${driverId}`,
    ["driver.position"],
    (_name, data) => sameId(data.driver_id, driverId),
  );
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const sending = useRef(false);
  // The row that held the revoked phone is gone: the notice takes the focus so it is not lost and a screen reader says it.
  const goneRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (outcome?.kind === "gone") goneRef.current?.focus();
  }, [outcome]);

  const revoke = async (id: string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setOutcome(null);
    onActivity();
    const result = await revokeDevice(client, id);
    sending.current = false;
    setBusy(false);
    switch (result.status) {
      case "ok":
        setConfirming(null);
        onRevoked();
        return;
      case "unauthorized":
        reloadSession();
        return;
      case "notFound":
        setConfirming(null);
        setOutcome({ id, kind: "gone" });
        reload();
        return;
      case "forbidden":
      case "busy":
      case "unavailable":
      case "unsure":
        setOutcome({ id, kind: result.status });
        return;
      default:
        setOutcome({ id, kind: "unavailable" });
    }
  };

  return (
    <Card as="section" aria-labelledby="devices-title" className="flex flex-col gap-3">
      <h2 id="devices-title" className="text-h4">
        {t("title")}
      </h2>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("loadError")} retry={t("errors.retry")} onRetry={reload} />
      ) : answer.devices.length === 0 ? (
        <>
          <p className="text-muted">{t("none")}</p>
          <PhoneRegistration
            driverId={driverId}
            phone={phone}
            until={registrationUntil}
            onDone={onRegistration}
            onActivity={onActivity}
          />
        </>
      ) : (
        <ul className="flex flex-col gap-3">
          {answer.devices.map((device) => (
            <DeviceRow
              key={device.id}
              device={device}
              confirming={confirming === device.id}
              busy={busy}
              outcome={outcome?.id === device.id ? outcome.kind : null}
              onAsk={() => {
                setOutcome(null);
                onActivity();
                setConfirming(device.id);
              }}
              onCancel={() => setConfirming(null)}
              onConfirm={() => void revoke(device.id)}
            />
          ))}
        </ul>
      )}
      {outcome?.kind === "gone" ? (
        <div ref={goneRef} tabIndex={-1}>
          <Alert tone="info">{t("errors.gone")}</Alert>
        </div>
      ) : null}
    </Card>
  );
}

function DeviceRow({
  device,
  confirming,
  busy,
  outcome,
  onAsk,
  onCancel,
  onConfirm,
}: {
  device: Device;
  confirming: boolean;
  busy: boolean;
  outcome: Exclude<Outcome, null>["kind"] | null;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations("backoffice.drivers.detail.devices");
  // Cancel or Escape closes the confirmation: the focus goes back to the button that opened it, not to the page.
  const refocus = useRef(false);
  useEffect(() => {
    if (!confirming && refocus.current) {
      refocus.current = false;
      document.getElementById(`revoke-${device.id}`)?.focus();
    }
  }, [confirming, device.id]);
  const cancel = () => {
    refocus.current = true;
    onCancel();
  };
  return (
    <li className="flex flex-col gap-2 border-b border-line pb-3 last:border-b-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{device.label ?? t("unnamed")}</p>
          <p className="text-2xs text-muted">
            {t.rich("enrolled", { date: () => <DateTime value={device.enrolled_at} /> })}
          </p>
          <p className="text-2xs text-muted">
            {device.last_seen_at
              ? t.rich("lastSeen", { date: () => <DateTime value={device.last_seen_at!} /> })
              : t("neverSeen")}
          </p>
        </div>
        {confirming ? null : (
          <Button id={`revoke-${device.id}`} size="sm" variant="danger" onClick={onAsk}>
            {t("revoke")}
          </Button>
        )}
      </div>
      {confirming ? (
        <div
          role="group"
          aria-labelledby={`confirm-${device.id}`}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !busy) cancel();
          }}
          className="flex flex-col gap-3 rounded-lg bg-warning-light p-3 text-sm text-alert-warning"
        >
          <p id={`confirm-${device.id}`} className="font-semibold">
            {t("confirmTitle")}
          </p>
          <p>{t("confirmText")}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" autoFocus variant="secondary" disabled={busy} onClick={cancel}>
              {t("cancel")}
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={onConfirm}>
              {busy ? t("revoking") : t("confirm")}
            </Button>
          </div>
        </div>
      ) : null}
      {outcome && outcome !== "gone" ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {t(`errors.${outcome}`)}
            {outcome === "busy" || outcome === "unavailable" || outcome === "unsure" ? (
              <Button size="sm" variant="secondary" disabled={busy} onClick={onConfirm}>
                {t("errors.retry")}
              </Button>
            ) : null}
          </span>
        </Alert>
      ) : null}
    </li>
  );
}
