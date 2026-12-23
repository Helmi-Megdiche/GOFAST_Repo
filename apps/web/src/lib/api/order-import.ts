import type { components } from "@fastgo/contract";
import type { ImportProblem, ImportRequest, ImportResult } from "../data/order-import";
import type { Catalog, OrderImportPort } from "../data/ports";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, asErrorBody, traceIdOf } from "./errors";

type Client = ReturnType<typeof createApiClient>;
type Body = components["schemas"]["OrderImportInput"];

/**
 * The client timeout of an import: 10 MB and 1 000 lines, each checked and priced by the server,
 * take longer than the default. A technical value.
 */
export const IMPORT_TIMEOUT_MS = 120_000;

const FILE_REASONS: Record<string, ImportProblem["code"]> = {
  required: "fileRequired",
  invalidType: "fileInvalidType",
  tooLarge: "fileTooLarge",
  empty: "fileEmpty",
  unreadable: "fileUnreadable",
};
const RULE_REASONS: Record<string, ImportProblem["code"]> = {
  outOfZone: "outOfZone",
  slotInvalid: "slotInvalid",
  contractRequired: "contractRequired",
  invoiceOverdue: "invoiceOverdue",
  phoneNotVerified: "phoneNotVerified",
  quoteChanged: "quoteChanged",
  accountSuspended: "accountSuspended",
};
const FEE_FIELD = /^accepted_(retry|return|travel)_fee_millimes$/;

const isFees = (problem: ImportProblem) => problem.code === "feesChanged";

/** The reasons of a 400 or 422 as the screen's problems, never the server text. */
export function importProblems(value: unknown): ImportProblem[] {
  const problems = (asErrorBody(value)?.error.fields ?? []).map((field): ImportProblem => {
    if (field.name.startsWith("columns.")) {
      return { code: "columnMissing", column: field.name.slice("columns.".length) };
    }
    if (field.name === "file") {
      if (field.reason === "tooManyLines") {
        return { code: "fileTooManyLines", max: field.details?.max ?? null };
      }
      return { code: FILE_REASONS[field.reason] ?? "fields" } as ImportProblem;
    }
    if (field.reason === "quoteChanged" && FEE_FIELD.test(field.name)) {
      return { code: "feesChanged" };
    }
    return { code: RULE_REASONS[field.reason] ?? "fields" } as ImportProblem;
  });
  // Several changed fees are said once.
  const once = problems.filter(
    (problem, i) => problem.code !== "feesChanged" || problems.findIndex(isFees) === i,
  );
  return once.length > 0 ? once : [{ code: "fields" }];
}

/** The multipart body, one part per field. Empty landmark and no total: no part. */
export function importForm(request: ImportRequest): FormData {
  const form = new FormData();
  form.set("file", request.file, request.fileName);
  form.set("dry_run", request.dryRun ? "true" : "false");
  form.set("service", request.service);
  form.set("parcel_type", request.parcelType);
  form.set("payment_mode", request.paymentMode);
  form.set("pickup_address", request.pickupAddress);
  if (request.pickupLandmark) form.set("pickup_landmark", request.pickupLandmark);
  form.set("pickup_zone_id", request.pickupZoneId);
  form.set("pickup_start_at", request.pickupStartAt);
  form.set("pickup_end_at", request.pickupEndAt);
  if (!request.dryRun && request.acceptedTotalMillimes !== undefined) {
    form.set("accepted_total_millimes", String(request.acceptedTotalMillimes));
  }
  const fees = request.dryRun ? undefined : request.acceptedFees;
  if (fees) {
    form.set("accepted_retry_fee_millimes", String(fees.retry_fee_millimes));
    form.set("accepted_return_fee_millimes", String(fees.return_fee_millimes));
    form.set("accepted_travel_fee_millimes", String(fees.travel_fee_millimes));
  }
  return form;
}

/**
 * POST /v1/order-imports. A cut throws NetworkError and any other unexpected answer ServerError:
 * the caller cannot tell then whether orders were created, so it keeps the key and the bytes (R202).
 */
export function createApiImport(
  client: Client,
  zones: () => Promise<Catalog["zones"]>,
): OrderImportPort {
  return {
    kind: "api",
    zones,
    async send(_session, request, key): Promise<ImportResult> {
      const form = importForm(request);
      const { data, error, response } = await client.POST("/v1/order-imports", {
        cache: "no-store",
        params: { header: { "Idempotency-Key": key } },
        // The type is the schema's; the bytes sent are the FormData above.
        body: {} as Body,
        bodySerializer: () => form,
      });
      if (response.status === 201 && data) return { status: "ok", report: data };
      const { status } = response;
      if (status === 401) throw new AuthRequiredError();
      if (status === 400 || status === 422) {
        return { status: "refused", problems: importProblems(error) };
      }
      // A proxy that caps the body answers 413 with no contract body.
      if (status === 413) return { status: "refused", problems: [{ code: "fileTooLarge" }] };
      if (status === 403) return { status: "forbidden" };
      if (status === 429) return { status: "tooMany" };
      if (status === 409 && asErrorBody(error)?.error.code === "KEY_REUSED") {
        return { status: "keyReused" };
      }
      throw new ServerError(traceIdOf(error));
    },
  };
}
