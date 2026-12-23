import type { components } from "@fastgo/contract";
import { normalizePhone } from "@fastgo/domain";
import type { DriverDocumentCode, VehicleCode } from "../data/driver";
import type {
  ApplicationStartResult,
  ApplicationSubmitResult,
  DocumentUploadResult,
  DriverApplicationField,
  DriverApplicationPort,
  PaperRefusal,
} from "../data/ports";
import { createApiClient, UPLOAD_TIMEOUT_MS, type ApiClientOptions } from "./client";
import { retryAfter } from "./contact";
import { asErrorBody } from "./errors";
import { wireName } from "./file-name";

type Client = ReturnType<typeof createApiClient>;
type Kind = components["schemas"]["DriverApplicationKind"];
type Vehicle = components["schemas"]["DriverApplicationRequest"]["vehicle"];

const KIND: Record<DriverDocumentCode, Kind> = {
  cin: "cin",
  licence: "licence",
  registration: "registration",
  insurance: "insurance",
  vehiclePhoto: "vehicle_photo",
  bankDetails: "bank_details",
};
const VEHICLE: Record<VehicleCode, Vehicle> = {
  scooter: "scooter",
  motorbike: "moto",
  car: "voiture",
  lightVan: "utilitaire_leger",
};
const FIELD_OF: Record<string, DriverApplicationField> = {
  full_name: "fullName",
  phone: "phone",
  vehicle: "vehicle",
};

/**
 * The default client with the upload timeout: an upload carries up to 5 MB on a phone's uplink. The
 * answer is read whole inside the client's guard, so the timeout covers its body too, and an answer
 * cut halfway is a lost answer.
 */
export function driverClient(options: ApiClientOptions = {}) {
  const send = options.fetch ?? ((request: Request) => fetch(request));
  return createApiClient({
    timeoutMs: UPLOAD_TIMEOUT_MS,
    ...options,
    fetch: async (request) => {
      const response = await send(request);
      const body = await response.arrayBuffer();
      const { status, statusText, headers } = response;
      return new Response(body.byteLength > 0 ? body : null, { status, statusText, headers });
    },
  });
}

/** Whatever broke (a cut, a timeout, a body that is not JSON), the server may have done its part. */
const LOST = { status: "unavailable" } as const;

const wait = (response: Response) =>
  ({ status: "wait", retryAfterSeconds: retryAfter(response) }) as const;

function invalid(fields: { name: string; reason: string }[]): ApplicationSubmitResult {
  const mapped: Extract<ApplicationSubmitResult, { status: "invalid" }>["fields"] = {};
  for (const { name, reason } of fields) {
    const field = FIELD_OF[name];
    if (!field) continue;
    if (reason === "required" || reason === "minLength") mapped[field] ??= "required";
    else if (field === "fullName") {
      mapped[field] ??= reason === "maxLength" ? "nameTooLong" : "invalid";
    } else mapped[field] ??= field === "phone" ? "phoneInvalid" : "invalid";
  }
  return Object.keys(mapped).length > 0
    ? { status: "invalid", fields: mapped }
    : { status: "rejected" };
}

/**
 * FE-05, BO-11 (#62): the three public routes of the driver application. No session, never
 * `credentials`. The token is sent in the body, never in a URL.
 */
export function createApiDriverApplication(client: Client): DriverApplicationPort {
  return {
    kind: "api",
    async start(captcha): Promise<ApplicationStartResult> {
      try {
        const { data, error, response } = await client.POST("/v1/driver-application-uploads", {
          body: { altcha: captcha },
        });
        if (response.status === 201 && data?.upload_token) {
          return { status: "started", token: data.upload_token, expiresAt: data.expires_at };
        }
        if (response.status === 429) return wait(response);
        const fields = asErrorBody(error)?.error.fields ?? [];
        if (fields.some((f) => f.name === "captcha" || f.name === "altcha")) {
          return { status: "captchaFailed" };
        }
        return { status: "unavailable" };
      } catch {
        return LOST;
      }
    },

    async upload(token, kind, file): Promise<DocumentUploadResult> {
      const form = new FormData();
      form.append("upload_token", token);
      form.append("kind", KIND[kind]);
      form.append("file", file, wireName(file.name));
      try {
        const { error, response } = await client.POST("/v1/driver-application-uploads/documents", {
          body: { upload_token: token, kind: KIND[kind], file: file.name },
          bodySerializer: () => form,
        });
        if (response.status === 201) return { status: "stored" };
        // Caddy's 413 (a body over its cap) is not the contract's error and has no JSON body.
        if (response.status === 413) return { status: "refused", reason: "tooLarge" };
        if (response.status === 429) return wait(response);
        const fields = asErrorBody(error)?.error.fields ?? [];
        const reason = fields.find((f) => f.name === "file")?.reason;
        if (response.status === 422) {
          if (fields.some((f) => f.name === "upload_token")) return { status: "expired" };
          if (reason === "tooManyUploads") return { status: "tooManyUploads" };
          if (reason === "infected") return { status: "refused", reason: "infected" };
        }
        if (response.status === 400 && reason) {
          // `required` is an empty file: not a picture or a PDF that can be read.
          const refusal: PaperRefusal = reason === "tooLarge" ? "tooLarge" : "badType";
          return { status: "refused", reason: refusal };
        }
        return { status: "unavailable" };
      } catch {
        return LOST;
      }
    },

    async submit(input) {
      // The form's own check lets through exactly what this accepts: null is a bug of that check.
      const phone = normalizePhone(input.phone);
      if (phone === null) return { status: "invalid", fields: { phone: "phoneInvalid" } };
      try {
        const { data, error, response } = await client.POST("/v1/driver-applications", {
          body: {
            upload_token: input.token,
            full_name: input.fullName,
            phone,
            vehicle: VEHICLE[input.vehicle],
          },
        });
        if (response.status === 201 && data?.reference) {
          return { status: "created", reference: data.reference };
        }
        if (response.status === 429) return wait(response);
        const fields = asErrorBody(error)?.error.fields ?? [];
        if (response.status === 422) {
          if (fields.some((f) => f.name === "upload_token")) return { status: "expired" };
          const documents = (Object.keys(KIND) as DriverDocumentCode[])
            .map((code) => ({
              code,
              at: fields.findIndex((f) => f.name === `documents.${KIND[code]}`),
            }))
            .filter((d) => d.at >= 0)
            .sort((a, b) => a.at - b.at)
            .map((d) => d.code);
          if (documents.length > 0) return { status: "missing", documents };
        }
        if (response.status === 400) return invalid(fields);
        // Any other 4xx refused this request; a 201 with no reference and a 5xx say nothing sure.
        return response.status >= 400 && response.status < 500
          ? { status: "rejected" }
          : { status: "unavailable" };
      } catch {
        return LOST;
      }
    },
  };
}
