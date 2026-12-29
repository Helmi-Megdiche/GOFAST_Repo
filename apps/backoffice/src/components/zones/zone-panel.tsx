"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Dialog, Ltr } from "@fastgo/ui";
import { governorateName, zoneName, type Locale, type ZoneForm, type ZoneOnMap } from "@/lib/zones";
import { CapacityBadge } from "./capacity-badge";
import { useFocusAfterFailure } from "./use-focus-after-failure";
import { ZoneFields, type TakenNames } from "./zone-fields";
import { ZoneCounts, ZoneStateBadge } from "./zone-list";

const NAMES = [
  ["nameFr", "name", "fr"],
  ["nameAr", "name_ar", "ar"],
  ["nameEn", "name_en", "en"],
] as const;

/** The selected zone, with the actions of those who may change zones. */
export function ZonePanel({
  zone,
  canWrite,
  busy,
  error,
  onEdit,
  onShape,
  onActive,
  onClose,
}: {
  zone: ZoneOnMap;
  canWrite: boolean;
  busy: boolean;
  error: string | null;
  onEdit: () => void;
  onShape: () => void;
  /** Resolves true when the change was saved. */
  onActive: (active: boolean) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.zones");
  const locale = useLocale() as Locale;
  const [confirming, setConfirming] = useState(false);
  const name = zoneName(zone, locale);
  return (
    <Card
      as="section"
      aria-label={t("panel.label")}
      data-focus-home="panel"
      tabIndex={-1}
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="me-auto min-w-0 text-h4 break-words">
          <bdi>{name}</bdi>
        </h2>
        {zone.active ? <CapacityBadge load={zone.load} /> : null}
        <ZoneStateBadge active={zone.active} />
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t("panel.close")}
        </Button>
      </div>
      <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
        {NAMES.map(([label, field, lang]) => (
          <div key={field}>
            <dt className="text-xs text-muted">{t(`panel.${label}`)}</dt>
            <dd className="break-words">
              <bdi lang={lang}>{zone[field]}</bdi>
            </dd>
          </div>
        ))}
        <div>
          <dt className="text-xs text-muted">{t("panel.governorate")}</dt>
          <dd>{governorateName(zone, locale)}</dd>
        </div>
      </dl>
      <p className="text-sm text-muted">
        <ZoneCounts zone={zone} />
      </p>
      <p className="text-sm">
        {zone.daily_capacity === null
          ? t("panel.noCapacity")
          : t.rich("panel.stops", {
              count: zone.stops_today,
              n: (chunks) => <Ltr>{chunks}</Ltr>,
              total: () => <Ltr>{zone.daily_capacity}</Ltr>,
            })}
      </p>
      {error && !confirming ? <Alert tone="error">{error}</Alert> : null}
      {canWrite ? (
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={onEdit} disabled={busy}>
            {t("panel.edit")}
          </Button>
          <Button variant="secondary" onClick={onShape} disabled={busy}>
            {t(zone.points ? "panel.editShape" : "panel.redraw")}
          </Button>
          <Button
            variant={zone.active ? "danger" : "secondary"}
            disabled={busy}
            onClick={() => (zone.active ? setConfirming(true) : void onActive(true))}
          >
            {t(zone.active ? "panel.switchOff" : "panel.switchOn")}
          </Button>
        </div>
      ) : null}
      <Dialog
        open={confirming}
        onClose={() => setConfirming(false)}
        locked={busy}
        title={t("switchOff.title", { name })}
        actions={
          <>
            <Button type="submit" variant="ghost" disabled={busy} autoFocus>
              {t("switchOff.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              aria-busy={busy}
              onClick={() =>
                void onActive(false).then((ok) => {
                  if (ok) setConfirming(false);
                })
              }
            >
              {t("switchOff.confirm")}
            </Button>
          </>
        }
      >
        <p>{t("switchOff.text")}</p>
        {error && confirming ? <Alert tone="error">{error}</Alert> : null}
      </Dialog>
    </Card>
  );
}

/** The names and the governorate of a zone, edited in place. */
export function EditPanel({
  initial,
  busy,
  error,
  taken,
  onDirty,
  onSave,
  onCancel,
}: {
  initial: ZoneForm;
  busy: boolean;
  error: string | null;
  taken: TakenNames | null;
  /** Told the form after each change, to know whether there is work to lose. */
  onDirty: (form: ZoneForm) => void;
  onSave: (form: ZoneForm) => void;
  onCancel: () => void;
}) {
  const t = useTranslations("backoffice.zones");
  const [form, setForm] = useState(initial);
  const [tried, setTried] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const fields = useRef<HTMLFieldSetElement>(null);
  const message = useRef<HTMLDivElement>(null);
  useFocusAfterFailure(busy, message, fields);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <Card as="section" aria-labelledby="zones-edit">
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setTried(true);
          const bad = fields.current?.querySelector<HTMLElement>("[data-bad]");
          if (bad) return bad.focus();
          if (form.name.trim() && form.name_ar.trim() && form.name_en.trim()) onSave(form);
        }}
      >
        <fieldset ref={fields} disabled={busy} className="flex min-w-0 flex-col gap-3">
          <h2 id="zones-edit" ref={heading} tabIndex={-1} className="text-h4">
            {t("form.editTitle")}
          </h2>
          <ZoneFields
            form={form}
            onChange={(next) => {
              setForm(next);
              onDirty(next);
            }}
            showMissing={tried}
            taken={taken}
          />
          {error ? (
            <div ref={message} tabIndex={-1}>
              <Alert tone="error">{error}</Alert>
            </div>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={onCancel} disabled={busy}>
              {t("form.cancel")}
            </Button>
            <Button data-save type="submit" disabled={busy} aria-busy={busy}>
              {busy ? t("form.saving") : t("form.save")}
            </Button>
          </div>
        </fieldset>
      </form>
    </Card>
  );
}
