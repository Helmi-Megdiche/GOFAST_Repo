"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Card, KeyValue, Ltr, PageHeader } from "@fastgo/ui";
import { formatPhone, isBackofficeRole, rightOf, type BackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import { fetchApplication, type Application } from "@/lib/driver-applications";
import { DateTime, useIsolated } from "../format";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useSession } from "../session";
import { DecisionCard, type DecisionNotice } from "./decision-card";
import { PiecesCard } from "./pieces-card";
import { StatusBadge } from "./status-badge";

/** A14 (BO-11, DR19): one driver application, its papers and the decision. */
export function ApplicationScreen({ id }: { id: string }) {
  const t = useTranslations("backoffice.drivers.applications.detail");
  const { answer, reload } = useRead((client) => fetchApplication(client, id), `application:${id}`);
  // The notice outlives the re-read that follows a write: the page is unmounted while it reads again.
  const [notice, setNotice] = useState<DecisionNotice | null>(null);

  return (
    <>
      <Link href="/livreurs/candidatures" className="text-sm font-semibold text-orange-dark">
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
          application={answer.item}
          notice={notice}
          onReread={(next) => {
            setNotice(next);
            reload();
          }}
        />
      )}
    </>
  );
}

function Found({
  application,
  notice,
  onReread,
}: {
  application: Application;
  notice: DecisionNotice | null;
  onReread: (notice: DecisionNotice | null) => void;
}) {
  const isolated = useIsolated();
  const t = useTranslations("backoffice.drivers.applications.detail");
  const notices = useTranslations("backoffice.drivers.applications.notices");
  const vehicles = useTranslations("backoffice.drivers.vehicles");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  // DR19 "G": Logistique and Admin decide; Direction and Opérations read.
  const canDecide =
    role !== null && isBackofficeRole(role) && rightOf(role as BackofficeRole, "DR19") === "G";
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  return (
    <>
      <PageHeader
        title={isolated(application.full_name)}
        // A Latin name keeps its own order on the Arabic page.
        className="[&_h1]:break-words [&_h1]:[unicode-bidi:plaintext]"
        actions={<StatusBadge status={application.status} />}
      />
      {notice ? (
        <div ref={noticeRef} tabIndex={-1}>
          <Alert tone={notice === "refused" ? "success" : "warning"}>{notices(notice)}</Alert>
        </div>
      ) : null}
      {application.status === "received" && application.same_phone_count > 0 ? (
        <Alert tone="warning">{t("samePhone", { count: application.same_phone_count })}</Alert>
      ) : null}

      {/* On a wide screen the papers sit beside the candidate and the decision. */}
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] xl:grid-rows-[auto_1fr] xl:items-start">
        <Card as="section" aria-labelledby="candidate-title" className="flex flex-col gap-3">
          <h2 id="candidate-title" className="text-h4">
            {t("candidate")}
          </h2>
          <KeyValue
            items={[
              { term: t("reference"), value: <Ltr mono>{application.reference}</Ltr> },
              {
                term: t("phone"),
                value: (
                  <a href={`tel:${application.phone}`} className="text-orange-dark underline">
                    <Ltr className="whitespace-nowrap">
                      {formatPhone(application.phone) || application.phone}
                    </Ltr>
                  </a>
                ),
              },
              { term: t("vehicle"), value: vehicles(application.vehicle) },
              { term: t("received"), value: <DateTime value={application.submitted_at} /> },
              ...(application.erase_at
                ? [
                    {
                      term: t("erasedAfter"),
                      value: <DateTime value={application.erase_at} style="date" />,
                    },
                  ]
                : []),
            ]}
          />
        </Card>
        <PiecesCard
          application={application}
          className="xl:col-start-2 xl:row-span-2 xl:row-start-1"
        />
        <DecisionCard application={application} canDecide={canDecide} onReread={onReread} />
      </div>
    </>
  );
}
