"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { DateTime, Name } from "@/components/format";
import { FileTile } from "./file-tile";
import type { TicketMessage } from "@/lib/claims";

type Kind = "client" | "contact" | "note" | "answer";

const BOX: Record<Kind, string> = {
  client: "border-line bg-fill-subtle",
  contact: "border-line bg-fill-subtle",
  note: "border-warning bg-warning-light",
  answer: "border-orange bg-orange-light",
};

const kindOf = (m: TicketMessage): Kind =>
  m.internal ? "note" : m.author === "staff" ? "answer" : m.author;

export function Thread({ ticketRef, messages }: { ticketRef: string; messages: TicketMessage[] }) {
  const t = useTranslations("backoffice.claims");
  const name = (chunk: string | null): (() => ReactNode) =>
    function who() {
      return <Name>{chunk ?? t("unnamed")}</Name>;
    };
  return (
    <ol aria-label={t("thread.label")} className="flex flex-col gap-3">
      {messages.map((message) => {
        const kind = kindOf(message);
        return (
          <li
            key={message.id}
            data-message={kind}
            className={`rounded-lg border px-4 py-3 ${BOX[kind]}`}
          >
            <p className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-muted">
              <span>{t.rich(`thread.${kind}`, { name: name(message.author_name) })}</span>
              <DateTime value={message.created_at} />
            </p>
            <p dir="auto" className="mt-1 break-words whitespace-pre-wrap">
              {message.body}
            </p>
            {message.attachments.length ? (
              <ul aria-label={t("files.listLabel")} className="mt-3 flex flex-wrap gap-2">
                {message.attachments.map((file) => (
                  <li key={file.id} className="flex w-full max-w-xs min-w-0">
                    <FileTile ticketRef={ticketRef} file={file} />
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
