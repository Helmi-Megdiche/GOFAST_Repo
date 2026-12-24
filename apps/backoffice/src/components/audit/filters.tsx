"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Chip, Field, Input, Select, type InputProps } from "@fastgo/ui";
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
  onChange: (filters: AuditFilterState, typing?: boolean) => void;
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
          <DateInput
            value={from}
            max={today}
            onCommit={(day) => onChange({ ...filters, from: day }, true)}
          />
        </Field>
        <Field label={t("to")} error={error("to")}>
          <DateInput value={to} onCommit={(day) => onChange({ ...filters, to: day }, true)} />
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

/** While typed, the year reads 0002, 0020, 0202: only a day from this one on is used at once, anything else when the field is left. */
const FIRST_DAY = "2000-01-01";

/** A day that can be typed: the field keeps its own draft while it has the focus, and the address follows it. */
export function DateInput({
  value,
  onCommit,
  ...field
}: Omit<InputProps, "value" | "type" | "onChange" | "onFocus" | "onBlur"> & {
  value: string;
  onCommit: (day: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [seen, setSeen] = useState(value);
  const [focused, setFocused] = useState(false);
  const [typed, setTyped] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const commit = (day: string) => {
    setSent(day);
    onCommit(day);
  };
  if (value !== seen) {
    setSeen(value);
    // Not the day sent from here: Back changed the address, and what was typed before no longer counts.
    if (value !== sent) setTyped(false);
    if (!focused) setDraft(value);
  }
  return (
    <Input
      {...field}
      type="date"
      value={draft}
      onFocus={() => setFocused(true)}
      onChange={(e) => {
        setDraft(e.target.value);
        setTyped(true);
        if (e.target.value >= FIRST_DAY) commit(e.target.value);
      }}
      onBlur={() => {
        setFocused(false);
        setTyped(false);
        // Not typed: the address changed under the focus (Back), and it wins.
        if (!typed) setDraft(value);
        else if (draft !== value) commit(draft);
      }}
    />
  );
}
