"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Icon } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { fetchAllDrivers } from "@/lib/drivers";
import {
  EMPTY_FORM,
  createBody,
  createVehicle,
  type FieldErrors,
  type VehicleForm,
  type WriteAnswer,
} from "@/lib/vehicles";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { VehicleFields, incompleteDates } from "./vehicle-fields";

type Message = "form" | "forbidden" | "notFound" | "busy" | "unavailable" | "createUnsure";

/**
 * DR19 G, GES-03: a new vehicle. Success opens its page. A refusal is said under its field. `onStale` reads the list again when the dialog
 * closes after an answer that may have changed it.
 */
export function CreateVehicle({ onStale }: { onStale: () => void }) {
  const t = useTranslations("backoffice.fleet");
  const [open, setOpen] = useState(false);
  // The list may no longer be right: it is read again when the dialog closes.
  const stale = useRef(false);
  const [locked, setLocked] = useState(false);
  const close = () => {
    setOpen(false);
    if (stale.current) onStale();
    stale.current = false;
  };
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Icon name="plus" size="sm" />
        {t("add")}
      </Button>
      {open ? (
        <CreateForm
          locked={locked}
          setLocked={setLocked}
          onUnsure={() => {
            stale.current = true;
          }}
          onClose={close}
        />
      ) : null}
    </>
  );
}

/** Mounted while the dialog is open: the drivers are read at that moment, and the fields start empty. */
function CreateForm({
  locked,
  setLocked,
  onUnsure,
  onClose,
}: {
  locked: boolean;
  setLocked: (locked: boolean) => void;
  onUnsure: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.fleet.form");
  const router = useRouter();
  const { client, reload: reloadSession } = useSession();
  const [form, setForm] = useState<VehicleForm>(EMPTY_FORM);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<Message | null>(null);
  const sending = useRef(false);
  const fields = useRef<HTMLDivElement>(null);
  const drivers = useRead((c) => fetchAllDrivers(c), "fleet:drivers");

  const submit = async () => {
    if (sending.current) return;
    setMessage(null);
    const partial = incompleteDates(fields.current!);
    const made = createBody(form);
    if ("errors" in made || Object.keys(partial).length > 0) {
      setErrors({ ...partial, ...("errors" in made ? made.errors : {}) });
      return;
    }
    setErrors({});
    sending.current = true;
    setLocked(true);
    const answer: WriteAnswer = await createVehicle(client, made.body);
    // A success keeps the dialog busy until the vehicle's page replaces this one: nothing can be sent twice.
    if (answer.status === "ok") {
      router.push(`/flotte/${answer.vehicle.id}`);
      return;
    }
    sending.current = false;
    setLocked(false);
    if (answer.status === "unauthorized") return reloadSession();
    if (answer.status === "refused") {
      setErrors(answer.errors);
      if (answer.form) setMessage("form");
      // The list of who has a vehicle was not right.
      if (answer.errors.driver_id) drivers.refresh();
      return;
    }
    if (answer.status === "unsure") onUnsure();
    setMessage(answer.status === "unsure" ? "createUnsure" : answer.status);
  };

  return (
    <Dialog
      open
      onClose={() => {
        setLocked(false);
        onClose();
      }}
      locked={locked}
      title={t("createTitle")}
      actions={
        <>
          <Button type="submit" variant="ghost" disabled={locked}>
            {t("cancel")}
          </Button>
          <Button onClick={() => void submit()} disabled={locked} aria-busy={locked}>
            {locked ? t("sending") : t("submit")}
          </Button>
        </>
      }
    >
      <div ref={fields} className="flex flex-col gap-4">
        <VehicleFields
          form={form}
          errors={errors}
          choice={{
            drivers: drivers.answer?.status === "ok" ? drivers.answer.drivers : null,
            failed: drivers.answer !== null && drivers.answer.status !== "ok",
            retry: drivers.reload,
          }}
          onChange={(next) => {
            setForm((f) => ({ ...f, ...next }));
            setErrors({});
            setMessage(null);
          }}
        />
        {message ? <Alert tone="error">{t(`errors.${message}`)}</Alert> : null}
      </div>
    </Dialog>
  );
}
