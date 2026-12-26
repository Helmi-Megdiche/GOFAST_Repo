"use client";

import { useTranslations } from "next-intl";
import {
  CLAIM_CATEGORIES,
  hasReportDelay,
  isClaimCategory,
  type BackofficeRole,
} from "@fastgo/domain";
import { Alert, Button, Field, KeyValue, Select } from "@fastgo/ui";
import { DateTime, Name } from "@/components/format";
import {
  PRIORITIES,
  canAssignAnyone,
  fetchAssignees,
  updateTicket,
  type Ticket,
  type TicketChange,
} from "@/lib/claims";
import { useSession } from "../session";
import { useRead } from "../orders/use-read";
import { PriorityBadge, SideCard, useCategoryLabel, useClaimStep } from "./shared";
import { useToDatedDialog } from "./to-dated-dialog";

/** Priority, subject, who has it, resolve and reopen (R804). `can_act` decides whether there are controls at all. */
export function ActionsCard({
  ticket,
  role,
  onChanged,
}: {
  ticket: Ticket;
  role: BackofficeRole;
  onChanged: () => void;
}) {
  const t = useTranslations("backoffice.claims");
  const category = useCategoryLabel();
  const { state } = useSession();
  const me = state.phase === "ready" ? (state.me?.user_id ?? null) : null;
  const { busy, error, run } = useClaimStep<Ticket>();
  const toDated = useToDatedDialog(ticket, onChanged);
  async function change(body: TicketChange) {
    const done = await run(
      `${ticket.ref} ${JSON.stringify(body)}`,
      (client) => updateTicket(client, ticket.ref, body),
      onChanged,
    );
    if (done) onChanged();
  }
  const anyone = canAssignAnyone(role);
  const assignee = ticket.assignee ? (
    <Name>{ticket.assignee.name ?? t("unnamed")}</Name>
  ) : (
    t("unassigned")
  );
  const facts = [
    ...(ticket.can_act
      ? []
      : [
          { term: t("actions.priority"), value: <PriorityBadge priority={ticket.priority} /> },
          { term: t("actions.category"), value: category(ticket.category) },
        ]),
    ...(ticket.can_act && anyone ? [] : [{ term: t("actions.assignee"), value: assignee }]),
  ];
  return (
    <SideCard title={t("actions.title")}>
      {ticket.can_act ? (
        <>
          <Field label={t("actions.priority")}>
            <Select
              value={ticket.priority}
              disabled={busy}
              onChange={(e) =>
                void change({ priority: PRIORITIES.find((p) => p === e.target.value) })
              }
            >
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {t(`priority.${p}`)}
                </option>
              ))}
            </Select>
          </Field>
          {ticket.contact ? null : (
            <Field label={t("actions.category")}>
              <Select
                value={ticket.category}
                disabled={busy}
                onChange={(e) => {
                  const picked = e.target.value;
                  // R801: with no finding stored, a damage or a loss asks for it first.
                  if (hasReportDelay(picked) && !ticket.found_on) toDated.ask(picked, e.target);
                  else void change({ category: picked });
                }}
              >
                {isClaimCategory(ticket.category) ? null : (
                  <option value={ticket.category}>{ticket.category}</option>
                )}
                {CLAIM_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {category(c)}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {anyone ? (
            <Assignee
              current={ticket.assignee}
              busy={busy}
              onPick={(id) => void change({ assignee_id: id })}
            />
          ) : null}
        </>
      ) : null}
      {facts.length ? <KeyValue items={facts} /> : null}
      {ticket.reopenable_until ? (
        <p className="text-sm text-muted">
          {t.rich("actions.reopenableUntil", {
            date: () => <DateTime value={ticket.reopenable_until!} style="date" />,
          })}
        </p>
      ) : null}
      {ticket.can_act ? (
        <div className="flex flex-wrap gap-2">
          {!anyone && me && ticket.assignee?.id !== me ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void change({ assignee_id: me })}
            >
              {t("actions.take")}
            </Button>
          ) : null}
          {!anyone && me && ticket.assignee?.id === me ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void change({ assignee_id: null })}
            >
              {t("actions.release")}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={ticket.state === "resolved" ? "secondary" : "primary"}
            disabled={busy}
            aria-busy={busy}
            onClick={() =>
              void change({ state: ticket.state === "resolved" ? "open" : "resolved" })
            }
          >
            {t(ticket.state === "resolved" ? "actions.reopen" : "actions.resolve")}
          </Button>
        </div>
      ) : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      {toDated.dialog}
    </SideCard>
  );
}

function Assignee({
  current,
  busy,
  onPick,
}: {
  current: Ticket["assignee"];
  busy: boolean;
  onPick: (id: string | null) => void;
}) {
  const t = useTranslations("backoffice.claims");
  const { answer } = useRead(fetchAssignees, "claim assignees");
  const people = answer?.status === "ok" ? answer.item : [];
  return (
    <Field label={t("actions.assignee")}>
      <Select
        value={current?.id ?? ""}
        disabled={busy || answer?.status !== "ok"}
        onChange={(e) => onPick(e.target.value || null)}
      >
        <option value="">{t("unassigned")}</option>
        {current && !people.some((p) => p.id === current.id) ? (
          <option value={current.id}>{current.name ?? t("unnamed")}</option>
        ) : null}
        {people.map((person) => (
          <option key={person.id} value={person.id}>
            {person.name ?? t("unnamed")}
          </option>
        ))}
      </Select>
    </Field>
  );
}
