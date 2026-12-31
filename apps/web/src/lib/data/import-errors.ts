import { toCsv } from "./csv";
import type { OrderImportLine } from "./order-import";

/** The columns and reasons the catalogs have words for; anything else gets the general wording. */
const COLUMNS = [
  "name",
  "phone",
  "address",
  "city",
  "content",
  "weight_kg",
  "cod_tnd",
  "landmark",
  "instructions",
  "order",
] as const;
const REASONS = [
  "required",
  "invalid",
  "tooLong",
  "notNumber",
  "tooHeavy",
  "outOfZone",
  "codAboveCeiling",
  "priceUnavailable",
  "creditLimitExceeded",
  "invoiceOverdue",
  "contractRequired",
  "slotInvalid",
  "phoneNotVerified",
  "quoteChanged",
  "accountSuspended",
  "dailyLimit",
  "contractLimit",
  "tooManyUnconfirmed",
  "tooManyToRecipient",
  "exampleLine",
] as const;

type LineError = OrderImportLine["errors"][number];

export function lineErrorKeys(error: LineError): {
  column: (typeof COLUMNS)[number] | "unknown";
  reason: (typeof REASONS)[number] | "unknown";
} {
  // R104: on the order itself it is the limit of a company whose contract is not approved.
  const code =
    error.name === "order" && error.reason === "contractRequired" ? "contractLimit" : error.reason;
  return {
    column: COLUMNS.find((column) => column === error.name) ?? "unknown",
    reason: REASONS.find((reason) => reason === code) ?? "unknown",
  };
}

/** One row per error of a refused line: line, recipient, city, column, message. */
export function errorsCsv(
  lines: readonly OrderImportLine[],
  header: string[],
  words: (error: LineError) => [string, string],
): string {
  return toCsv([
    header,
    ...lines.flatMap((line) =>
      line.errors.map((error) => [
        String(line.line),
        line.recipient_name ?? "",
        line.city ?? "",
        ...words(error),
      ]),
    ),
  ]);
}
