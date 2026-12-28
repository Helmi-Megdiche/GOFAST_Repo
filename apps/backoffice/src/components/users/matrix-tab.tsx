"use client";

import { useTranslations } from "next-intl";
import { RIGHTS, RIGHT_COLUMNS, rightOf, type Right, type RightRow } from "@fastgo/domain";
import { Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { MATRIX_COLUMNS, matrixRows } from "@/lib/users";

const LETTERS = ["D", "G", "A", "V", "–"] as const;
const keyOf = (right: Right) => (right === "–" ? "none" : right);

/** The cahier's rights matrix (DR01 to DR36), read only, straight from the domain package. */
export function MatrixTab() {
  const t = useTranslations("backoffice.users.matrix");
  const roles = useTranslations("backoffice.roles");
  const cell = (row: RightRow, column: (typeof MATRIX_COLUMNS)[number]): Right =>
    column === "hr" ? (RIGHTS[row][RIGHT_COLUMNS.indexOf("RH")] as Right) : rightOf(column, row);
  return (
    <div className="flex flex-col gap-3">
      <dl aria-label={t("legend")} className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {LETTERS.map((letter) => (
          <div key={letter} className="flex gap-1.5">
            <dt className="font-semibold text-ink">
              <Ltr>{letter}</Ltr>
            </dt>
            <dd className="text-muted">{t(`letters.${keyOf(letter)}`)}</dd>
          </div>
        ))}
      </dl>
      <Card flush className="min-w-0">
        <Table label={t("region")} caption={t("region")}>
          <THead>
            <Tr>
              <Th>{t("right")}</Th>
              {MATRIX_COLUMNS.map((column) => (
                <Th key={column} className="text-center align-bottom">
                  <span className="mx-auto block w-24 whitespace-normal">{roles(column)}</span>
                </Th>
              ))}
            </Tr>
          </THead>
          <TBody>
            {matrixRows().map((row) => (
              <Tr key={row} data-right={row}>
                <th
                  scope="row"
                  className="min-w-40 border-b border-row-line px-cell-x py-2 text-start font-medium text-ink"
                >
                  {t(`rows.${row}`)}
                </th>
                {MATRIX_COLUMNS.map((column) => {
                  const right = cell(row, column);
                  return (
                    <Td key={column} className="relative text-center">
                      <span aria-hidden="true" className="font-semibold">
                        {right}
                      </span>
                      <span className="sr-only">{t(`letters.${keyOf(right)}`)}</span>
                    </Td>
                  );
                })}
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
    </div>
  );
}
