"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Ltr } from "@fastgo/ui";
import { fetchIntegrity, type AuditIntegrity } from "@/lib/audit";
import { createApiClient } from "@/lib/api";
import { DateTime, ltrNumber } from "../format";
import { Loading } from "../orders/read-states";
import { useRead } from "../orders/use-read";

/** The check recomputes the whole log, so it gets its own client with a long timeout and never holds the list. */
const INTEGRITY_TIMEOUT_MS = 70_000;

export function IntegrityCard() {
  const t = useTranslations("backoffice.audit.integrity");
  const [client] = useState(() => createApiClient({ timeoutMs: INTEGRITY_TIMEOUT_MS }));
  const { answer, reload } = useRead(() => fetchIntegrity(client), "audit-integrity");
  return (
    <Card as="section" aria-labelledby="integrity-title" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="integrity-title" className="text-h4">
          {t("title")}
        </h2>
        {answer ? (
          <Button size="sm" variant="secondary" onClick={reload}>
            {t("again")}
          </Button>
        ) : null}
      </div>
      {answer === null ? (
        <Loading>{t("checking")}</Loading>
      ) : answer.status !== "ok" ? (
        <Alert tone="error">{t("failed")}</Alert>
      ) : (
        <Result check={answer.item} />
      )}
    </Card>
  );
}

function Result({ check }: { check: AuditIntegrity }) {
  const t = useTranslations("backoffice.audit.integrity");
  const problem = check.first_problem;
  const id = () => (
    <Ltr mono className="break-all">
      {problem?.event_id}
    </Ltr>
  );
  return (
    <>
      {check.status === "intact" ? (
        <Alert tone="success">{t("intact")}</Alert>
      ) : (
        <Alert tone="error">
          <p className="font-semibold">{t("broken")}</p>
          <p>{t.rich("altered", { n: () => <Ltr>{check.altered}</Ltr> })}</p>
          <p>{t.rich("missing", { n: () => <Ltr>{check.missing}</Ltr> })}</p>
          <p>{t.rich("brokenLinks", { n: () => <Ltr>{check.broken_links}</Ltr> })}</p>
          {problem ? (
            <p>
              {problem.link === null
                ? t.rich("firstUnlinked", { kind: t(`kinds.${problem.kind}`), id })
                : t.rich("firstLinked", {
                    kind: t(`kinds.${problem.kind}`),
                    link: () => <Ltr>{problem.link}</Ltr>,
                    id,
                  })}
            </p>
          ) : null}
        </Alert>
      )}
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
        <span>{t.rich("checked", { count: check.events, n: ltrNumber })}</span>
        <span>{t.rich("waiting", { count: check.waiting, n: ltrNumber })}</span>
        <span>{t.rich("checkedAt", { time: () => <DateTime value={check.checked_at} /> })}</span>
      </p>
    </>
  );
}
