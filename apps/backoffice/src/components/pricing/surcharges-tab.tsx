"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canAskChange, canReadSettings } from "@/lib/settings";
import {
  canSwitchSurcharge,
  fetchSurcharges,
  isComplete,
  surchargeValues,
  switchSurcharge,
  type Surcharge,
  type SurchargeRefusal,
  type SurchargeValue,
} from "@/lib/surcharges";
import type { CeilingPair } from "@/lib/settings";
import { ConfirmDialog } from "../confirm-dialog";
import { Money } from "../format";
import { LINK, useRole } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { RequestDialog, type RequestTarget } from "../settings/request-dialog";
import { useSettingName } from "../settings/shared";
import { useStepWith } from "../use-step";
import { useForbidden } from "./use-forbidden";
import { useFocusBack } from "../use-focus-back";

/** R207: what a new amount or ceiling is compared with. */
const pairOf = (s: Surcharge, setting: string): CeilingPair | undefined => {
  if (setting === `${s.code}_surcharge_millimes`)
    return { side: "amount", other: s.ceiling_millimes };
  if (setting === `${s.code}_ceiling_millimes`)
    return { side: "ceiling", other: s.amount_millimes };
  return undefined;
};

/** The technical bounds of a surcharge value (contract `SurchargeSettingName`). */
const BOUNDS = {
  millimes: { minimum: 1, maximum: 100_000_000 },
  hour: { minimum: 0, maximum: 23 },
} as const;

/** A25 "Frais et majorations" (CMD-04, R207): operations and admin switch, admin asks for a value, Direction approves it on A33. */
export function SurchargesTab({ onForbidden }: { onForbidden: () => void }) {
  const t = useTranslations("backoffice.pricing.surcharges");
  const p = useTranslations("backoffice.pricing");
  const request = useTranslations("backoffice.settings.request");
  const names = useTranslations("backoffice.audit.settings");
  const role = useRole();
  const [version, setVersion] = useState(0);
  const { answer, reload } = useRead(fetchSurcharges, `surcharges:${version}`);
  useForbidden(answer, onForbidden);
  const focusBack = useFocusBack(answer?.status === "ok");
  const [switching, setSwitching] = useState<Surcharge | null>(null);
  const [asking, setAsking] = useState<RequestTarget | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const step = useStepWith<Surcharge, SurchargeRefusal>((refusal) => t(`errors.${refusal}`));
  if (!role) return null;

  const changed = (message: string | null) => {
    setNotice(message);
    setVersion((n) => n + 1);
  };
  const backToSwitch = ({ code }: Surcharge) =>
    focusBack({ opener: `[data-focus="switch:${code}"]`, card: `[data-surcharge="${code}"]` });
  const close = () => {
    const stale = step.error !== null;
    step.setError(null);
    if (stale) {
      if (switching) backToSwitch(switching);
      changed(null);
    }
    setSwitching(null);
  };
  async function confirm(to: Surcharge) {
    const active = !to.active;
    const done = await step.run(`${to.code}:${active}`, (client) =>
      switchSurcharge(client, to.code, active),
    );
    if (!done) return;
    backToSwitch(to);
    setSwitching(null);
    changed(t(active ? "doneOn" : "doneOff"));
  }
  const name = switching ? names(switching.code) : "";
  return (
    <div className="flex flex-col gap-4">
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={p("retry")} onRetry={reload} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-3">
          {answer.items.map((surcharge) => (
            <SurchargeCard
              key={surcharge.code}
              surcharge={surcharge}
              onSwitch={
                canSwitchSurcharge(role)
                  ? () => {
                      setNotice(null);
                      setSwitching(surcharge);
                    }
                  : undefined
              }
              onAsk={
                canAskChange(role)
                  ? (value) => {
                      setNotice(null);
                      setAsking({
                        ...value,
                        nullable: false,
                        ...BOUNDS[value.unit],
                        pair: pairOf(surcharge, value.setting),
                      });
                    }
                  : undefined
              }
            />
          ))}
        </div>
      )}
      <p className="text-sm text-muted">{t("stays")}</p>
      {canReadSettings(role) ? (
        <p>
          <Link href="/parametres?onglet=demandes" className={LINK}>
            {t("requests")}
          </Link>
        </p>
      ) : null}
      <ConfirmDialog
        destructive={switching?.active === true}
        open={switching !== null}
        title={switching ? t(switching.active ? "offTitle" : "onTitle", { name }) : ""}
        confirm={t(switching?.active ? "switchOff" : "switchOn")}
        cancel={t("cancel")}
        sending={t("sending")}
        busy={step.busy}
        error={step.error}
        onConfirm={() => switching && void confirm(switching)}
        onClose={close}
      >
        {switching ? (
          <p>
            {t(
              switching.active ? "offText" : switching.code === "night" ? "onNightText" : "onText",
            )}
          </p>
        ) : null}
      </ConfirmDialog>
      <RequestDialog
        target={asking}
        onClose={(sent, stale) => {
          if ((sent || stale) && asking)
            focusBack({
              opener: `[data-focus="ask:${asking.setting}"]`,
              card: `[data-surcharge="${asking.setting.split("_")[0]}"]`,
            });
          setAsking(null);
          if (sent) changed(request("done"));
          else if (stale) changed(null);
        }}
      />
    </div>
  );
}

