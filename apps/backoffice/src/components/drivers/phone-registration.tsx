"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field, Input } from "@fastgo/ui";
import { formatPhone, normalizePhone } from "@fastgo/domain";
import {
  cancelPhoneRegistration,
  openPhoneRegistration,
  type DriverWriteFailure,
  type RegistrationAnswer,
} from "@/lib/drivers";
import { DateTime } from "../format";
import { useSession } from "../session";

type Refused = Exclude<
  RegistrationAnswer,
  { status: "ok" | "unauthorized" | "activePhone" | "accessClosed" }
>;
type NotStopped = Exclude<DriverWriteFailure["status"], "unauthorized">;

/**
 * DR19 G, LIV-01: lets a driver who has no phone register one. The end of an open registration is the API's (`phone_registration_until`),
 * never worked out here. No code and no PIN is ever shown to staff. The form is in the page: Escape cancels it.
 */
export function PhoneRegistration({
  driverId,
  phone,
  until,
  onDone,
  onActivity,
}: {
  driverId: string;
  phone: string;
  until: string | null;
  onDone: (
    what: "registrationOpened" | "registrationCancelled" | "activePhone" | "accessClosed",
  ) => void;
  onActivity: () => void;
}) {
  const t = useTranslations("backoffice.drivers.detail.devices.register");
  const { client, reload: reloadSession } = useSession();
  const [open, setOpen] = useState(false);
  const [number, setNumber] = useState("");
  const [badNumber, setBadNumber] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  const [busy, setBusy] = useState(false);
  const [notStopped, setNotStopped] = useState<NotStopped | null>(null);
  const sending = useRef(false);
  // Cancel or Escape closes the form: the focus goes back to the button that opened it.
  const refocus = useRef(false);
  const opener = `register-phone-${driverId}`;
  useEffect(() => {
    if (!open && refocus.current) {
      refocus.current = false;
      document.getElementById(opener)?.focus();
    }
  }, [open, opener]);

  const start = () => {
    onActivity();
    setNumber(formatPhone(phone) || phone);
    setBadNumber(false);
    setRefused(null);
    setNotStopped(null);
    setOpen(true);
  };
  const cancel = () => {
    refocus.current = true;
    setOpen(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sending.current) return;
    setRefused(null);
    const clean = normalizePhone(number);
    setBadNumber(clean === null);
    if (clean === null) return;
    sending.current = true;
    setBusy(true);
    const answer = await openPhoneRegistration(client, driverId, clean);
    sending.current = false;
    setBusy(false);
    switch (answer.status) {
      case "ok":
        setOpen(false);
        onDone("registrationOpened");
        return;
      case "activePhone":
      case "accessClosed":
        onDone(answer.status);
        return;
      case "unauthorized":
        reloadSession();
        return;
      default:
        setRefused(answer);
    }
  };

  /** ZB3: closes an open registration. No confirmation: it can be opened again. */
  const stop = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setNotStopped(null);
    onActivity();
    const answer = await cancelPhoneRegistration(client, driverId);
    sending.current = false;
    setBusy(false);
    switch (answer.status) {
      case "ok":
        onDone("registrationCancelled");
        return;
      case "unauthorized":
        reloadSession();
        return;
      default:
        setNotStopped(answer.status);
    }
  };

  const fieldError = badNumber
    ? t("phoneInvalid")
    : refused?.status === "phoneTaken"
      ? t("errors.phoneTaken")
      : refused?.status === "invalid" && refused.fields.includes("phone")
        ? t("phoneRefused")
        : undefined;
  const message =
    refused === null || refused.status === "phoneTaken"
      ? null
      : refused.status === "invalid"
        ? refused.fields.some((f) => f !== "phone")
          ? t("errors.form")
          : null
        : refused.status === "tooMany"
          ? t("errors.tooMany", { minutes: Math.ceil(refused.seconds / 60) })
          : t(`errors.${refused.status}`);

  return (
    <>
      {until ? <p>{t.rich("waiting", { date: () => <DateTime value={until} /> })}</p> : null}
      {open ? (
        <form
          noValidate
          aria-label={t("action")}
          onSubmit={(e) => void submit(e)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !busy) cancel();
          }}
          className="flex flex-col gap-3 border-t border-line pt-3"
        >
          <p className="text-sm">{t("explain")}</p>
          <Field label={t("phone")} required error={fieldError}>
            <Input
              type="tel"
              dir="ltr"
              autoComplete="off"
              autoFocus
              value={number}
              onChange={(e) => {
                setNumber(e.target.value);
                setBadNumber(false);
                setRefused(null);
              }}
            />
          </Field>
          {message ? <Alert tone="error">{message}</Alert> : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" disabled={busy} onClick={cancel}>
              {t("cancel")}
            </Button>
            <Button size="sm" type="submit" disabled={busy} aria-busy={busy}>
              {busy ? t("sending") : t("submit")}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button id={opener} size="sm" variant={until ? "secondary" : "primary"} onClick={start}>
            {until ? t("restart") : t("action")}
          </Button>
          {until ? (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void stop()}>
              {busy ? t("stopping") : t("stop")}
            </Button>
          ) : null}
        </div>
      )}
      {notStopped && !open ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {notStopped === "unsure" ? t("stopUnsure") : t(`errors.${notStopped}`)}
            {notStopped === "busy" || notStopped === "unavailable" || notStopped === "unsure" ? (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void stop()}>
                {t("retry")}
              </Button>
            ) : null}
          </span>
        </Alert>
      ) : null}
    </>
  );
}
