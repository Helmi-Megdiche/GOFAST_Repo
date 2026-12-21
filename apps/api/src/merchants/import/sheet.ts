/** MER5 (PRO-02): what both parsers of an import file give: the non-empty rows, numbered as the spreadsheet numbers them. */
export type Row = { line: number; cells: string[] };

/** A refusal of the whole file: the reasons of the contract on `file` (400 VALIDATION_FAILED). */
export class SheetError extends Error {
  constructor(readonly reason: "invalidType" | "tooLarge" | "tooManyLines" | "unreadable") {
    super(reason);
  }
}

/** Keeps the non-empty rows and stops one past `maxDataLines` (the header, line 1, is not counted). */
export function rowCollector(maxDataLines: number) {
  const rows: Row[] = [];
  let data = 0;
  return {
    rows,
    add(line: number, cells: string[]): void {
      if (!cells.some((c) => /\S/.test(c))) return;
      if (line > 1 && ++data > maxDataLines) throw new SheetError("tooManyLines");
      rows.push({ line, cells });
    },
  };
}
