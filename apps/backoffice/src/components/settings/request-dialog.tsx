"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Checkbox, Dialog, Field, Input, Ltr } from "@fastgo/ui";
import {
  createSettingChange,
  fetchAllPending,
  parseSettingValue,
  pendingFor,
  type SettingChange,
  type SettingChangeName,
} from "@/lib/settings";
import { Money, Name } from "../format";
import { useRead } from "../orders/use-read";
import { SettingValueText, useSettingName, useSettingStep } from "./shared";

export type RequestTarget = {
  setting: SettingChangeName;
  unit: string;
  value: number | null;
  nullable: boolean;
  minimum: number;
  maximum: number;
  /** The credit ceiling of one contract (R211). */
  contract?: { id: string; company: string };
};

type FieldProblem = "required" | "invalid" | "outOfBounds" | "unchanged";
const UNITS = [
  "millimes",
  "percent",
  "hour",
  "seconds",
  "minutes",
  "count",
  "meters",
  "hours",
  "days",
  "months",
] as const;

/**
 * "Demander un changement" (DR34, CC3), for a setting, a surcharge value or a credit ceiling. It stays mounted, so a cut keeps the key for
 * the retry (R202). `onClose(sent, stale)`: `stale` after a refusal or a cut, as the screen behind may be out of date.
 */
export function RequestDialog({
  target,
  onClose,
}: {
  target: RequestTarget | null;
  onClose: (sent: boolean, stale: boolean) => void;
}) {
  const t = useTranslations("backoffice.settings.request");
  const a = useTranslations("backoffice.settings");
  const locale = useLocale() as Locale;
  const step = useSettingStep<SettingChange>();
  const [text, setText] = useState("");
  const [off, setOff] = useState(false);
  const [problem, setProblem] = useState<FieldProblem | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLInputElement>(null);

  const close = (sent: boolean) => {
    const stale = step.error !== null;
    step.setError(null);
    setText("");
    setOff(false);
    setProblem(null);
    onClose(sent, stale);
  };
  async function submit(to: RequestTarget) {
    const parsed = parseSettingValue(text, off, { ...to, current: to.value }, locale);
    if (!parsed.ok) {
      setProblem(parsed.error === "bounds" ? "outOfBounds" : parsed.error);
      (off ? box : input).current?.focus();
      return;
    }
    setProblem(null);
    const body = {
      setting: to.setting,
      value: parsed.value,
      ...(to.contract ? { contract_id: to.contract.id } : {}),
    };
    const done = await step.run(JSON.stringify(body), (client, key) =>
      createSettingChange(client, body, key),
    );
    if (done) close(true);
  }
  return (
    <Dialog
      open={target !== null}
      onClose={() => {
        if (target) close(false);
      }}
      locked={step.busy}
      title={t("title")}
      actions={
        <>
          <Button type="submit" variant="ghost" disabled={step.busy}>
            {t("cancel")}
          </Button>
          <Button
            onClick={() => target && void submit(target)}
            disabled={step.busy}
            aria-busy={step.busy}
          >
            {step.busy ? t("sending") : t("submit")}
          </Button>
        </>
      }
    >
      {target ? (
        <div className="flex flex-col gap-4 text-start">
          <Current target={target} />
          <Field
            label={t(`label.${UNITS.find((u) => u === target.unit) ?? "number"}`)}
            required
            hint={
              target.unit === "millimes"
                ? undefined
                : t.rich("bounds", {
                    min: () => <Ltr>{target.minimum}</Ltr>,
                    max: () => <Ltr>{target.maximum}</Ltr>,
                  })
            }
            error={problem ? t(problem) : undefined}
          >
            <Input
              ref={input}
              dir="ltr"
              inputMode={target.unit === "millimes" ? "decimal" : "numeric"}
              autoComplete="off"
              disabled={off}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
          {target.nullable ? (
            <Checkbox
              ref={box}
              label={t(target.unit === "months" ? "noPeriod" : "disable")}
              checked={off}
              onChange={(e) => setOff(e.target.checked)}
            />
          ) : null}
          {target.setting === "auto_dispatch_lead_minutes" ? <p>{a("autoDispatchNote")}</p> : null}
          {target.unit === "months" ? <Alert tone="warning">{t("periodNote")}</Alert> : null}
          <p>{t("note")}</p>
          {step.error ? <Alert tone="error">{step.error}</Alert> : null}
        </div>
      ) : null}
    </Dialog>
  );
}

/** What is in force, and whether a request already waits for it. */
function Current({ target }: { target: RequestTarget }) {
  const t = useTranslations("backoffice.settings.request");
  const name = useSettingName();
  const contract = target.contract?.id ?? null;
  const { answer } = useRead(
    (client) =>
      fetchAllPending(client, {
        setting: target.setting,
        ...(contract ? { contract_id: contract } : {}),
      }),
    `pending:${target.setting}:${contract ?? ""}`,
  );
  const waiting =
    answer?.status === "ok" ? pendingFor(answer.items, target.setting, contract) : undefined;
  return (
    <>
      <p className="font-semibold text-ink">{name(target.setting)}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ink">
        {target.contract ? (
          <>
            <dt>{t("company")}</dt>
            <dd>
              <Name>{target.contract.company}</Name>
            </dd>
          </>
        ) : null}
        <dt>{t("current")}</dt>
        <dd>
          {target.contract && target.value !== null ? (
            <Money millimes={target.value} />
          ) : (
            <SettingValueText value={target.value} unit={target.unit} exact />
          )}
        </dd>
      </dl>
      {waiting ? (
        <Alert tone="warning">
          {t.rich("already", {
            value: () => <SettingValueText value={waiting.value_after} unit={waiting.unit} exact />,
          })}
        </Alert>
      ) : null}
    </>
  );
}
