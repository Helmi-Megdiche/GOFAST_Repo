"use client";

import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Card, Field, Icon, Input, Ltr, Select, cn } from "@fastgo/ui";
import { NEW_ACCOUNT_LIMITS, type ParcelTypeCode } from "@fastgo/domain";
import { DelegationSelect } from "@/components/order/delegation-select";
import { useSlotLabel } from "@/components/order/slot-label";
import { pricingPort } from "@/lib/data";
import { IMPORT_MAX_BYTES, type ImportRequest, TEMPLATE_FILE } from "@/lib/data/order-import";
import { now } from "@/lib/order/clock";
import { exampleAvailableSlots } from "@/lib/order/example-data";
import type { ImportSetup, Notice } from "./import-flow";
import { ContractNotice } from "./contract-notice";
import { ImportNotice } from "./import-report";

const OTHER = "other";
const PARCEL_TYPES: ParcelTypeCode[] = ["document", "small", "medium", "large"];
export const TEMPLATE_HREF = `/templates/${TEMPLATE_FILE}`;

export type FormValues = {
  /** The bytes, read when the file is chosen, so both sends carry the same ones. */
  file: { name: string; bytes: Blob } | null;
  pointId: string;
  address: string;
  landmark: string;
  zoneId: string;
  /** Who chose `zoneId` for the point now chosen: its pin or the merchant; null when neither. */
  zoneFrom: "pin" | "hand" | null;
  service: "express" | "standard";
  parcelType: ParcelTypeCode;
  payment: "account" | "cashPickup";
  slotId: string;
};

export const emptyForm = (setup: ImportSetup): FormValues => ({
  file: null,
  // The default point first (PRO-03).
  pointId: (setup.points.find((item) => item.isDefault) ?? setup.points[0])?.id ?? OTHER,
  address: "",
  landmark: "",
  zoneId: "",
  zoneFrom: null,
  service: "standard",
  parcelType: "small",
  payment: setup.accountAllowed ? "account" : "cashPickup",
  slotId: "",
});

type Missing = "file" | "address" | "zoneId" | "slot";
type FileError = "needFile" | "fileInvalidType" | "fileTooLarge" | "fileUnreadable";

