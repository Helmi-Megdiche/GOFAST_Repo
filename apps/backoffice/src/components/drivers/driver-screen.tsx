"use client";

import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { Alert, Badge, Card, KeyValue, Ltr, PageHeader } from "@fastgo/ui";
import { formatPhone, isBackofficeRole, rightOf, type BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { Link } from "@/i18n/navigation";
import {
  fetchDriver,
  fetchZones,
  isBlocked,
  zoneParts,
  type DriverItem,
  type DriverProfile,
  type ZonesAnswer,
} from "@/lib/drivers";
import { sameId } from "@/lib/live";
import { DateOnly, DateTime } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { DevicesCard } from "./devices-card";
import { EditForm } from "./edit-form";
import { PaperBadge } from "./paper-badge";

/** What a write left to say after the screen has read the driver again. */
type Notice = "saved" | "revoked" | "registrationOpened" | "activePhone" | null;

/** The cahier's matrix says who writes (DR19 "G": the form) and who sees the phones (DR20 "G": list and revoke). The API checks again on every call. */
const canManage = (role: string | null, row: "DR19" | "DR20") =>
  role !== null && isBackofficeRole(role) && rightOf(role as BackofficeRole, row) === "G";

/**
 * A13, the profile part (BO-11, DR19, DR20): zones, vehicle, papers and phones of one driver. Not drawn, because the API does not return
 * them: courses, success rate, rating, cash and the documents themselves (BO-11 rest, #62).
 */
export function DriverScreen({ id }: { id: string }) {
  const t = useTranslations("backoffice.drivers.detail");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  const canEdit = canManage(role, "DR19");
  const canPhones = canManage(role, "DR20");
  // Live (LIVE2): a new position, or going on or off duty, reads this driver again, quietly.
  const { answer, reload } = useRead(
    (client) => fetchDriver(client, id),
    id,
    ["driver.position"],
    (_name, data) => sameId(data.driver_id, id),
  );
  // The notice outlives the re-read that follows a write: the screen is unmounted while it reads again.
  const [notice, setNotice] = useState<Notice>(null);

  return (
    <>
      <Link href="/livreurs" className="text-sm font-semibold text-orange-dark">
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
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <Found
          item={answer.item}
          profile={answer.profile}
          canEdit={canEdit}
          canPhones={canPhones}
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
  item,
  profile,
  canEdit,
  canPhones,
  notice,
  onChanged,
}: {
  item: DriverItem;
  profile: DriverProfile;
  canEdit: boolean;
  canPhones: boolean;
  notice: Notice;
  onChanged: (what: Notice) => void;
}) {
  const t = useTranslations("backoffice.drivers.detail");
  const zoneText = useTranslations("backoffice.drivers.zone");
  const list = useTranslations("backoffice.drivers.list");
  const vehicles = useTranslations("backoffice.drivers.vehicles");
  const platforms = useTranslations("backoffice.drivers.platform");
  const locale = useLocale() as Locale;
  const zones = useRead<ZonesAnswer>((client) => fetchZones(client), `zones:${item.driver_id}`);
  const zoneList = zones.answer?.status === "ok" ? zones.answer.zones : null;
  const byId = new Map((zoneList ?? []).map((z) => [z.id, z]));
  // After a save or a revoke the page reads again; the notice takes the focus so a screen reader says it.
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  return (
    <>
      <PageHeader
        title={item.name}
        actions={
          <Badge tone={item.on_duty ? "success" : "neutral"}>
            {item.on_duty ? list("onDuty") : list("offDuty")}
          </Badge>
        }
      />
      {notice ? (
        <div ref={noticeRef} tabIndex={-1}>
          <Alert tone={notice === "activePhone" ? "warning" : "success"}>
            {notice === "saved"
              ? t("saved")
              : notice === "revoked"
                ? t("devices.revoked")
                : notice === "activePhone"
                  ? t("devices.register.errors.activePhone")
                  : t("devices.register.opened")}
          </Alert>
        </div>
      ) : null}
      {isBlocked(item) ? <Alert tone="warning">{t("blocked")}</Alert> : null}

      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Card as="section" aria-labelledby="identity-title" className="flex flex-col gap-3">
          <h2 id="identity-title" className="sr-only">
            {item.name}
          </h2>
          <KeyValue
            items={[
              { term: t("phone"), value: <Ltr>{formatPhone(item.phone) || item.phone}</Ltr> },
              {
                term: t("lastSeen"),
                value: item.last_seen_at ? (
                  <DateTime value={item.last_seen_at} />
                ) : (
                  list("neverSeen")
                ),
              },
              {
                term: t("platform"),
                value: item.device_platform ? platforms(item.device_platform) : t("notSet"),
              },
            ]}
          />
        </Card>

        <Card as="section" aria-labelledby="papers-title" className="flex flex-col gap-3">
          <h2 id="papers-title" className="text-h4">
            {t("vehicleTitle")}
          </h2>
          <KeyValue
            items={[
              {
                term: t("vehicle"),
                value: profile.vehicle_kind ? vehicles(profile.vehicle_kind) : t("notSet"),
              },
              {
                term: t("insurance"),
                value: <Paper state={item.papers.insurance} until={profile.insurance_until} />,
              },
              {
                term: t("inspection"),
                value: <Paper state={item.papers.inspection} until={profile.inspection_until} />,
              },
            ]}
          />
        </Card>

        <Card as="section" aria-labelledby="zones-title" className="flex flex-col gap-3">
          <h2 id="zones-title" className="text-h4">
            {t("zonesTitle")}
          </h2>
          {profile.zones.length === 0 ? (
            <p className="text-muted">{t("zonesNone")}</p>
          ) : zoneList === null && zones.answer !== null ? (
            <p className="text-muted">{list("zonesCount", { count: profile.zones.length })}</p>
          ) : (
            <ul className="flex flex-wrap gap-2">
              {profile.zones.map((zoneId) => {
                const zone = byId.get(zoneId);
                return (
                  <li key={zoneId}>
                    <Badge tone={zone && !zone.active ? "warning" : "neutral"}>
                      {zone
                        ? zoneText(zone.active ? "label" : "labelInactive", zoneParts(zone, locale))
                        : zoneText("unknown")}
                    </Badge>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        {canPhones ? (
          <DevicesCard
            driverId={item.driver_id}
            phone={item.phone}
            registrationUntil={item.phone_registration_until}
            onRegistration={onChanged}
            onRevoked={() => onChanged("revoked")}
            onActivity={() => onChanged(null)}
          />
        ) : null}
      </div>

      {canEdit ? (
        zones.answer === null ? (
          <Loading>{t("edit.zonesLoading")}</Loading>
        ) : zoneList === null ? (
          <ReadError message={t("edit.zonesError")} retry={t("retry")} onRetry={zones.reload} />
        ) : (
          <EditForm
            profile={profile}
            zones={zoneList}
            onSaved={() => onChanged("saved")}
            onActivity={() => onChanged(null)}
          />
        )
      ) : null}
    </>
  );
}

/** One paper: the state as the API gives it, and the date the staff typed (a date, no time). */
function Paper({
  state,
  until,
}: {
  state: DriverItem["papers"]["insurance"];
  until: string | null;
}) {
  const t = useTranslations("backoffice.drivers.detail");
  return (
    <span className="flex flex-col items-end gap-1">
      <PaperBadge state={state} />
      {until ? (
        <span className="text-2xs text-muted">
          {t.rich("until", { date: () => <DateOnly value={until} /> })}
        </span>
      ) : null}
    </span>
  );
}
