"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Textarea } from "@fastgo/ui";
import {
  NOTES_PER_ORDER,
  NOTE_MAX_CHARS,
  addOrderNote,
  fetchOrderNotes,
  noteProblem,
  type NoteRefusal,
  type OrderNote,
} from "@/lib/order-notes";
import { DateTime } from "../format";
import { useStepWith } from "../use-step";
import { Loading, ReadError } from "./read-states";
import { useRead } from "./use-read";

/**
 * ZB7 BO-08 (mockup A03 "Note interne"): the staff's notes on the order, for everyone who opens it (DR03). A note is added, never changed
 * or removed. Its own read, so its failure stays in this card. A refusal or a cut keeps the text; the retry of the same text keeps its key.
 */
export function OrderNotes({
  orderId,
  text,
  setText,
}: {
  orderId: string;
  /** What is typed. The screen holds it: the order is read again after a confirm or a cancel, and this card is drawn anew. */
  text: string;
  setText: (text: string) => void;
}) {
  const t = useTranslations("backoffice.orders.detail.notes");
  const { answer, reload } = useRead(
    (client) => fetchOrderNotes(client, orderId),
    `order-notes:${orderId}`,
  );
  const [problem, setProblem] = useState<ReturnType<typeof noteProblem>>(null);
  const [added, setAdded] = useState(false);
  const message = (refusal: NoteRefusal | "unavailable") =>
    t(`errors.${refusal}`, {
      max: String(refusal === "tooManyNotes" ? NOTES_PER_ORDER : NOTE_MAX_CHARS),
    });
  const { busy, error, setError, run } = useStepWith<{ id: string }, NoteRefusal>(message);
  // A ref, not `busy`: two clicks in the same tick must not add two notes.
  const sending = useRef(false);

  async function add() {
    if (sending.current) return;
    setAdded(false);
    setError(null);
    const found = noteProblem(text);
    setProblem(found);
    if (found) return;
    sending.current = true;
    // Sent trimmed, as the server keeps it: the route's `maxLength` then counts what the form counted.
    const body = text.trim();
    const note = await run(`${orderId} ${body}`, (client, key) =>
      addOrderNote(client, orderId, body, key),
    );
    sending.current = false;
    if (!note) return;
    setText("");
    setAdded(true);
    reload();
  }

  return (
    <Card as="section" aria-labelledby="notes-title" className="flex flex-col gap-3">
      <h2 id="notes-title" className="text-h4">
        {t("title")}
      </h2>
      <div className="flex flex-col gap-2">
        <Field
          label={<span className="sr-only">{t("label")}</span>}
          error={problem ? message(problem) : undefined}
        >
          <Textarea
            dir="auto"
            placeholder={t("placeholder")}
            readOnly={busy}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setProblem(null);
              setAdded(false);
            }}
          />
        </Field>
        {error ? <Alert tone="error">{error}</Alert> : null}
        <Button
          size="sm"
          variant="secondary"
          className="self-end"
          aria-busy={busy}
          aria-disabled={busy}
          onClick={() => void add()}
        >
          {t("add")}
        </Button>
        <p role="status" className="sr-only">
          {added ? t("added") : ""}
        </p>
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : answer.items.length === 0 ? (
        <p className="text-sm text-muted">{t("empty")}</p>
      ) : (
        <ul aria-label={t("listLabel")} className="flex flex-col divide-y divide-row-line">
          {answer.items.map((note) => (
            <Note key={note.id} note={note} />
          ))}
        </ul>
      )}
    </Card>
  );
}

function Note({ note }: { note: OrderNote }) {
  const t = useTranslations("backoffice.orders.detail.notes");
  const date = () => <DateTime value={note.created_at} />;
  return (
    <li className="flex flex-col gap-1 py-3 last:pb-0">
      <p dir="auto" className="text-start text-sm wrap-anywhere whitespace-pre-wrap">
        {note.text}
      </p>
      <p className="text-2xs text-muted">
        {note.author_name === null
          ? date()
          : t.rich("by", { name: () => <bdi>{note.author_name}</bdi>, date })}
      </p>
    </li>
  );
}
