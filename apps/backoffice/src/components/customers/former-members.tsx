"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { formatPhone } from "@fastgo/domain";
import { Alert, Button, Card, Checkbox, Dialog, Ltr } from "@fastgo/ui";
import {
  closeFormerMember,
  formerMemberMoved,
  type CustomerRecord,
  type CustomerRefusal,
} from "@/lib/customers";
import { DateTime, Name } from "../format";
import { useStepWith } from "../use-step";

type Former = NonNullable<CustomerRecord["former_members"]>[number];

export type FormerMemberSteps = {
  onOpen: () => void;
  onDone: () => void;
  onMoved: (message: string) => void;
  /** Dismissed after an answer that never came: the account may have been closed all the same. */
  onLost: () => void;
};

/** How a person is named in the button and the dialog: they may never have given a name. */
const calledBy = (p: Former) =>
  p.name ?? (p.phone ? formatPhone(p.phone) || p.phone : (p.email ?? "–"));

/**
 * QH2 (R105): the people removed from a company, and the closing of their account when they ask. The API gives the list to Admin only.
 * It cannot be undone: a box must be ticked, and the focus starts on "Annuler". A blocking refusal keeps the dialog; an account already
 * closed (also after a lost answer) or a person who is a member again closes it and the record is read again. So does dismissing it after a
 * lost answer, with nothing said.
 */
export function FormerMembers({
  record,
  onOpen,
  onDone,
  onMoved,
  onLost,
}: { record: CustomerRecord } & FormerMemberSteps) {
  const t = useTranslations("backoffice.client.formerMembers");
  const errors = useTranslations("backoffice.customers.errors");
  const text = (refusal: CustomerRefusal | "unavailable") =>
    refusal === "closed" ? t("alreadyClosed") : errors(refusal);
  const step = useStepWith<CustomerRecord, CustomerRefusal>(text);
  // The person the dialog was opened for: it stays when the record moves under it.
  const [opened, setOpened] = useState<Former | null>(null);
  const [asked, setAsked] = useState(false);
  const [missing, setMissing] = useState(false);
  const lost = useRef(false);
  const titleId = useId();
  const cancelId = useId();
  const askedId = useId();
  const people = record.former_members ?? [];
  // After the dialog's own effect: `showModal` would leave the focus on the box, the first control.
  useEffect(() => {
    if (opened) document.getElementById(cancelId)?.focus();
  }, [opened, cancelId]);
  const close = () => {
    setOpened(null);
    setAsked(false);
    setMissing(false);
    step.setError(null);
    lost.current = false;
  };
  const dismiss = () => {
    const unsure = lost.current;
    close();
    if (unsure) onLost();
  };
  async function submit() {
    if (!opened) return;
    setMissing(!asked);
    if (!asked) return;
    const done = await step.run(
      opened.account_id,
      async (client) => {
        const answer = await closeFormerMember(client, record.id, opened.account_id);
        if (answer.status === "unavailable") lost.current = true;
        return answer;
      },
      (refusal) => {
        if (!formerMemberMoved(refusal)) return;
        close();
        onMoved(text(refusal));
      },
    );
    if (!done) return;
    close();
    onDone();
  }
  return (
    <>
      {people.length > 0 ? (
        <Card as="section" aria-labelledby={titleId} className="flex min-w-0 flex-col gap-3">
          <h2 id={titleId} className="text-h4">
            {t("title")}
          </h2>
          <p className="text-sm text-muted">{t("text")}</p>
          <ul className="flex flex-col divide-y divide-line">
            {people.map((person) => (
              <li
                key={person.account_id}
                className="flex flex-wrap items-end justify-between gap-3 py-3 break-words"
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-semibold">
                    <Name>{person.name ?? "–"}</Name>
                  </span>
                  {person.phone ? (
                    <span className="self-start">
                      <Ltr>{formatPhone(person.phone) || person.phone}</Ltr>
                    </span>
                  ) : null}
                  {person.email ? (
                    <span className="self-start text-sm break-all text-muted">
                      <Ltr>{person.email}</Ltr>
                    </span>
                  ) : null}
                  <span className="text-sm text-muted">
                    {t.rich("removed", {
                      date: () => <DateTime value={person.removed_at} style="date" />,
                    })}
                  </span>
                </span>
                <Button
                  variant="danger"
                  size="sm"
                  aria-label={t("closeName", { name: calledBy(person) })}
                  onClick={() => {
                    setOpened(person);
                    onOpen();
                  }}
                >
                  {t("close")}
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      <Dialog
        open={opened !== null}
        onClose={dismiss}
        locked={step.busy}
        title={t.rich("dialogTitle", {
          // Isolated: a Latin name ending in a dot must not take the Arabic question mark's side.
          name: () => <Name>{opened ? calledBy(opened) : ""}</Name>,
        })}
        actions={
          <>
            <Button id={cancelId} type="submit" variant="ghost" disabled={step.busy}>
              {t("cancel")}
            </Button>
            <Button
              variant="danger"
              onClick={() => void submit()}
              disabled={step.busy}
              aria-busy={step.busy}
            >
              {step.busy ? t("sending") : t("confirm")}
            </Button>
          </>
        }
      >
        {opened ? (
          <div className="flex flex-col gap-4 text-start">
            <p>{t("dialogText")}</p>
            <Checkbox
              id={askedId}
              label={t("asked")}
              required
              checked={asked}
              disabled={step.busy}
              error={missing ? t("askedMissing") : undefined}
              onChange={(e) => {
                setAsked(e.target.checked);
                setMissing(false);
              }}
            />
            {step.error ? <Alert tone="error">{step.error}</Alert> : null}
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