export function ImportForm({
  setup,
  values,
  setValues,
  notice,
  busy,
  onCheck,
}: {
  setup: ImportSetup;
  values: FormValues;
  setValues: (update: (current: FormValues) => FormValues) => void;
  notice: Notice;
  busy: boolean;
  onCheck: (request: ImportRequest) => void;
}) {
  const t = useTranslations("merchantImport");
  const offers = useTranslations("offers");
  const parcelNames = useTranslations("order.parcel.types");
  const slotLabel = useSlotLabel();
  const slots = useMemo(() => exampleAvailableSlots(now()), []);
  const [missing, setMissing] = useState<Missing[]>([]);
  const [fileError, setFileError] = useState<FileError | null>(null);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);

  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) =>
    setValues((current) => ({ ...current, [key]: value }));
  const point = setup.points.find((item) => item.id === values.pointId);

  // R201: the point's pin decides the délégation. The merchant's own pick wins, whenever it lands.
  useEffect(() => {
    if (!point?.pin) return;
    let current = true;
    void pricingPort()
      .checkZone({ text: point.text, pin: point.pin })
      .then((answer) => {
        if (!current || answer.status !== "in-zone") return;
        if (!setup.zones.some((zone) => zone.id === answer.zone)) return;
        const zoneId = answer.zone!;
        setValues((now) =>
          now.pointId === point.id && now.zoneFrom !== "hand"
            ? { ...now, zoneId, zoneFrom: "pin" }
            : now,
        );
      });
    return () => {
      current = false;
    };
  }, [point, setup.zones, setValues]);

  /** A délégation that only came from the last point's pin goes with it. */
  const choosePoint = (pointId: string) =>
    setValues((current) => ({
      ...current,
      pointId,
      zoneId: current.zoneFrom === "pin" ? "" : current.zoneId,
      zoneFrom: null,
    }));

  async function choose(file: File | undefined) {
    if (!file) return;
    set("file", null);
    if (!/\.(csv|xlsx)$/i.test(file.name)) return setFileError("fileInvalidType");
    if (file.size > IMPORT_MAX_BYTES) return setFileError("fileTooLarge");
    try {
      const bytes = new Blob([await file.arrayBuffer()], { type: file.type });
      setFileError(null);
      setMissing((list) => list.filter((item) => item !== "file"));
      set("file", { name: file.name, bytes });
    } catch {
      setFileError("fileUnreadable");
    }
  }

  function drop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    void choose(event.dataTransfer.files[0]);
  }

  const showFileError = fileError !== null && !values.file;

  function submit() {
    const slot = slots.find((item) => item.id === values.slotId);
    const address = point ? point.text : values.address.trim();
    const wrong: Missing[] = [];
    if (!values.file) wrong.push("file");
    if (!address) wrong.push("address");
    if (!values.zoneId) wrong.push("zoneId");
    if (!slot) wrong.push("slot");
    setMissing(wrong);
    if (!values.file || !slot || wrong.length > 0) {
      if (wrong[0] === "file") setFileError("needFile");
      form.current?.querySelector<HTMLElement>(`[data-field="${wrong[0]}"]`)?.focus();
      return;
    }
    onCheck({
      file: values.file.bytes,
      fileName: values.file.name,
      dryRun: true,
      service: values.service,
      parcelType: values.parcelType,
      paymentMode: values.payment,
      pickupAddress: address,
      pickupLandmark: point ? point.landmark : values.landmark.trim(),
      pickupZoneId: values.zoneId,
      pickupStartAt: slot.startUtc,
      pickupEndAt: slot.endUtc,
    });
  }

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_260px]">
      <form
        ref={form}
        noValidate
        method="post"
        className="flex min-w-0 flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ImportNotice notice={notice} />
        {setup.contractApproved ? null : (
          <ContractNotice title={t("contract.title")}>
            {t.rich("contract.text", {
              c: (chunks) => <Ltr mono>{chunks}</Ltr>,
              day: NEW_ACCOUNT_LIMITS.companyOrders,
              hours: NEW_ACCOUNT_LIMITS.windowHours,
              waiting: NEW_ACCOUNT_LIMITS.waitingOrders,
            })}
          </ContractNotice>
        )}
        <div
          className={cn(
            "flex flex-col items-center gap-3 rounded-xl border-2 border-dashed px-4 py-10 text-center",
            dragging ? "border-orange bg-orange-light" : "border-field-border",
          )}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={drop}
        >
          <span className="flex size-11 items-center justify-center rounded-full bg-orange-light text-orange-dark">
            <Icon name="ul" />
          </span>
          <p className="text-h4">{t("drop")}</p>
          <p id="import-file-hint" className="text-sm text-muted">
            {t("dropHint")}
          </p>
          <input
            ref={input}
            type="file"
            accept=".csv,.xlsx"
            tabIndex={-1}
            aria-hidden="true"
            className="sr-only"
            onChange={(event) => {
              void choose(event.target.files?.[0]);
              // Allow choosing the same file again.
              event.target.value = "";
            }}
          />
          <Button
            data-field="file"
            aria-describedby={cn("import-file-hint", showFileError && "import-file-error")}
            onClick={() => input.current?.click()}
          >
            {t("choose")}
            <span aria-hidden="true">*</span>
            <span className="sr-only">{t("required")}</span>
          </Button>
          {values.file ? (
            <p className="flex max-w-full items-center gap-2 text-sm font-medium">
              <Icon name="file" size="sm" />
              <bdi dir="ltr" className="truncate">
                {values.file.name}
              </bdi>
              <button
                type="button"
                aria-label={t("remove")}
                onClick={() => set("file", null)}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-muted hover:text-ink"
              >
                <Icon name="x" size="sm" />
              </button>
            </p>
          ) : null}
          {showFileError ? (
            <p
              id="import-file-error"
              role="alert"
              className="flex items-center gap-1.5 text-sm font-medium text-danger"
            >
              <Icon name="warn" size="sm" />
              {fileError === "needFile" ? t("needFile") : t(`errors.${fileError}`)}
            </p>
          ) : null}
        </div>

        <Card className="flex flex-col gap-4">
          <h2 className="text-h4">{t("pickupTitle")}</h2>
          <Field label={t("pickupFrom")}>
            <Select value={values.pointId} onChange={(event) => choosePoint(event.target.value)}>
              {setup.points.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
              <option value={OTHER}>{t("otherAddress")}</option>
            </Select>
          </Field>
          {point ? (
            <p className="text-sm break-words text-muted">
              <bdi>{point.text}</bdi>
              {point.landmark ? (
                <>
                  {" · "}
                  <bdi>{point.landmark}</bdi>
                </>
              ) : null}
            </p>
          ) : (
            <>
              <Field
                label={t("address")}
                required
                error={missing.includes("address") ? t("needAddress") : undefined}
              >
                <Input
                  data-field="address"
                  maxLength={300}
                  value={values.address}
                  onChange={(event) => set("address", event.target.value)}
                />
              </Field>
              <Field label={t("landmark")}>
                <Input
                  maxLength={300}
                  value={values.landmark}
                  onChange={(event) => set("landmark", event.target.value)}
                />
              </Field>
            </>
          )}
          <Field
            label={t("delegation")}
            required
            error={
              // The pin's zone may land after the submit.
              missing.includes("zoneId") && !values.zoneId ? t("needDelegation") : undefined
            }
          >
            <DelegationSelect
              data-field="zoneId"
              zones={setup.zones}
              value={values.zoneId}
              onChange={(event) => {
                const zoneId = event.target.value;
                setValues((current) => ({ ...current, zoneId, zoneFrom: "hand" }));
              }}
            />
          </Field>
          <Field
            label={t("slot")}
            required
            error={missing.includes("slot") ? t("needSlot") : undefined}
          >
            <Select
              data-field="slot"
              value={values.slotId}
              onChange={(event) => set("slotId", event.target.value)}
            >
              <option value="">{t("slotPlaceholder")}</option>
              {slots.map((slot) => (
                <option key={slot.id} value={slot.id}>
                  {slotLabel(slot)}
                </option>
              ))}
            </Select>
          </Field>
        </Card>

        <Card className="flex flex-col gap-4">
          <h2 className="text-h4">{t("shipmentTitle")}</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("service")}>
              <Select
                value={values.service}
                onChange={(event) => set("service", event.target.value as FormValues["service"])}
              >
                <option value="standard">{offers("standard.name")}</option>
                <option value="express">{offers("express.name")}</option>
              </Select>
            </Field>
            <Field label={t("parcelType")}>
              <Select
                value={values.parcelType}
                onChange={(event) => set("parcelType", event.target.value as ParcelTypeCode)}
              >
                {PARCEL_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {parcelNames(`${type}.name`)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field
            label={t("payment")}
            hint={setup.accountBlock ? t(`accountBlocked.${setup.accountBlock}`) : undefined}
          >
            <Select
              value={values.payment}
              onChange={(event) => set("payment", event.target.value as FormValues["payment"])}
            >
              <option value="account" disabled={setup.accountBlock !== null}>
                {t("payAccount")}
              </option>
              <option value="cashPickup">{t("payCash")}</option>
            </Select>
          </Field>
        </Card>

        <Button type="submit" className="self-start" disabled={busy} aria-busy={busy}>
          {busy ? t("verifying") : t("verify")}
        </Button>
      </form>
      <ColumnsCard codOpen={setup.contractApproved} />
    </div>
  );
}

function ColumnsCard({ codOpen }: { codOpen: boolean }) {
  const t = useTranslations("merchantImport");
  const code = { c: (chunks: ReactNode) => <Ltr mono>{chunks}</Ltr> };
  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <h2 className="text-h4">{t("columnsTitle")}</h2>
      <ul className="flex flex-col gap-2 text-sm text-muted">
        {(["recipient", "address", "content", codOpen ? "cod" : "codClosed", "extra"] as const).map(
          (key) => (
            <li key={key}>{t.rich(`columnsList.${key}`, code)}</li>
          ),
        )}
      </ul>
      <p className="text-xs text-muted">{t("columnsNote")}</p>
      <Button as="a" href={TEMPLATE_HREF} download variant="secondary">
        <Icon name="dl" />
        {t("template")}
      </Button>
      <p className="text-xs text-muted">{t("templateNote")}</p>
    </Card>
  );
}
