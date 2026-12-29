"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button, Card, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import type { ListAnswer } from "@/lib/answers";
import { fetchStatements, removeStatement, type BankStatement } from "@/lib/bank-statements";
import { ConfirmDialog } from "../confirm-dialog";
import { DateOnly, DateTime, ltrNumber, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { Loading, ReadError } from "../orders/read-states";
import { useBankStep } from "./shared";

/** The imported files, newest first. Only the last one of an account can be removed (the server says which: `removable`). */
export function FilesCard({
  answer,
  onRetry,
  onRemoved,
}: {
  answer: ListAnswer<BankStatement> | null;
  onRetry: () => void;
  onRemoved: () => void;
}) {
  const t = useTranslations("backoffice.bankStatements");
  const heading = useRef<HTMLHeadingElement>(null);
  return (
    <Card flush as="section" aria-labelledby="bank-files-title" className="flex min-w-0 flex-col">
      <h2 ref={heading} id="bank-files-title" tabIndex={-1} className="px-5 pt-5 pb-4 text-h4">
        {t("files.title")}
      </h2>
      {answer === null ? (
        <div className="border-t border-line p-5">
          <Loading>{t("loading")}</Loading>
        </div>
      ) : answer.status !== "ok" ? (
        <div className="border-t border-line p-5">
          <ReadError message={t("error")} retry={t("retry")} onRetry={onRetry} />
        </div>
      ) : (
        <Files
          answer={answer}
          onRemoved={() => {
            heading.current?.focus();
            onRemoved();
          }}
        />
      )}
    </Card>
  );
}

function Files({
  answer,
  onRemoved,
}: {
  answer: Extract<ListAnswer<BankStatement>, { status: "ok" }>;
  onRemoved: () => void;
}) {
  const t = useTranslations("backoffice.bankStatements.files");
  const paged = usePagedList(answer, fetchStatements);
  if (paged.items.length === 0)
    return <p className="border-t border-line px-5 py-6 text-muted">{t("none")}</p>;
  return (
    <div className="border-t border-line">
      <Table label={t("caption")} caption={t("caption")} stacked>
        <THead>
          <Tr>
            <Th>{t("file")}</Th>
            <Th>{t("account")}</Th>
            <Th>{t("imported")}</Th>
            <Th>{t("period")}</Th>
            <Th>{t("lines")}</Th>
            <Th>
              <span className="sr-only">{t("actions")}</span>
            </Th>
          </Tr>
        </THead>
        <TBody className="group-data-stacked/table:@max-cards:p-3">
          {paged.items.map((statement) => (
            <FileRow key={statement.id} statement={statement} onRemoved={onRemoved} />
          ))}
        </TBody>
      </Table>
      <MoreFooter
        count={paged.items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
    </div>
  );
}

function FileRow({ statement, onRemoved }: { statement: BankStatement; onRemoved: () => void }) {
  const t = useTranslations("backoffice.bankStatements.files");
  const [asking, setAsking] = useState(false);
  const step = useBankStep<true>();
  const file = () => (
    <bdi dir="ltr" className="font-semibold [overflow-wrap:anywhere]">
      {statement.file_name}
    </bdi>
  );
  return (
    <Tr data-statement={statement.id}>
      <Td label={t("file")}>{file()}</Td>
      <Td label={t("account")}>
        <Name>{statement.account}</Name>
      </Td>
      <Td label={t("imported")}>
        <span className="flex flex-col">
          <DateTime value={statement.imported_at} />
          {statement.imported_by_name ? (
            <span className="text-2xs text-muted">
              {t.rich("by", { name: () => <Name>{statement.imported_by_name}</Name> })}
            </span>
          ) : null}
        </span>
      </Td>
      <Td label={t("period")}>
        <span>
          {t.rich("range", {
            from: () => <DateOnly value={statement.first_day} />,
            to: () => <DateOnly value={statement.last_day} />,
          })}
        </span>
      </Td>
      <Td label={t("lines")}>
        <span className="flex flex-col">
          <span>{t.rich("added", { count: statement.line_count, n: ltrNumber })}</span>
          {statement.known_count > 0 ? (
            <span className="text-2xs text-muted">
              {t.rich("known", { count: statement.known_count, n: ltrNumber })}
            </span>
          ) : null}
          {statement.skipped.length > 0 ? (
            <span className="text-2xs text-muted">
              {t.rich("skipped", { count: statement.skipped.length, n: ltrNumber })}
            </span>
          ) : null}
        </span>
      </Td>
      <Td>
        {statement.removable ? (
          <Button
            size="sm"
            variant="danger"
            aria-label={t("removeOf", { name: statement.file_name })}
            onClick={() => setAsking(true)}
          >
            {t("remove")}
          </Button>
        ) : null}
        <ConfirmDialog
          destructive
          open={asking}
          title={t("removeTitle")}
          confirm={t("removeSubmit")}
          cancel={t("keep")}
          sending={t("sending")}
          busy={step.busy}
          error={step.error}
          onConfirm={() =>
            void step
              .run(statement.id, (client) => removeStatement(client, statement.id))
              .then((done) => {
                if (!done) return;
                setAsking(false);
                onRemoved();
              })
          }
          onClose={() => {
            setAsking(false);
            step.setError(null);
          }}
        >
          <p>{t.rich("removeText", { file })}</p>
        </ConfirmDialog>
      </Td>
    </Tr>
  );
}
