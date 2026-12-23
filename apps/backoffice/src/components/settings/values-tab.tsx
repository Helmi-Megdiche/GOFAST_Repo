"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { Badge, Button, Card, Ltr } from "@fastgo/ui";
import {
  fetchAllPending,
  fetchSettings,
  groupSettings,
  pendingFor,
  type Setting,
  type SettingChange,
} from "@/lib/settings";
import { DateTime } from "../format";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import type { RequestTarget } from "./request-dialog";
import { SettingValueText, useSettingName } from "./shared";

async function load(client: Parameters<typeof fetchSettings>[0]) {
  const [settings, pending] = await Promise.all([fetchSettings(client), fetchAllPending(client)]);
  if (settings.status !== "ok") return settings;
  if (pending.status !== "ok")
    return { status: pending.status === "rejected" ? "unavailable" : pending.status } as const;
  return { status: "ok" as const, items: settings.items, pending: pending.items };
}

/** A33 "Valeurs en vigueur" (DR34): the settings by subject. There is no Save: a value changes by request and approval. */
export function ValuesTab({
  version,
  onAsk,
}: {
  version: number;
  /** Given to admin: each row offers the request. */
  onAsk?: (target: RequestTarget) => void;
}) {
  const t = useTranslations("backoffice.settings");
  const { answer, reload } = useRead(load, `settings:${version}`);
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />;
  return (
    // Columns, not a grid: the cards have very different heights and a grid leaves holes.
    <div className="flex flex-col gap-4 xl:block xl:columns-2 xl:*:mb-4 xl:*:break-inside-avoid">
      {groupSettings(answer.items).map(({ group, items }) => (
        <Group
          key={group}
          title={t(`groups.${group}`)}
          note={
            group === "fees"
              ? t("feesNote")
              : group === "dispatch"
                ? t("autoDispatchNote")
                : undefined
          }
        >
          {items.map((item) => (
            <Row
              key={item.setting}
              setting={item}
              waiting={pendingFor(answer.pending, item.setting)}
              onAsk={onAsk}
            />
          ))}
        </Group>
      ))}
    </div>
  );
}

function Group({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <Card as="section" flush aria-labelledby={id} className="flex min-w-0 flex-col">
      <div className="border-b border-line px-5 py-3.5">
        <h2 id={id} className="text-h4">
          {title}
        </h2>
        {note ? <p className="mt-1 text-2xs text-muted">{note}</p> : null}
      </div>
      <ul>{children}</ul>
    </Card>
  );
}

function Row({
  setting,
  waiting,
  onAsk,
}: {
  setting: Setting;
  waiting: SettingChange | undefined;
  onAsk?: (target: RequestTarget) => void;
}) {
  const t = useTranslations("backoffice.settings");
  const name = useSettingName();
  const label = name(setting.setting);
  return (
    <li
      data-setting={setting.setting}
      className="flex flex-col gap-2 border-b border-row-line px-5 py-3.5 last:border-b-0"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="min-w-0 text-sm text-ink">
          {label === setting.setting ? <Ltr mono>{label}</Ltr> : label}
        </span>
        <span className="ms-auto text-base font-semibold text-ink">
          <SettingValueText value={setting.value} unit={setting.unit} />
        </span>
      </div>
      {waiting ? (
        <Badge tone="warning" className="self-start whitespace-normal">
          {t.rich("waiting", {
            value: () => <SettingValueText value={waiting.value_after} unit={waiting.unit} />,
          })}
        </Badge>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-2xs text-muted">
          {setting.changed_at
            ? t.rich("lastChange", {
                date: () => <DateTime value={setting.changed_at!} style="date" />,
              })
            : t("initial")}
        </span>
        {onAsk ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("askOf", { name: label })}
            onClick={() => onAsk(setting)}
          >
            {t("ask")}
          </Button>
        ) : null}
      </div>
    </li>
  );
}
