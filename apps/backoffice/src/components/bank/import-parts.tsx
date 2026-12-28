"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  BANK_LIMITS,
  type BankColumns,
  type BankDateFormat,
  type BankDecimal,
  type BankDelimiter,
  type BankRead,
  type BankReadLine,
} from "@fastgo/domain";
import {
  Alert,
  Badge,
  Field,
  Input,
  Ltr,
  Select,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { summarize } from "@/lib/bank-statements";
import { DateOnly, ltrNumber, Money, SignedMoney } from "../format";

const SHOWN_ROWS = 8;
const SHOWN_SKIPPED = 20;
const SHOWN_ABOVE = 10;
const SHOWN_KNOWN = 20;
const DELIMITERS: [BankDelimiter, "semicolon" | "comma" | "tab" | "pipe"][] = [
  [";", "semicolon"],
  [",", "comma"],
  ["\t", "tab"],
  ["|", "pipe"],
];
const FORMATS: BankDateFormat[] = ["dmy", "mdy", "ymd"];

const widthOf = (rows: string[][]) =>
  Math.min(Math.max(1, ...rows.slice(0, 60).map((r) => r.length)), BANK_LIMITS.columns);

/** The names of the columns: the cell of the row above the first data line, else the column's number. */
function useColumnNames(rows: string[][], columns: BankColumns) {
  const t = useTranslations("backoffice.bankStatements.importPage");
  const header = rows[columns.first_row - 2] ?? [];
  return [...Array(widthOf(rows)).keys()].map((i) => {
    const name = header[i]?.trim().slice(0, 40);
    return name ? t("columnNamed", { number: i + 1, name }) : t("column", { number: i + 1 });
  });
}

/** The first rows of the file as they are cut, with their numbers and the header row marked. */
export function FirstRows({ rows, columns }: { rows: string[][]; columns: BankColumns }) {
  const t = useTranslations("backoffice.bankStatements.importPage");
  const headerAt = columns.first_row - 2;
  const from = Math.max(0, headerAt - (SHOWN_ROWS - 3));
  const width = widthOf(rows);
  const cells = [...Array(width).keys()];
  return (
    <div className="overflow-clip rounded-lg border border-line">
      <Table label={t("rawCaption")} caption={t("rawCaption")}>
        <THead>
          <Tr>
            <Th>{t("row")}</Th>
            {cells.map((i) => (
              <Th key={i}>{t("column", { number: i + 1 })}</Th>
            ))}
          </Tr>
        </THead>
        <TBody>
          {rows.slice(from, from + SHOWN_ROWS).map((row, index) => {
            const at = from + index;
            const header = at === headerAt;
            return (
              <Tr key={at} data-row={at + 1} tone={header ? "highlight" : "default"}>
                <Td className="py-1.5! whitespace-nowrap">
                  <Ltr mono>{at + 1}</Ltr>
                  {header ? (
                    <Badge tone="orange" className="ms-2">
                      {t("header")}
                    </Badge>
                  ) : null}
                </Td>
                {cells.map((i) => (
                  <Td
                    key={i}
                    className={`max-w-56 truncate py-1.5! ${header ? "font-semibold" : at < headerAt ? "text-muted" : ""}`}
                  >
                    <bdi>{row[i]}</bdi>
                  </Td>
                ))}
              </Tr>
            );
          })}
        </TBody>
      </Table>
    </div>
  );
}

export function ColumnChoices({
  rows,
  columns,
  onChange,
}: {
  rows: string[][];
  columns: BankColumns;
  onChange: (next: BankColumns) => void;
}) {
  const t = useTranslations("backoffice.bankStatements.importPage");
  const names = useColumnNames(rows, columns);
  // The number while it is being typed (empty, or not yet a row).
  const [first, setFirst] = useState<string | null>(null);
  const set = (patch: Partial<BankColumns>) => onChange({ ...columns, ...patch });
  const { amount } = columns;
  const column = (label: string, value: number, change: (next: number) => void) => (
    <Field label={label}>
      <Select value={value} onChange={(e) => change(Number(e.target.value))}>
        {names.map((name, i) => (
          <option key={i} value={i}>
            {name}
          </option>
        ))}
      </Select>
    </Field>
  );
  const layout = (kind: BankColumns["amount"]["kind"]) => {
    const main = amount.kind === "split" ? amount.debit : amount.column;
    const next = Math.min(main + 1, names.length - 1);
    set({
      amount:
        kind === "signed"
          ? { kind, column: main }
          : kind === "split"
            ? { kind, debit: main, credit: next }
            : { kind, column: main, direction: next },
    });
  };
  return (
    <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <Field label={t("delimiter")}>
        <Select
          value={columns.delimiter}
          onChange={(e) => set({ delimiter: e.target.value as BankDelimiter })}
        >
          {DELIMITERS.map(([value, name]) => (
            <option key={name} value={value}>
              {t(`delimiters.${name}`)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t("firstRow")}>
        <Input
          type="number"
          dir="ltr"
          min={1}
          value={first ?? columns.first_row}
          onChange={(e) => {
            setFirst(e.target.value);
            const n = Number(e.target.value);
            if (Number.isInteger(n) && n >= 1 && n <= BANK_LIMITS.characters) set({ first_row: n });
          }}
          onBlur={() => setFirst(null)}
        />
      </Field>
      {column(t("date"), columns.date, (date) => set({ date }))}
      <Field label={t("dateFormat")}>
        <Select
          value={columns.date_format}
          onChange={(e) => set({ date_format: e.target.value as BankDateFormat })}
        >
          {FORMATS.map((f) => (
            <option key={f} value={f}>
              {t(`dateFormats.${f}`)}
            </option>
          ))}
        </Select>
      </Field>
      {column(t("label"), columns.label, (label) => set({ label }))}
      <Field label={t("reference")}>
        <Select
          value={columns.reference ?? ""}
          onChange={(e) =>
            set({ reference: e.target.value === "" ? null : Number(e.target.value) })
          }
        >
          <option value="">{t("noReference")}</option>
          {names.map((name, i) => (
            <option key={i} value={i}>
              {name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t("layout")}>
        <Select
          value={amount.kind}
          onChange={(e) => layout(e.target.value as BankColumns["amount"]["kind"])}
        >
          {(["signed", "split", "direction"] as const).map((kind) => (
            <option key={kind} value={kind}>
              {t(`layouts.${kind}`)}
            </option>
          ))}
        </Select>
      </Field>
      {amount.kind === "split" ? (
        <>
          {column(t("debit"), amount.debit, (debit) => set({ amount: { ...amount, debit } }))}
          {column(t("credit"), amount.credit, (credit) => set({ amount: { ...amount, credit } }))}
        </>
      ) : (
        column(t("amount"), amount.column, (c) => set({ amount: { ...amount, column: c } }))
      )}
      {amount.kind === "direction"
        ? column(t("direction"), amount.direction, (direction) =>
            set({ amount: { ...amount, direction } }),
          )
        : null}
      <Field label={t("decimal")}>
        <Select
          value={columns.decimal}
          onChange={(e) => set({ decimal: e.target.value as BankDecimal })}
        >
          <option value=",">{t("decimals.comma")}</option>
          <option value=".">{t("decimals.dot")}</option>
        </Select>
      </Field>
    </div>
  );
}

const RowNumbers = ({ rows }: { rows: number[] }) => (
  <Ltr>
    {rows.slice(0, SHOWN_ABOVE).join(", ")}
    {rows.length > SHOWN_ABOVE ? "…" : ""}
  </Ltr>
);

/** What the choice of columns may have got wrong, before anything is sent. */
export function PreviewWarnings({
  above,
  multiline,
  dateOrder,
  wider,
  oneSide,
  decimalDoubt,
  uncertain,
  changed,
}: {
  above: number[];
  multiline: number[];
  dateOrder: boolean;
  wider: number;
  oneSide: boolean;
  decimalDoubt: boolean;
  uncertain: boolean;
  /** The decimal mark or the order of the date is not the one of the last statement. */
  changed: boolean;
}) {
  const t = useTranslations("backoffice.bankStatements.importPage");
  return (
    <>
      {uncertain ? <Alert tone="warning">{t("uncertain")}</Alert> : null}
      {oneSide ? <Alert tone="warning">{t("oneSide")}</Alert> : null}
      {decimalDoubt ? <Alert tone="warning">{t("decimalDoubt")}</Alert> : null}
      {changed ? <Alert tone="warning">{t("formatChanged")}</Alert> : null}
      {above.length > 0 ? (
        <Alert tone="warning">
          <span>
            {t.rich("rowsAbove", { count: above.length, rows: () => <RowNumbers rows={above} /> })}
          </span>
        </Alert>
      ) : null}
      {multiline.length > 0 ? (
        <Alert tone="warning">
          <span>{t.rich("multiline", { rows: () => <RowNumbers rows={multiline} /> })}</span>
        </Alert>
      ) : null}
      {dateOrder ? <Alert tone="warning">{t("dateDoubt")}</Alert> : null}
      {wider > 0 ? (
        <Alert tone="warning">
          <span>{t.rich("wider", { count: wider, n: ltrNumber })}</span>
        </Alert>
      ) : null}
    </>
  );
}

/** The lines of the file an earlier one had: not added, but shown, since one may be a second operation (R-D). */
export function KnownLines({ lines }: { lines: BankReadLine[] }) {
  const r = useTranslations("backoffice.bankStatements.result");
  const list = (items: BankReadLine[]) => (
    <ul className="flex flex-col divide-y divide-line text-sm">
      {items.map((line) => (
        <li key={line.row} className="flex flex-wrap items-baseline gap-x-3 py-1.5">
          <DateOnly value={line.day} />
          <span className="min-w-0 flex-1 basis-40 [overflow-wrap:anywhere]">
            <bdi>{line.label}</bdi>
          </span>
          <span className="ms-auto font-semibold whitespace-nowrap">
            <SignedMoney millimes={line.amount_millimes} />
          </span>
        </li>
      ))}
    </ul>
  );
  const rest = lines.slice(SHOWN_KNOWN);
  return (
    <div data-known className="flex flex-col gap-2 rounded-lg border border-line px-4 py-3">
      <p className="text-sm font-semibold">{r("knownTitle")}</p>
      {list(lines.slice(0, SHOWN_KNOWN))}
      {rest.length > 0 ? (
        <details>
          <summary className="cursor-pointer text-sm font-semibold">
            {r.rich("knownMore", { count: rest.length, n: ltrNumber })}
          </summary>
          {list(rest)}
        </details>
      ) : null}
    </div>
  );
}

/** What the file says once read with these columns: totals, days, skipped rows with their reason, the first lines. */
export function Preview({ read }: { read: BankRead }) {
  const t = useTranslations("backoffice.bankStatements.importPage");
  const lines = useTranslations("backoffice.bankStatements.lines");
  const sum = summarize(read);
  const figure = "rounded-lg bg-fill-subtle px-4 py-3";
  return (
    <div className="flex flex-col gap-4">
      <dl data-preview className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className={figure}>
          <dt className="text-2xs font-semibold text-muted">{t("read")}</dt>
          <dd className="text-h4">
            <Ltr>{sum.lines}</Ltr>
          </dd>
        </div>
        <div className={figure}>
          <dt className="text-2xs font-semibold text-muted">{t("totalIn")}</dt>
          <dd className="text-h4">
            <SignedMoney millimes={sum.inMillimes} />
          </dd>
        </div>
        <div className={figure}>
          <dt className="text-2xs font-semibold text-muted">{t("totalOut")}</dt>
          <dd className="text-h4">
            <Money millimes={-sum.outMillimes} />
          </dd>
        </div>
        <div className={figure}>
          <dt className="text-2xs font-semibold text-muted">{t("period")}</dt>
          <dd className="font-semibold">
            {sum.firstDay && sum.lastDay ? (
              <span className="flex flex-col">
                <DateOnly value={sum.firstDay} />
                <DateOnly value={sum.lastDay} />
              </span>
            ) : (
              "–"
            )}
          </dd>
        </div>
      </dl>
      {read.blank > 0 ? (
        <p className="text-sm text-muted">{t.rich("blank", { count: read.blank, n: ltrNumber })}</p>
      ) : null}
      {read.skipped.length > 0 ? (
        <details open={read.skipped.length <= 5} data-skipped>
          <summary className="cursor-pointer text-sm font-semibold text-warning">
            {t.rich("skippedTitle", { count: read.skipped.length, n: ltrNumber })}
          </summary>
          <ul className="mt-2 flex flex-col gap-1 text-sm">
            {read.skipped.slice(0, SHOWN_SKIPPED).map((s) => (
              <li key={s.row}>
                {t.rich("skippedRow", { n: () => <Ltr>{s.row}</Ltr>, reason: s.reason })}
              </li>
            ))}
          </ul>
          {read.skipped.length > SHOWN_SKIPPED ? (
            <p className="mt-1 text-sm text-muted">
              {t.rich("skippedMore", {
                count: read.skipped.length - SHOWN_SKIPPED,
                n: ltrNumber,
              })}
            </p>
          ) : null}
        </details>
      ) : null}
      {read.lines.length === 0 ? (
        <p className="text-sm font-semibold text-danger">{t("nothing")}</p>
      ) : (
        <div className="overflow-clip rounded-lg border border-line">
          <Table label={t("firstLines")} caption={t("firstLines")} stacked>
            <THead>
              <Tr>
                <Th>{lines("day")}</Th>
                <Th>{lines("label")}</Th>
                <Th alignEnd>{lines("amount")}</Th>
              </Tr>
            </THead>
            <TBody className="group-data-stacked/table:@max-cards:p-3">
              {read.lines.slice(0, 5).map((line) => (
                <Tr key={line.row}>
                  <Td label={lines("day")} className="whitespace-nowrap">
                    <DateOnly value={line.day} />
                  </Td>
                  <Td label={lines("label")}>
                    <span className="flex min-w-0 flex-col items-start [overflow-wrap:anywhere]">
                      <bdi>{line.label}</bdi>
                      {line.reference ? (
                        <Ltr mono className="text-xs text-muted">
                          {line.reference}
                        </Ltr>
                      ) : null}
                    </span>
                  </Td>
                  <Td alignEnd label={lines("amount")}>
                    <span className="flex flex-col items-end gap-1 whitespace-nowrap">
                      <span className="font-semibold">
                        <SignedMoney millimes={line.amount_millimes} />
                      </span>
                      <Badge tone={line.amount_millimes < 0 ? "neutral" : "success"}>
                        {lines(line.amount_millimes < 0 ? "out" : "in")}
                      </Badge>
                    </span>
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </div>
  );
}
