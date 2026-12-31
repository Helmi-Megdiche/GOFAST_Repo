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
import { canOpen, pathOf } from "@/lib/nav";
import { DateTime, useIsolated } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { AccessCard } from "./access-card";
import { ActivityTiles } from "./activity-tiles";
import { CashCard } from "./cash-card";
import { DevicesCard } from "./devices-card";
import { DocumentsCard } from "./documents-card";
import { EditForm } from "./edit-form";
import { PlanningCard } from "./planning-card";
import { RatingsCard } from "./ratings-card";
import { RenameForm } from "./rename-form";

/** What a write left to say after the screen has read the driver again. */
type Notice =
  | "saved"
  | "revoked"
  | "registrationOpened"
  | "registrationCancelled"
  | "activePhone"
  | "renamed"
  | "closed"
  | "reopened"
  /** WA5: closed without the driver. */
  | "givenUp"
  /** A write was refused because the access had been closed by someone else. */
  | "accessClosed"
  | null;

const NOTICES = {
  saved: "saved",
  revoked: "devices.revoked",
  registrationOpened: "devices.register.opened",
  registrationCancelled: "devices.register.stopped",
  activePhone: "devices.register.errors.activePhone",
  renamed: "rename.saved",
  closed: "access.done",
  reopened: "access.reopened",
  givenUp: "access.givenUp",
  accessClosed: "closed.stale",
} as const;

/** The cahier's matrix says who writes (DR19 "G": the form) and who sees the phones (DR20 "G": list and revoke). The API checks again on every call. */
const canManage = (role: string | null, row: "DR19" | "DR20") =>
  role !== null && isBackofficeRole(role) && rightOf(role as BackofficeRole, row) === "G";

/** DR27 (the cash sessions) is not the drivers row: Admin has none, so the card is not drawn and the route not asked. */
const seesCash = (role: string | null) =>
  role !== null && isBackofficeRole(role) && rightOf(role as BackofficeRole, "DR27") !== "–";

/**
 * A13 (BO-11, DR19, DR20, DR27): the figures of the last 30 days, the papers, the cash held, the planning (LIV-11), the latest ratings (ESP-07), then the zones,
 * vehicle and phones of one driver.
 * The insurance and the inspection are the papers of the driver's vehicle (GES-03): they change on A27, the form keeps zones and licence.
 * The figures, the cash and the ratings are read on their own, so the page shows even when one of them fails. Not drawn: the earnings
 * (LIV-11, GES-06) and copies of the papers (GES-02), which are L2.
 */
