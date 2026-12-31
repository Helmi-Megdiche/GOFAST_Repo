"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import {
  Alert,
  Button,
  Card,
  Icon,
  KeyValue,
  KpiTile,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { downloadCsv } from "@/lib/data/csv";
import { errorsCsv, lineErrorKeys } from "@/lib/data/import-errors";
import type { ImportProblem, OrderImportLine, OrderImportReport } from "@/lib/data/order-import";
import type { Notice } from "./import-flow";

/** The column names of the template: the API names a missing column in English. */
const HEADERS: Record<string, string> = {
  name: "nom",
  phone: "telephone",
  address: "adresse",
  city: "ville",
  content: "contenu",
  weight_kg: "poids_kg",
};

function ProblemText({ problem }: { problem: ImportProblem }) {
  const t = useTranslations("merchantImport.errors");
  if (problem.code === "columnMissing") {
    const column = HEADERS[problem.column] ?? problem.column;
    return <>{t.rich("columnMissing", { c: () => <Ltr mono>{column}</Ltr> })}</>;
  }
  if (problem.code === "fileTooManyLines") {
    return (
      <>
        {problem.max === null
          ? t("fileTooManyLinesUnknown")
          : t("fileTooManyLines", { max: problem.max })}
      </>
    );
  }
  return <>{t(problem.code)}</>;
}

export function ImportNotice({ notice }: { notice: Notice }) {
  const t = useTranslations("merchantImport.errors");
  if (notice.problems.length === 0 && !notice.other) return null;
  return (
    <Alert tone="error">
      <span className="flex flex-col gap-1">
        {notice.problems.map((problem, index) => (
          <span key={index}>
            <ProblemText problem={problem} />
          </span>
        ))}
        {notice.other ? <span>{t(notice.other)}</span> : null}
      </span>
    </Alert>
  );
}

function useLineErrors() {
  const t = useTranslations("merchantImport");
  return (error: OrderImportLine["errors"][number]) => {
    const keys = lineErrorKeys(error);
    // A sentence of its own: it needs no column.
    if (keys.reason === "exampleLine") return t("reason.exampleLine");
    return t("lineError", {
      column: t(`field.${keys.column}`),
      reason: t(`reason.${keys.reason}`),
    });
  };
}

