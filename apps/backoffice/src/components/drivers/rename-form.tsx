"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Field, Input } from "@fastgo/ui";
import { renameDriver, type RenameAnswer } from "@/lib/drivers";
import { useSession } from "../session";

type Refused = Exclude<RenameAnswer["status"], "ok" | "unauthorized" | "accessClosed" | "invalid">;

/** ZB3, BO-11, DR19 G: corrects the name of a driver. The form is in the page: Escape cancels it. */
export function RenameForm({
  driverId,
  name,
  onDone,
  onActivity,
}: {
  driverId: string;
  name: string;
  onDone: (what: "renamed" | "accessClosed") => void;
  onActivity: () => void;
}) {
  const t = useTranslations("backoffice.drivers.detail.rename");
  const { client, reload: reloadSession } = useSession();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const refocus = useRef(false);
  const opener = `rename-${driverId}`;
  useEffect(() => {
    if (!open && refocus.current) {
      refocus.current = false;
      document.getElementById(opener)?.focus();
    }
  }, [open, opener]);
  const cancel = () => {
    refocus.current = true;
    setOpen(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sending.current) return;
    setRefused(null);
    const clean = value.trim();
    const wrong = clean.length < 1 || clean.length > 120;
    setInvalid(wrong);
    if (wrong) return;
    sending.current = true;
    setBusy(true);
    const answer = await renameDriver(client, driverId, clean);
    sending.current = false;
    setBusy(false);
    switch (answer.status) {
      case "ok":
        setOpen(false);
        onDone("renamed");
        return;
      case "accessClosed":
        onDone("accessClosed");
        return;
      case "unauthorized":
        reloadSession();
        return;
      case "invalid":
        setInvalid(true);
        return;
      default:
        setRefused(answer.status);
    }
  };

  return open ? (
    <form
      noValidate
      aria-label={t("action")}
      onSubmit={(e) => void submit(e)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) cancel();
      }}
      className="flex flex-col gap-3 border-t border-line pt-3"
    >
      <Field label={t("label")} required error={invalid ? t("invalid") : undefined}>
        <Input
          autoComplete="off"
          autoFocus
          maxLength={120}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setInvalid(false);
            setRefused(null);
          }}
        />
      </Field>
      {refused ? <Alert tone="error">{t(`errors.${refused}`)}</Alert> : null}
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
    <Button
      id={opener}
      size="sm"
      variant="secondary"
      className="self-start"
      onClick={() => {
        onActivity();
        setValue(name);
        setInvalid(false);
        setRefused(null);
        setOpen(true);
      }}
    >
      {t("action")}
    </Button>
  );
}
