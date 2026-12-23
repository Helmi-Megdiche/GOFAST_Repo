"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Card, Icon } from "@fastgo/ui";
import { DRIVER_APPLICATION_KINDS, type DriverApplicationKind } from "@fastgo/domain";
import { createFileClient } from "@/lib/claim-files";
import {
  documentFileName,
  openDocument,
  type Application,
  type ApplicationDocument,
} from "@/lib/driver-applications";
import { FileTile } from "../file-tile";

/** The six papers GOFAST asks for, always in the same order. A paper is read only on a click: each opening is in the audit log. */
export function PiecesCard({
  application,
  className,
}: {
  application: Application;
  className?: string;
}) {
  const t = useTranslations("backoffice.drivers.applications.documents");
  const [client] = useState(() => createFileClient());
  const byKind = new Map<DriverApplicationKind, ApplicationDocument>(
    application.documents.map((d) => [d.kind, d]),
  );
  return (
    <Card
      as="section"
      aria-labelledby="pieces-title"
      className={`flex flex-col gap-3 ${className ?? ""}`}
    >
      <h2 id="pieces-title" className="text-h4">
        {t("title")}
      </h2>
      <p className="text-sm text-muted">{t("audit")}</p>
      <ul aria-labelledby="pieces-title" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {DRIVER_APPLICATION_KINDS.map((kind) => {
          const doc = byKind.get(kind);
          return (
            <li key={kind} className="min-w-0">
              {doc ? (
                <FileTile
                  wide
                  label={t(`kinds.${kind}`)}
                  fileName={documentFileName(application.reference, kind, doc.content_type)}
                  contentType={doc.content_type}
                  bytes={doc.size_bytes}
                  load={() => openDocument(client, application.id, kind)}
                  failureText={(failure) => t(`failure.${failure}`)}
                />
              ) : (
                <div className="flex h-full min-h-16 items-center gap-2.5 rounded-md border border-dashed border-line bg-fill-subtle px-3 py-2">
                  <Icon name="file" className="shrink-0 text-muted" />
                  <span className="flex min-w-0 flex-col">
                    <span className="text-sm font-semibold text-muted">{t(`kinds.${kind}`)}</span>
                    <span className="text-xs text-muted">{t("missing")}</span>
                  </span>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