function RefusedTable({ lines, action }: { lines: OrderImportLine[]; action?: ReactNode }) {
  const t = useTranslations("merchantImport");
  const describe = useLineErrors();
  const title = t("refusedTitle", { count: lines.length });
  return (
    <Card flush>
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
        <h2 className="text-h4">{title}</h2>
        {action}
      </div>
      <Table label={title} caption={title} stacked>
        <THead>
          <Tr>
            <Th>{t("columns.line")}</Th>
            <Th>{t("columns.recipient")}</Th>
            <Th>{t("columns.city")}</Th>
            <Th>{t("columns.problem")}</Th>
          </Tr>
        </THead>
        <TBody>
          {lines.map((line) => (
            <Tr key={line.line} className="[&>td]:bg-danger-light">
              <Td label={t("columns.line")}>
                <Ltr>{line.line}</Ltr>
              </Td>
              <Td label={t("columns.recipient")}>
                <bdi className="break-words">{line.recipient_name}</bdi>
              </Td>
              <Td label={t("columns.city")}>
                <bdi className="break-words">{line.city}</bdi>
              </Td>
              <Td label={t("columns.problem")}>
                <span className="flex flex-col gap-0.5">
                  {line.errors.map((error, index) => (
                    <span key={index}>{describe(error)}</span>
                  ))}
                </span>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </Card>
  );
}

/** PRO-02: lines that look like orders of the last 24 h. A warning only: creating stays possible. */
function AlreadyOrdered({ lines }: { lines: OrderImportLine[] }) {
  const t = useTranslations("merchantImport");
  const flagged = lines.filter((line) => line.status === "valid" && line.already_ordered);
  if (flagged.length === 0) return null;
  return (
    <Alert tone="warning">
      <span className="flex flex-col gap-1">
        <strong>{t("alreadyOrdered", { count: flagged.length })}</strong>
        {flagged.map((line) => (
          <span key={line.line}>
            {t.rich("alreadyOrderedLine", {
              n: () => <Ltr>{line.line}</Ltr>,
              name: () => <bdi>{line.recipient_name}</bdi>,
              code: () => <Ltr mono>{line.already_ordered}</Ltr>,
            })}
          </span>
        ))}
      </span>
    </Alert>
  );
}

/** P03, R207: each surcharge in the price of every line, with its ceiling, before the merchant confirms. */
function ImportSurcharges({
  surcharges,
}: {
  surcharges: NonNullable<OrderImportReport["surcharges"]>;
}) {
  const t = useTranslations("merchantImport");
  const price = useTranslations("order.price");
  if (surcharges.length === 0) return null;
  return (
    <Alert tone="info">
      {surcharges.map((item) => (
        <span key={item.code} className="block">
          {t.rich("surcharge", {
            name: price(`surchargeNames.${item.code}`),
            amount: () => <Money millimes={item.millimes} />,
            ceiling: () => <Money millimes={item.ceiling_millimes} />,
          })}
        </span>
      ))}
    </Alert>
  );
}

/** P03, R504, R505: the fees that may be added later to each order, before the merchant confirms. */
function ImportFees({ fees }: { fees: NonNullable<OrderImportReport["announced_fees"]> }) {
  const t = useTranslations("merchantImport");
  const attempts = useTranslations("order.review.attempts");
  const value = (millimes: number) =>
    millimes === 0 ? attempts("free") : <Money millimes={millimes} />;
  return (
    <Card as="section" aria-labelledby="import-fees-title" className="flex flex-col gap-3">
      <h2 id="import-fees-title" className="text-h4">
        {attempts("title")}
      </h2>
      {/* Capped: on a wide screen an amount stays next to its label. */}
      <KeyValue
        className="max-w-md"
        items={[
          { term: attempts("newAttempt"), value: value(fees.retry_fee_millimes) },
          { term: attempts("return"), value: value(fees.return_fee_millimes) },
          { term: attempts("failedPickup"), value: value(fees.travel_fee_millimes) },
        ]}
      />
      <p className="text-sm text-muted">{t("feesNote")}</p>
    </Card>
  );
}

export function ImportReportView({
  report,
  notice,
  busy,
  lost,
  onCreate,
  onChangeFile,
}: {
  report: OrderImportReport;
  notice: Notice;
  busy: boolean;
  lost: boolean;
  onCreate: () => void;
  onChangeFile: () => void;
}) {
  const t = useTranslations("merchantImport");
  const refused = report.lines.filter((line) => line.status === "refused");

  const download = () =>
    downloadCsv(
      "erreurs-import.csv",
      errorsCsv(
        refused,
        [
          t("columns.line"),
          t("columns.recipient"),
          t("columns.city"),
          t("columns.column"),
          t("columns.error"),
        ],
        (error) => {
          const keys = lineErrorKeys(error);
          return [t(`field.${keys.column}`), t(`reason.${keys.reason}`)];
        },
      ),
    );

  return (
    <div className="flex flex-col gap-4">
      <p className="text-muted">
        <bdi dir="ltr" className="break-all">
          {report.file_name}
        </bdi>
      </p>
      <ImportNotice notice={notice} />
      {lost ? <Alert tone="warning">{t("errors.lost")}</Alert> : null}
      {/* After a lost answer the "orders of the last 24 h" may be this very import's own. */}
      {lost ? null : <AlreadyOrdered lines={report.lines} />}
      <div className="flex flex-wrap gap-3">
        <Button onClick={onCreate} disabled={busy || report.valid_count === 0} aria-busy={busy}>
          {busy ? t("creating") : lost ? t("resend") : t("create", { count: report.valid_count })}
          <Icon name="ar" />
        </Button>
        {/* After a lost answer another file could create the same orders twice. */}
        {lost ? null : (
          <Button variant="secondary" onClick={onChangeFile} disabled={busy}>
            {t("changeFile")}
          </Button>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <KpiTile label={t("ready")} value={<Ltr>{report.valid_count}</Ltr>} />
        <KpiTile
          label={t("toFix")}
          tone={report.refused_count > 0 ? "alert" : "default"}
          value={<Ltr>{report.refused_count}</Ltr>}
          detail={report.refused_count > 0 ? t("toFixDetail") : undefined}
        />
        <KpiTile
          label={t("total")}
          value={<Money millimes={report.total_millimes} />}
          detail={t("totalDetail")}
        />
      </div>
      <ImportSurcharges surcharges={report.surcharges ?? []} />
      {report.announced_fees ? <ImportFees fees={report.announced_fees} /> : null}
      {refused.length === 0 ? (
        <Alert tone="success">{t("noneRefused")}</Alert>
      ) : (
        <RefusedTable
          lines={refused}
          action={
            <Button size="sm" variant="secondary" onClick={download}>
              <Icon name="dl" size="sm" />
              {t("downloadErrors")}
            </Button>
          }
        />
      )}
    </div>
  );
}

export function ImportDone({
  report,
  onAnother,
}: {
  report: OrderImportReport;
  onAnother: () => void;
}) {
  const t = useTranslations("merchantImport");
  const orders = useTranslations("merchantOrders");
  const created = report.lines.filter((line) => line.status === "created");
  const refused = report.lines.filter((line) => line.status === "refused");
  return (
    <div className="flex flex-col gap-4">
      {created.length === 0 ? (
        <Alert tone="warning">{t("noneCreated")}</Alert>
      ) : (
        <Alert tone="success">{t("statusDone", { count: created.length })}</Alert>
      )}
      {created.length > 0 ? (
        <Card flush>
          <h2 className="px-5 py-3.5 text-h4">{t("createdTitle")}</h2>
          <Table label={t("createdTitle")} caption={t("createdTitle")} stacked>
            <THead>
              <Tr>
                <Th>{t("columns.line")}</Th>
                <Th>{t("columns.recipient")}</Th>
                <Th>{t("columns.city")}</Th>
                <Th>{t("columns.tracking")}</Th>
                <Th alignEnd>{t("columns.price")}</Th>
              </Tr>
            </THead>
            <TBody>
              {created.map((line) => (
                <Tr key={line.line}>
                  <Td label={t("columns.line")}>
                    <Ltr>{line.line}</Ltr>
                  </Td>
                  <Td label={t("columns.recipient")}>
                    <bdi>{line.recipient_name}</bdi>
                  </Td>
                  <Td label={t("columns.city")}>
                    <bdi>{line.city}</bdi>
                  </Td>
                  <Td label={t("columns.tracking")}>
                    {line.tracking_number ? (
                      <Link
                        href={`/pro/commandes/${line.tracking_number}`}
                        className="font-semibold text-orange-dark underline"
                      >
                        <Ltr mono>{line.tracking_number}</Ltr>
                      </Link>
                    ) : null}
                  </Td>
                  <Td alignEnd label={t("columns.price")}>
                    {line.price_millimes === null ? null : <Money millimes={line.price_millimes} />}
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </Card>
      ) : null}
      {refused.length > 0 ? <RefusedTable lines={refused} /> : null}
      <div className="flex flex-wrap gap-3">
        <Button onClick={onAnother}>{t("another")}</Button>
        {created.length > 0 ? (
          <Button as={Link} href="/pro/commandes" variant="secondary">
            {orders("viewOrders")}
          </Button>
        ) : null}
        <Button as={Link} href="/pro" variant="secondary">
          {t("goHome")}
        </Button>
      </div>
    </div>
  );
}
