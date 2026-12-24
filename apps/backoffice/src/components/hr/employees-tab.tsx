"use client";

import { useTranslations } from "next-intl";
import { Button, Card, Icon, Input, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { StaffFile, StaffFilesAnswer } from "@/lib/staff";
import { DateOnly, Name, ltrNumber } from "../format";
import { HIDE_EMPTY, LINK, ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useAccountRole } from "./labels";

export const PRESENCE = ["present", "left"] as const;
export type Presence = (typeof PRESENCE)[number];

/** A26, tab Employés: the files, searched by name. */
export function EmployeesTab({
  answer,
  text,
  searched,
  onText,
  presence,
  onPresence,
  page,
  onPrevious,
  onNext,
  onRetry,
}: {
  answer: StaffFilesAnswer | null;
  text: string;
  /** The text the list was asked for. */
  searched: string;
  onText: (text: string) => void;
  presence: Presence;
  onPresence: (presence: Presence) => void;
  page: number;
  onPrevious: () => void;
  onNext: (cursor: string) => void;
  onRetry: () => void;
}) {
  const t = useTranslations("backoffice.hr");
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-md">
          <Icon
            name="search"
            size="sm"
            className="pointer-events-none absolute inset-y-0 start-3 my-auto text-muted"
          />
          <Input
            type="search"
            dir="auto"
            aria-label={t("employees.search")}
            placeholder={t("employees.search")}
            value={text}
            maxLength={100}
            autoComplete="off"
            className="ps-10"
            onChange={(e) => onText(e.target.value)}
          />
        </div>
        <ViewChips
          label={t("employees.filterLabel")}
          views={PRESENCE}
          current={presence}
          text={(v) => t(`employees.${v}`)}
          onPick={onPresence}
        />
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={onRetry} />
      ) : (
        <Card flush className="flex flex-col">
          {answer.items.length === 0 ? (
            <p className="p-5 text-muted">
              {t(
                searched
                  ? "employees.emptySearch"
                  : presence === "left"
                    ? "employees.emptyLeft"
                    : "employees.empty",
              )}
            </p>
          ) : (
            <Table label={t("employees.caption")} caption={t("employees.caption")} stacked>
              <THead>
                <Tr>
                  <Th>{t("employees.columns.name")}</Th>
                  <Th>{t("employees.columns.job")}</Th>
                  <Th>{t("employees.columns.status")}</Th>
                  <Th>{t("employees.columns.account")}</Th>
                  <Th>{t("employees.columns.hiredOn")}</Th>
                  <Th>{t("employees.columns.leftOn")}</Th>
                </Tr>
              </THead>
              <TBody>
                {answer.items.map((file) => (
                  <FileRow key={file.id} file={file} />
                ))}
              </TBody>
            </Table>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
            <p className="text-sm text-muted">{t.rich("page", { page, n: ltrNumber })}</p>
            <nav aria-label={t("pagination")} className="flex gap-2">
              <Button size="sm" variant="secondary" disabled={page === 1} onClick={onPrevious}>
                {t("previous")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={answer.nextCursor === null}
                onClick={() => answer.nextCursor && onNext(answer.nextCursor)}
              >
                {t("next")}
              </Button>
            </nav>
          </div>
        </Card>
      )}
    </div>
  );
}

function FileRow({ file }: { file: StaffFile }) {
  const t = useTranslations("backoffice.hr");
  const role = useAccountRole();
  return (
    <Tr>
      <Td label={t("employees.columns.name")}>
        <Link href={`/rh/${file.id}`} className={LINK}>
          <Name>{file.full_name}</Name>
        </Link>
      </Td>
      <Td label={t("employees.columns.job")}>
        {file.job ? <bdi>{file.job}</bdi> : <span className="text-muted">{t("none")}</span>}
      </Td>
      <Td label={t("employees.columns.status")}>{t(`status.${file.status}`)}</Td>
      <Td label={t("employees.columns.account")}>
        {file.account ? (
          role(file.account.role)
        ) : (
          <span className="text-muted">{t("noAccount")}</span>
        )}
      </Td>
      <Td label={t("employees.columns.hiredOn")} className="whitespace-nowrap">
        <DateOnly value={file.hired_on} style="mediumDate" />
      </Td>
      {/* No label on an empty cell: it then takes no line on a phone. */}
      <Td
        label={file.left_on ? t("employees.columns.leftOn") : undefined}
        className={`whitespace-nowrap ${HIDE_EMPTY}`}
      >
        {file.left_on ? <DateOnly value={file.left_on} style="mediumDate" /> : null}
      </Td>
    </Tr>
  );
}