export function DriverScreen({ id }: { id: string }) {
  const t = useTranslations("backoffice.drivers.detail");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  const canEdit = canManage(role, "DR19");
  const canPhones = canManage(role, "DR20");
  const canCash = seesCash(role);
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
          canCash={canCash}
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
  canCash,
  notice,
  onChanged,
}: {
  item: DriverItem;
  profile: DriverProfile;
  canEdit: boolean;
  canPhones: boolean;
  canCash: boolean;
  notice: Notice;
  onChanged: (what: Notice) => void;
}) {
  const isolated = useIsolated();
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
  // ZB3: a closed access keeps its history, and nothing on the page changes it but reopening.
  const closedAt = item.access_closed_at;
  const open = closedAt === null;
  const canChange = canEdit && open;
  const accessClosed = () => onChanged("accessClosed");

  return (
    <>
      <PageHeader
        title={isolated(item.name)}
        // A Latin name keeps its own order (its final dot) on the Arabic page.
        className="[&_h1]:[unicode-bidi:plaintext]"
        actions={
          open ? (
            <Badge tone={item.on_duty ? "success" : "neutral"}>
              {item.on_duty ? list("onDuty") : list("offDuty")}
            </Badge>
          ) : (
            <Badge tone="neutral">{t("closed.badge")}</Badge>
          )
        }
      />
      {notice ? (
        <div ref={noticeRef} tabIndex={-1}>
          <Alert
            tone={notice === "activePhone" || notice === "accessClosed" ? "warning" : "success"}
          >
            {notice === "givenUp" ? (
              <span className="flex flex-col items-start gap-1">
                {t(NOTICES[notice])}
                <NextPlaces />
              </span>
            ) : (
              t(NOTICES[notice])
            )}
          </Alert>
        </div>
      ) : null}
      {closedAt !== null ? (
        <Alert tone="info">
          {t.rich("closed.since", { date: () => <DateTime value={closedAt} /> })}
        </Alert>
      ) : isBlocked(item) ? (
        <Alert tone="warning">{t("blocked")}</Alert>
      ) : null}

      <ActivityTiles driverId={item.driver_id} />

      <div className={canCash ? "grid gap-6 lg:grid-cols-2" : "grid gap-6"}>
        <DocumentsCard item={item} profile={profile} wide={!canCash} />
        {canCash ? <CashCard driverId={item.driver_id} /> : null}
      </div>

      {open ? (
        <PlanningCard
          driverId={item.driver_id}
          profileZones={profile.zones}
          zones={zoneList}
          canEdit={canEdit}
          onAccessClosed={accessClosed}
        />
      ) : null}

      <RatingsCard driverId={item.driver_id} />

      <div className="grid gap-6 lg:grid-cols-2">
        <Card as="section" aria-labelledby="identity-title" className="flex flex-col gap-3">
          <h2 id="identity-title" className="text-h4">
            {t("identityTitle")}
          </h2>
          <KeyValue
            items={[
              { term: t("phone"), value: <Ltr>{formatPhone(item.phone) || item.phone}</Ltr> },
              {
                term: t("vehicle"),
                value: item.vehicle_kind ? vehicles(item.vehicle_kind) : t("notSet"),
              },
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
          {canChange ? (
            <RenameForm
              driverId={item.driver_id}
              name={item.name}
              onDone={onChanged}
              onActivity={() => onChanged(null)}
            />
          ) : null}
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

        {canPhones && open ? (
          <div className="grid lg:col-span-2">
            <DevicesCard
              driverId={item.driver_id}
              phone={item.phone}
              registrationUntil={item.phone_registration_until}
              onRegistration={onChanged}
              onRevoked={() => onChanged("revoked")}
              onActivity={() => onChanged(null)}
            />
          </div>
        ) : null}
      </div>

      {canChange ? (
        zones.answer === null ? (
          <Loading>{t("edit.zonesLoading")}</Loading>
        ) : zoneList === null ? (
          <ReadError message={t("edit.zonesError")} retry={t("retry")} onRetry={zones.reload} />
        ) : (
          <EditForm
            profile={profile}
            zones={zoneList}
            onSaved={() => onChanged("saved")}
            onAccessClosed={accessClosed}
            onActivity={() => onChanged(null)}
          />
        )
      ) : null}

      {canEdit ? (
        // A new card when the access changes under it (a colleague, or a close whose answer was lost): "try again" must never do the opposite.
        <AccessCard
          key={open ? "open" : "closed"}
          driverId={item.driver_id}
          closed={!open}
          onDone={onChanged}
          onActivity={() => onChanged(null)}
        />
      ) : null}
    </>
  );
}

/** WA5: where the work of a driver who disappeared is picked up, for the roles that can open each page. */
function NextPlaces() {
  const t = useTranslations("backoffice.drivers.detail.access");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  if (role === null || !isBackofficeRole(role)) return null;
  const may = (slug: "colis" | "caisses") => canOpen(role as BackofficeRole, slug);
  return (
    <span className="flex flex-wrap gap-x-4 gap-y-1 font-semibold">
      {may("colis") ? (
        <Link href="/colis?file=to_recover" className="underline">
          {t("givenUpParcels")}
        </Link>
      ) : null}
      {may("caisses") ? (
        <Link href={pathOf("caisses")} className="underline">
          {t("givenUpCash")}
        </Link>
      ) : null}
    </span>
  );
}
