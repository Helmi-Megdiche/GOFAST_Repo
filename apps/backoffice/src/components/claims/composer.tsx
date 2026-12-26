"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CLAIM_MESSAGE_MAX_CHARS, claimMessageProblem } from "@fastgo/domain";
import { Alert, Button, Checkbox, Chip, Field, Textarea } from "@fastgo/ui";
import { sendMessage, type MessageInput, type Ticket } from "@/lib/claims";
import { AttachButton, AttachHint, ComposerFileList, useComposerFiles } from "./composer-files";
import { useClaimStep } from "./shared";
import { TemplatePicker } from "./template-picker";

type Mode = "reply" | "note";

/**
 * The box under the messages. A resolved claim (R804) and a contact request take internal notes only. A refusal or a cut keeps the text
 * and the files; the retry of the same content keeps its key (R202).
 */
export function Composer({ ticket, onChanged }: { ticket: Ticket; onChanged: () => void }) {
  const t = useTranslations("backoffice.claims.composer");
  const [mode, setMode] = useState<Mode>("reply");
  const [text, setText] = useState("");
  const [awaits, setAwaits] = useState(false);
  const [picking, setPicking] = useState(false);
  const [problem, setProblem] = useState<ReturnType<typeof claimMessageProblem>>(null);
  const [stopped, setStopped] = useState(false);
  const files = useComposerFiles();
  const hintId = useId();
  const attachBox = useRef<HTMLDivElement>(null);
  const { busy, error, run } = useClaimStep<{ id: string }>();
  const noteOnly = ticket.contact !== null || ticket.state === "resolved";
  // An answer already started when a colleague resolves the claim (seen live) stays an answer, held until the claim is reopened or the
  // person makes it a note: it never becomes one by itself.
  const held =
    ticket.state === "resolved" &&
    ticket.contact === null &&
    mode === "reply" &&
    (text !== "" || files.files.length > 0);
  const shown: Mode = noteOnly && !held ? "note" : mode;
  // Shown with a kept text once the person may no longer write; `can_act` is false on an archived claim.
  const closed = !ticket.can_act;
  if (closed && !text && !error && !files.files.length) return null;

  // What is typed or attached stays what it was typed as, when a resolved claim is reopened (T30).
  const type = (value: string) => {
    setMode(shown);
    setText(value);
    setProblem(null);
  };
  async function send() {
    const found = claimMessageProblem(text);
    setProblem(found);
    setMode(shown);
    // Never sent without a file that was picked.
    setStopped(files.failed);
    if (found || files.failed || files.uploading) return;
    const body: MessageInput = {
      message: text,
      ...(files.ids.length ? { attachment_ids: files.ids } : {}),
      ...(shown === "note" ? { internal: true } : awaits ? { awaits_client: true } : {}),
    };
    const sent = await run(
      `${ticket.ref} ${JSON.stringify(body)}`,
      (client, key) => sendMessage(client, ticket.ref, body, key),
      (refusal) => {
        if (refusal === "attachmentNotFound") files.expire();
        // Said by the error: the text can only be a note now.
        if (refusal === "resolved") setMode("note");
        onChanged();
      },
    );
    if (!sent) return;
    setText("");
    setAwaits(false);
    files.clear();
    onChanged();
  }

  return (
    <div className="flex flex-col gap-3 border-t border-line pt-4">
      {closed ? <Alert tone="info">{t("closed")}</Alert> : null}
      {!closed && ticket.contact ? <p className="text-sm text-muted">{t("contactOnly")}</p> : null}
      {!closed && held ? <Alert tone="warning">{t("resolvedOnly")}</Alert> : null}
      {!closed && !ticket.contact && noteOnly && !held ? (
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
          // The box keeps the kind it had when it was entered: a claim reopened meanwhile never makes a note an answer (T30).
          onFocus={() => setMode(shown)}
          onChange={(e) => type(e.target.value)}
          className={shown === "note" ? "border-warning bg-warning-light" : ""}
        />
      </Field>
      <ComposerFileList
        state={files}
        toClient={shown === "reply" && !closed}
        readOnly={closed}
        disabled={busy}
        onControlGone={() => attachBox.current?.querySelector("button")?.focus()}
      />
      {stopped && files.failed ? <Alert tone="error">{t("filesFirst")}</Alert> : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div className="flex flex-wrap items-center gap-3">
        {closed ? null : (
          <AttachButton
            boxRef={attachBox}
            hintId={hintId}
            disabled={busy}
            onOpen={() => setMode(shown)}
            onPick={(picked) => {
              setMode(shown);
              setStopped(false);
              files.add(picked);
            }}
          />
        )}
        {shown === "reply" && !closed ? (
          <Checkbox
            label={t("awaits")}
            checked={awaits}
            onChange={(e) => setAwaits(e.target.checked)}
          />
        ) : null}
        <Button
          className="ms-auto"
          onClick={() => void send()}
          disabled={busy || closed || held || files.uploading}
          aria-busy={busy}
        >
          {t(shown === "note" ? "addNote" : "send")}
        </Button>
      </div>
      {closed ? null : <AttachHint id={hintId} />}
    </div>
  );
}
