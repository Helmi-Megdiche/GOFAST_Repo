"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, KeyValue, Ltr, PageHeader } from "@fastgo/ui";
import { readableKinds, rightOf, type BackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import { fetchAllDrivers } from "@/lib/drivers";
import {
  VEHICLE_PAPERS,
  changeBody,
  fetchVehicle,
  formFromVehicle,
  paperLevel,
  updateVehicle,
  type FieldErrors,
  type Vehicle,
  type VehicleChange,
  type VehicleForm,
} from "@/lib/vehicles";
import { ConfirmDialog } from "../confirm-dialog";
import { DateOnly, Name } from "../format";
import { LINK, useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { readsFleet } from "@/lib/fleet-view";
import { VehiclePaperBadge } from "./paper-badge";
import { VehicleCards } from "./vehicle-cards";
import { VehicleFields, incompleteDates } from "./vehicle-fields";

/** What a write left to say after the screen has read the vehicle again. */
type Notice = "saved" | "retiredNotice" | "reinstatedNotice" | null;

/**
 * A27, one vehicle (GES-03, R302, DR19): its papers and their state, its driver, and for Logistique and Admin the edit form and taking it
 * out of service. Management and operations read only; the API checks again on every call.
 */
export function VehicleScreen({ id }: { id: string }) {
  const role = useRole();
  // The accountant opens the fleet page for the expenses only: no vehicle is asked for them.
  return role && readsFleet(role) ? <OneVehicle id={id} role={role} /> : <ForbiddenPage />;
}

function OneVehicle({ id, role }: { id: string; role: BackofficeRole }) {
  const t = useTranslations("backoffice.fleet.detail");
  const fleet = useTranslations("backoffice.fleet");
  const { answer, reload, refresh } = useRead((client) => fetchVehicle(client, id), id);
  // The notice outlives the re-read that follows a write: the screen is unmounted while it reads again.
  const [notice, setNotice] = useState<Notice>(null);

  return (
    <>
      <Link href="/flotte" className="text-sm font-semibold text-orange-dark">
        {t("back")}
      </Link>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status === "forbidden" ? (
        <ForbiddenPage />
      ) : answer.status === "notFound" ? (
        <>
          <PageHeader title={t("notFound.title")} />
          <Card>
            <p className="text-muted">{t("notFound.text")}</p>
          </Card>
        </>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={fleet("retry")} onRetry={reload} />
      ) : (
        <Found
          vehicle={answer.item}
          canEdit={rightOf(role, "DR19") === "G"}
          documents={readableKinds(role).includes("vehicle_document")}
          onRecords={refresh}
          notice={notice}
          onChanged={(what) => {
            setNotice(what);
            if (what !== null) reload();
          }}
        />
      )}
    </>
  );
}

function Found({
  vehicle,
  canEdit,
  documents,
  notice,
  onChanged,
  onRecords,
}: {
  vehicle: Vehicle;
  canEdit: boolean;
  documents: boolean;
  notice: Notice;
  onChanged: (what: Notice) => void;
  /** A reading was typed or removed: the vehicle (its mileage) is read again, the page stays. */
  onRecords: () => void;
}) {
  const t = useTranslations("backoffice.fleet");
  const kinds = useTranslations("backoffice.drivers.vehicles");
  // After a write the page reads again; the notice takes the focus so a screen reader says it.
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);
  const title = vehicle.name ?? (vehicle.kind ? kinds(vehicle.kind) : t("unnamed"));
  const notSet = t("detail.notSet");

  return (
    <>
      <PageHeader
        title={title}
        className="[&_h1]:[unicode-bidi:plaintext]"
        actions={
          <Badge tone={vehicle.in_service ? "success" : "neutral"}>
            {vehicle.in_service ? t("detail.inService") : t("detail.retired")}
          </Badge>
        }
      />
      {notice ? (
        <div ref={noticeRef} tabIndex={-1}>
          <Alert tone="success">{t(`detail.${notice}`)}</Alert>
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card as="section" aria-labelledby="papers-title" className="flex flex-col gap-3">
          <h2 id="papers-title" className="text-h4">
            {t("detail.papersTitle")}
          </h2>
          <ul className="flex flex-col divide-y divide-row-line">
            {VEHICLE_PAPERS.map((paper) => {
              const until = vehicle[`${paper}_until`];
              return (
                <li
                  key={paper}
                  data-paper={paper}
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-3 first:pt-0"
                >
                  <span className="flex flex-col">
                    <span className="text-sm font-medium">{t(`columns.${paper}`)}</span>
                    <span className="text-2xs text-muted">
                      {until
                        ? t.rich("detail.until", { date: () => <DateOnly value={until} /> })
                        : t("detail.noDate")}
                    </span>
                  </span>
                  <span className="ms-auto">
                    <VehiclePaperBadge paper={paper} level={paperLevel(vehicle, paper)} />
                  </span>
                </li>
              );
            })}
          </ul>
          {documents ? (
            <Link href={`/documents?vue=vehicules&vehicule=${vehicle.id}`} className={LINK}>
              {t("detail.documents")}
            </Link>
          ) : null}
        </Card>

        <Card as="section" aria-labelledby="identity-title" className="flex flex-col gap-3">
          <h2 id="identity-title" className="text-h4">
            {t("detail.identityTitle")}
          </h2>
          <KeyValue
            items={[
              {
                term: t("detail.name"),
                value: vehicle.name ? <Name>{vehicle.name}</Name> : notSet,
              },
              { term: t("detail.kind"), value: vehicle.kind ? kinds(vehicle.kind) : notSet },
              {
                term: t("detail.plate"),
                value: vehicle.plate ? <Ltr mono>{vehicle.plate}</Ltr> : t("plateMissing"),
              },
              {
                term: t("detail.driver"),
                value: vehicle.driver ? (
                  <Link href={`/livreurs/${vehicle.driver.id}`} className={LINK}>
                    <Name>{vehicle.driver.name}</Name>
                  </Link>
                ) : (
                  t("detail.noDriver")
                ),
              },
            ]}
          />
        </Card>
      </div>

      <VehicleCards vehicle={vehicle} writes={canEdit} onChanged={onRecords} />

      {canEdit ? (
        <>
          <EditForm
            vehicle={vehicle}
            onSaved={() => onChanged("saved")}
            onActivity={() => onChanged(null)}
          />
          <ServiceCard
            vehicle={vehicle}
            onDone={(what) => onChanged(what)}
            onActivity={() => onChanged(null)}
          />
        </>
      ) : null}
    </>
  );
}

type Outcome =
  "noChange" | "form" | "forbidden" | "notFound" | "busy" | "unavailable" | "unsure" | null;

/** DR19 G: PATCH sends only what changed; a refusal is said under its field. Replay is by state: sending again is safe. */
function EditForm({
  vehicle,
  onSaved,
  onActivity,
}: {
  vehicle: Vehicle;
  onSaved: () => void;
  onActivity: () => void;
}) {
  const t = useTranslations("backoffice.fleet.form");
  const { client, reload: reloadSession } = useSession();
  // Only the fields the person touched. The vehicle can be read again under the form: the others follow it and are never sent.
  const [edits, setEdits] = useState<Partial<VehicleForm>>({});
  const form: VehicleForm = { ...formFromVehicle(vehicle), ...edits };
  // The fields of the saves whose answer never came.
  const unsure = useRef(new Set<string>());
  const [errors, setErrors] = useState<FieldErrors>({});
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const fields = useRef<HTMLDivElement>(null);
  const drivers = useRead((c) => fetchAllDrivers(c), "fleet:drivers");

  const send = async (body: VehicleChange) => {
    sending.current = true;
    setBusy(true);
    const answer = await updateVehicle(client, vehicle.id, body);
    sending.current = false;
    setBusy(false);
    if (answer.status === "ok") return onSaved();
    if (answer.status === "unauthorized") return reloadSession();
    if (answer.status === "unsure") for (const name of Object.keys(body)) unsure.current.add(name);
    if (answer.status === "refused") {
      setErrors(answer.errors);
      setOutcome(answer.form ? "form" : null);
      if (answer.errors.driver_id) drivers.refresh();
      return;
    }
    setOutcome(answer.status);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending.current) return;
    onActivity();
    setOutcome(null);
    const partial = incompleteDates(fields.current!);
    const made = changeBody(vehicle, form, unsure.current);
    if ("errors" in made || Object.keys(partial).length > 0) {
      setErrors({ ...partial, ...("errors" in made ? made.errors : {}) });
      return;
    }
    setErrors({});
    if (made.body === null) return setOutcome("noChange");
    void send(made.body);
  };

  return (
    <Card as="section" aria-labelledby="edit-title" className="flex flex-col gap-4">
      <h2 id="edit-title" className="text-h4">
        {t("editTitle")}
      </h2>
      <form onSubmit={submit} noValidate className="flex flex-col gap-5">
        <fieldset disabled={busy} className="m-0 min-w-0 border-0 p-0">
          <div ref={fields}>
            <VehicleFields
              columns
              form={form}
              errors={errors}
              retired={!vehicle.in_service}
              current={{ vehicleId: vehicle.id, driver: vehicle.driver }}
              choice={{
                drivers: drivers.answer?.status === "ok" ? drivers.answer.drivers : null,
                failed: drivers.answer !== null && drivers.answer.status !== "ok",
                retry: drivers.reload,
              }}
              onChange={(next) => {
                setEdits((e) => ({ ...e, ...next }));
                setErrors({});
                setOutcome(null);
                onActivity();
              }}
            />
          </div>
        </fieldset>
        {outcome === "noChange" ? <Alert tone="info">{t("noChange")}</Alert> : null}
        {outcome && outcome !== "noChange" ? (
          <Alert tone="error">{t(`errors.${outcome}`)}</Alert>
        ) : null}
        <div>
          <Button type="submit" disabled={busy}>
            {busy ? t("sending") : t("save")}
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** "Retirer du service" after a confirmation, and "Remettre en service" (at once: it gives no driver a mission by itself). */
function ServiceCard({
  vehicle,
  onDone,
  onActivity,
}: {
  vehicle: Vehicle;
  onDone: (what: Notice) => void;
  onActivity: () => void;
}) {
  const t = useTranslations("backoffice.fleet.detail");
  const errors = useTranslations("backoffice.fleet.form.errors");
  const { client, reload: reloadSession } = useSession();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Outcome>(null);

  const change = async (inService: boolean) => {
    onActivity();
    setProblem(null);
    setBusy(true);
    const answer = await updateVehicle(client, vehicle.id, { in_service: inService });
    setBusy(false);
    if (answer.status === "ok") {
      setConfirming(false);
      return onDone(inService ? "reinstatedNotice" : "retiredNotice");
    }
    if (answer.status === "unauthorized") return reloadSession();
    setProblem(answer.status === "refused" ? "form" : answer.status);
  };
  const said = problem && problem !== "noChange" ? errors(problem) : null;

  return (
    <Card as="section" aria-labelledby="service-title" className="flex flex-col items-start gap-3">
      <h2 id="service-title" className="text-h4">
        {t("serviceTitle")}
      </h2>
      {vehicle.in_service ? (
        <Button
          variant="danger"
          onClick={() => {
            onActivity();
            setConfirming(true);
          }}
        >
          {t("retire.action")}
        </Button>
      ) : (
        <>
          <p className="text-muted">{t("retiredText")}</p>
          {said ? <Alert tone="error">{said}</Alert> : null}
          <Button onClick={() => void change(true)} disabled={busy} aria-busy={busy}>
            {busy ? t("reinstate.sending") : t("reinstate.action")}
          </Button>
        </>
      )}
      <ConfirmDialog
        destructive
        open={confirming}
        title={t("retire.title")}
        confirm={t("retire.confirm")}
        cancel={t("retire.cancel")}
        sending={t("retire.sending")}
        busy={busy}
        error={said}
        onConfirm={() => void change(false)}
        onClose={() => {
          setConfirming(false);
          setProblem(null);
        }}
      >
        <p>
          {vehicle.driver
            ? t.rich("retire.withDriver", { name: () => <Name>{vehicle.driver!.name}</Name> })
            : t("retire.withoutDriver")}
        </p>
      </ConfirmDialog>
    </Card>
  );
}