function SurchargeCard({
  surcharge,
  onSwitch,
  onAsk,
}: {
  surcharge: Surcharge;
  onSwitch?: () => void;
  onAsk?: (value: SurchargeValue) => void;
}) {
  const t = useTranslations("backoffice.pricing.surcharges");
  const names = useTranslations("backoffice.audit.settings");
  const settingName = useSettingName();
  const name = names(surcharge.code);
  const id = `surcharge-${surcharge.code}`;
  const blocked = !surcharge.active && !isComplete(surcharge);
  return (
    <Card
      as="section"
      flush
      aria-labelledby={id}
      data-surcharge={surcharge.code}
      className="flex min-w-0 flex-col"
    >
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        <h2 id={id} className="text-h4">
          {name}
        </h2>
        <Badge tone={surcharge.active ? "success" : "neutral"}>
          {t(surcharge.active ? "on" : "off")}
        </Badge>
      </div>
      <ul className="flex-1">
        {surchargeValues(surcharge).map((value) => (
          <li
            key={value.setting}
            className="flex flex-col gap-2 border-b border-row-line px-5 py-3 last:border-b-0"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-4">
              <span className="text-sm text-muted">{t(labelOf(value))}</span>
              <span className="ms-auto font-semibold text-ink">
                <Value value={value} />
              </span>
            </div>
            {onAsk ? (
              <Button
                size="sm"
                variant="ghost"
                className="self-end"
                data-focus={`ask:${value.setting}`}
                aria-label={t("askOf", { name: settingName(value.setting) })}
                onClick={() => onAsk(value)}
              >
                {t("ask")}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {onSwitch ? (
        <div className="flex flex-col gap-2 border-t border-line p-5">
          {blocked ? (
            <p id={`${id}-missing`} className="text-2xs text-muted">
              {t("missing")}
            </p>
          ) : null}
          <Button
            variant={surcharge.active ? "danger" : "secondary"}
            fullWidth
            disabled={blocked}
            aria-describedby={blocked ? `${id}-missing` : undefined}
            data-focus={`switch:${surcharge.code}`}
            aria-label={t(surcharge.active ? "switchOffOf" : "switchOnOf", { name })}
            onClick={onSwitch}
          >
            {t(surcharge.active ? "switchOff" : "switchOn")}
          </Button>
        </div>
      ) : null}
    </Card>
  );
}

const labelOf = (value: SurchargeValue) =>
  value.setting.endsWith("ceiling_millimes")
    ? "ceiling"
    : value.setting === "night_start_hour"
      ? "start"
      : value.setting === "night_end_hour"
        ? "end"
        : "amount";

/** A value GOFAST has not given stays a visible placeholder. */
function Value({ value }: { value: SurchargeValue }) {
  const t = useTranslations("backoffice.pricing.surcharges");
  if (value.value === null)
    return (
      <Ltr>
        {t(
          value.unit === "hour"
            ? "noHour"
            : value.setting.endsWith("ceiling_millimes")
              ? "noCeiling"
              : "noAmount",
        )}
      </Ltr>
    );
  if (value.unit === "millimes") return <Money millimes={value.value} />;
  return <span>{t.rich("hour", { n: () => <Ltr>{value.value}</Ltr> })}</span>;
}
