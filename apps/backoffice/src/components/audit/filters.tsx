"use client";

import { useTranslations } from "next-intl";
import { Alert, Chip, Field, Input, Select } from "@fastgo/ui";
import {
  defaultPeriod,
  fetchAuditChoices,
  type AuditFilterState,
  type PeriodProblem,
} from "@/lib/audit";
import { useRead } from "../orders/use-read";
import { useAuditText } from "./text";

/** Who, what type of action, and the days. The choices are those of the period. */
export function Filters({
  filters,
  today,
  problem,
  onChange,
}: {
  filters: AuditFilterState;
  today: string;
  problem: PeriodProblem | null;
  onChange: (filters: AuditFilterState) => void;
}) {
  const t = useTranslations("backoffice.audit.filters");
  const text = useAuditText();
  const { from, to, actor, action } = filters;
  const { answer } = useRead(
    async (client) =>
      problem ? { status: "notFound" as const } : fetchAuditChoices(client, from, to),
    `audit-choices:${from}:${to}`,
  );
  const choices = answer?.status === "ok" ? answer.item : null;
  const actors = choices?.actors ?? [];
  const actions = choices?.actions ?? [];
  const week = defaultPeriod(today);
  const unnamed = (id: string) => t("unnamedOption", { id: id.slice(0, 8) });
  const error = (field: "from" | "to") =>
    problem?.field === field ? t(problem.problem) : undefined;
  return (
    <div role="group" aria-label={t("label")} className="flex flex-col gap-3">
      <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label={t("user")}>
          <Select value={actor} onChange={(e) => onChange({ ...filters, actor: e.target.value })}>
            <option value="">{t("allUsers")}</option>
            {actor && !actors.some((a) => a.id === actor) ? (
              <option value={actor}>{unnamed(actor)}</option>
            ) : null}
            {actors.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name ?? unnamed(a.id)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("type")}>
          <Select value={action} onChange={(e) => onChange({ ...filters, action: e.target.value })}>
            <option value="">{t("allTypes")}</option>
            {action && !actions.includes(action) ? (
              <option value={action}>{text.action(action)}</option>
            ) : null}
            {actions.map((code) => (
              <option key={code} value={code}>
                {text.action(code)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("from")} error={error("from")}>
          <Input
            type="date"
            value={from}
            max={today}
            onChange={(e) => onChange({ ...filters, from: e.target.value })}
          />
        </Field>
        <Field label={t("to")} error={error("to")}>
          <Input
            type="date"
            value={to}
            onChange={(e) => onChange({ ...filters, to: e.target.value })}
          />
        </Field>
      </div>
      <div>
        <Chip
          aria-pressed={from === week.from && to === week.to}
          onClick={() => onChange({ ...filters, ...week })}
        >
          {t("week")}
        </Chip>
      </div>
      {answer && !problem && answer.status !== "ok" ? (
        <Alert tone="warning">{t("choicesError")}</Alert>
      ) : null}
    </div>
  );
}
