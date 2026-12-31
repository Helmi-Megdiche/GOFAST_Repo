import type { components } from "@fastgo/contract";
import {
  FAILED_PICKUP_FEE_MILLIMES,
  NEW_ATTEMPT_FEE_MILLIMES,
  RETURN_FEE_MILLIMES,
  type ParcelTypeCode,
} from "@fastgo/domain";
import type { OrderImportPort } from "./ports";

/** PRO-02: the order import of a merchant (P02, P03). Codes and millimes only. */
export type OrderImportReport = components["schemas"]["OrderImport"];
export type OrderImportLine = components["schemas"]["OrderImportLine"];

/** The name of the template a merchant downloads. */
export const TEMPLATE_FILE = "modele-import-apex-delivery.xlsx";

/** The limit of the contract: 10 MB. */
export const IMPORT_MAX_BYTES = 10_485_760;

/** The fields every line of the file shares. */
export type ImportFields = {
  service: "express" | "standard";
  parcelType: ParcelTypeCode;
  paymentMode: "account" | "cashPickup";
  pickupAddress: string;
  pickupLandmark: string;
  pickupZoneId: string;
  pickupStartAt: string;
  pickupEndAt: string;
};

export type ImportRequest = ImportFields & {
  /** The bytes read when the file was chosen: the dry run and the real send carry the same ones. */
  file: Blob;
  fileName: string;
  dryRun: boolean;
  /** The total the merchant saw (RV-05); real send only. */
  acceptedTotalMillimes?: number;
  /** R504, R505: the fees the merchant saw; real send only. */
  acceptedFees?: NonNullable<OrderImportReport["announced_fees"]>;
};

/** A refusal of the whole file or of the shared fields: nothing was written. */
export type ImportProblem =
  | {
      code:
        | "fileRequired"
        | "fileInvalidType"
        | "fileTooLarge"
        | "fileEmpty"
        | "fileUnreadable"
        | "outOfZone"
        | "slotInvalid"
        | "contractRequired"
        | "invoiceOverdue"
        | "phoneNotVerified"
        | "quoteChanged"
        | "feesChanged"
        | "accountSuspended"
        | "fields";
    }
  | { code: "fileTooManyLines"; max: number | null }
  | { code: "columnMissing"; column: string };

export type ImportResult =
  | { status: "ok"; report: OrderImportReport }
  | { status: "refused"; problems: ImportProblem[] }
  | { status: "tooMany" }
  | { status: "keyReused" }
  | { status: "forbidden" };

/** The mock reads no file: it answers the same three example lines. Fake names and codes. */
function mockReport(request: ImportRequest): OrderImportReport {
  if (request.fileName === TEMPLATE_FILE) return templateReport(request);
  const done = !request.dryRun;
  const line = (
    n: number,
    name: string,
    city: string,
    price: number,
    tracking: string,
  ): OrderImportLine => ({
    line: n,
    status: done ? "created" : "valid",
    recipient_name: name,
    city,
    price_millimes: price,
    order_id: done ? `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` : null,
    tracking_number: done ? tracking : null,
    errors: [],
  });
  return {
    id: "00000000-0000-4000-8000-000000000700",
    file_name: request.fileName,
    dry_run: request.dryRun,
    created_at: new Date().toISOString(),
    line_count: 3,
    valid_count: 2,
    refused_count: 1,
    total_millimes: 16_000,
    announced_fees: {
      retry_fee_millimes: NEW_ATTEMPT_FEE_MILLIMES,
      return_fee_millimes: RETURN_FEE_MILLIMES,
      travel_fee_millimes: FAILED_PICKUP_FEE_MILLIMES,
    },
    surcharges: [],
    lines: [
      line(2, "Amel B.", "La Marsa", 8_000, "FG-7K4M-2QXP"),
      line(3, "Karim S.", "Bab Bhar", 8_000, "FG-3WNA-9TZD"),
      {
        line: 4,
        status: "refused",
        recipient_name: "Nour H.",
        city: "Ville Inconnue",
        price_millimes: null,
        order_id: null,
        tracking_number: null,
        errors: [
          { name: "phone", reason: "invalid" },
          { name: "city", reason: "outOfZone" },
        ],
      },
    ],
  };
}

/** The template sent back unchanged holds its example line only, which is refused. */
function templateReport(request: ImportRequest): OrderImportReport {
  return {
    id: "00000000-0000-4000-8000-000000000701",
    file_name: request.fileName,
    dry_run: request.dryRun,
    created_at: new Date().toISOString(),
    line_count: 1,
    valid_count: 0,
    refused_count: 1,
    total_millimes: 0,
    announced_fees: null,
    surcharges: [],
    lines: [
      {
        line: 2,
        status: "refused",
        recipient_name: "EXEMPLE - à supprimer",
        city: "La Marsa",
        price_millimes: null,
        order_id: null,
        tracking_number: null,
        errors: [{ name: "name", reason: "exampleLine" }],
      },
    ],
  };
}

const MOCK_ZONES = [
  ["La Marsa", "المرسى", "La Marsa"],
  ["Bab Bhar", "باب بحر", "Bab Bhar"],
].map(([name, nameAr, nameEn], i) => ({
  id: `00000000-0000-4000-8000-${String(600 + i).padStart(12, "0")}`,
  name: name!,
  nameAr: nameAr!,
  nameEn: nameEn!,
  governorate: "Tunis",
}));

export function createMockImport(): OrderImportPort {
  return {
    kind: "mock",
    zones: async () => MOCK_ZONES,
    send: async (_session, request) => ({ status: "ok", report: mockReport(request) }),
  };
}
