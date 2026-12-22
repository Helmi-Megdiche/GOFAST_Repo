"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { CLAIM_MESSAGE_MAX_CHARS, claimMessageProblem } from "@fastgo/domain";
import { Alert, Button, Checkbox, Chip, Field, Textarea } from "@fastgo/ui";
import { sendMessage, type MessageInput, type Ticket } from "@/lib/claims";
import { useClaimStep } from "./shared";
import { TemplatePicker } from "./template-picker";

type Mode = "reply" | "note";

/**
 * The box under the messages. A resolved claim (R804) and a contact request take internal notes only. A refusal or a cut keeps the text;
 * the retry of the same content keeps its key (R202).
 */
export function Composer({ ticket, onChanged }: { ticket: Ticket; onChanged: () => void }) {
  const t = useTranslations("backoffice.claims.composer");
  const [mode, setMode] = useState<Mode>("reply");
  const [text, setText] = useState("");
  const [awaits, setAwaits] = useState(false);
  const [picking, setPicking] = useState(false);
  const [problem, setProblem] = useState<ReturnType<typeof claimMessageProblem>>(null);
  const { busy, error, run } = useClaimStep<{ id: string }>();
  const noteOnly = ticket.contact !== null || ticket.state === "resolved";
  const shown: Mode = noteOnly ? "note" : mode;
  // Shown with a kept text once the person may no longer write; `can_act` is false on an archived claim.
  const closed = !ticket.can_act;
  if (closed && !text && !error) return null;

  // What is typed stays what it was typed as, when a resolved claim is reopened.
  const type = (value: string) => {
    setMode(shown);
    setText(value);
    setProblem(null);
  };
  async function send() {
    const found = claimMessageProblem(text);
    setProblem(found);
    setMode(shown);
    if (found) return;
    const body: MessageInput = {
      message: text,
      ...(shown === "note" ? { internal: true } : awaits ? { awaits_client: true } : {}),
    };
    const sent = await run(
      `${ticket.ref} ${JSON.stringify(body)}`,
      (client, key) => sendMessage(client, ticket.ref, body, key),
      onChanged,
    );
    if (!sent) return;
    setText("");
    setAwaits(false);
    onChanged();
  }

  return (
    <div className="flex flex-col gap-3 border-t border-line pt-4">
      {closed ? <Alert tone="info">{t("closed")}</Alert> : null}
      {!closed && ticket.contact ? <p className="text-sm text-muted">{t("contactOnly")}</p> : null}
      {!closed && !ticket.contact && noteOnly ? (
        <p className="text-sm text-muted">{t("resolvedOnly")}</p>
      ) : null}
      {closed ? null : (
        <div role="group" aria-label={t("modes")} className="flex flex-wrap gap-2">
          {noteOnly ? null : (
            <Chip aria-pressed={shown === "reply"} onClick={() => setMode("reply")}>
              {t("reply")}
            </Chip>
          )}
          <Chip aria-pressed={shown === "note"} onClick={() => setMode("note")}>
            {t("note")}
          </Chip>
          {noteOnly ? null : (
            <Chip data-templates aria-expanded={picking} onClick={() => setPicking(!picking)}>
              {t("templates")}
            </Chip>
          )}
        </div>
      )}
      {picking && !closed && !noteOnly ? (
        <TemplatePicker
          locale={ticket.customer?.locale ?? "fr"}
          onPick={(body) => {
            type(text ? `${text}\n${body}` : body);
            setPicking(false);
          }}
        />
      ) : null}
      <Field
        label={t(shown === "note" ? "noteLabel" : "replyLabel")}
        error={
          problem === "minLength"
            ? t("required")
            : problem === "maxLength"
              ? t("tooLong", { max: String(CLAIM_MESSAGE_MAX_CHARS) })
              : problem
                ? t("invalidText")
                : undefined
        }
      >
        <Textarea
          dir="auto"
          readOnly={closed || busy}
          value={text}
          onChange={(e) => type(e.target.value)}
          className={shown === "note" ? "border-warning bg-warning-light" : ""}
        />
      </Field>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {shown === "reply" && !closed ? (
          <Checkbox
            label={t("awaits")}
            checked={awaits}
            onChange={(e) => setAwaits(e.target.checked)}
          />
        ) : (
          <span />
        )}
        <Button onClick={() => void send()} disabled={busy || closed} aria-busy={busy}>
          {t(shown === "note" ? "addNote" : "send")}
        </Button>
      </div>
    </div>
  );
}
