"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Dialog, Ltr } from "@fastgo/ui";
import { valueOf, type AuditEvent } from "@/lib/audit";
import { DateTime, Name } from "../format";
import { ValueText, useAuditText } from "./text";

/** Everything of one entry, ids in full. */
export function EntryDialog({
  event,
  open,
  onClose,
}: {
  event: AuditEvent;
  open: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("backoffice.audit");
  const d = useTranslations("backoffice.audit.dialog");
  const text = useAuditText();
  const id = (value: string | null) =>
    value === null ? (
      t("none")
    ) : (
      <Ltr mono className="break-all">
        {value}
      </Ltr>
    );
  const rows: [string, ReactNode][] = [
    [t("columns.date"), <DateTime key="at" value={event.at} />],
    [t("columns.user"), <Name key="user">{text.user(event)}</Name>],
    [d("role"), event.actor_role ? text.role(event.actor_role) : t("none")],
    [d("actorId"), id(event.actor_id)],
    [t("columns.action"), text.action(event.action)],
    [d("actionCode"), id(event.action)],
    [t("columns.element"), text.entity(event.entity)],
    [d("entityId"), id(event.entity_id)],
    [d("id"), id(event.id)],
    [d("requestId"), id(event.request_id)],
    [d("integrity"), d(event.intact ? "intact" : "altered")],
  ];
  const details = Object.entries(event.details as Record<string, unknown>);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={d("title")}
      actions={
        <Button type="submit" variant="ghost" autoFocus>
          {d("close")}
        </Button>
      }
    >
      <div className="flex flex-col gap-3 text-start text-ink [overflow-wrap:anywhere]">
        <dl className="flex flex-col gap-2">
          {rows.map(([term, value]) => (
            <div key={term}>
              <dt className="text-2xs font-semibold text-muted">{term}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <h3 className="text-h5">{d("data")}</h3>
        {details.length === 0 ? (
          <p>{d("noData")}</p>
        ) : (
          <dl className="flex flex-col gap-2">
            {details.map(([key, value]) => (
              <div key={key}>
                <dt className="text-2xs font-semibold text-muted">
                  <Ltr mono>{key}</Ltr>
                </dt>
                <dd>
                  <ValueText value={valueOf(key, value)} />
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </Dialog>
  );
}
