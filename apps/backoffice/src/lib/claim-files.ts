import type { components } from "@fastgo/contract";
import type { StepAnswerOf } from "./answers";
import { createApiClient, type ApiClient } from "./api";
import { wireName } from "./file-name";
import { UNAVAILABLE_REFUSALS, unavailableRefusalOf, type UnavailableRefusal } from "./unavailable";

// BO-12 DR21 T30: the files of a claim. Upload first, then send the ids with the message; a file is read through its claim only.

export type ClaimFile = components["schemas"]["TicketAttachment"];

/**
 * The antivirus scan runs inside the request, for an upload and for the first opening of a contact file (as the web contact form). The other
 * downloads (a driver's paper, the accountant's CSV) use it too: the limit covers the whole file, and a big one takes long on a slow line.
 */
export const FILE_TIMEOUT_MS = 60_000;

export const createFileClient = (options: Parameters<typeof createApiClient>[0] = {}) =>
  createApiClient({ ...options, timeoutMs: FILE_TIMEOUT_MS });

export type UploadRefusal =
  | "tooLarge"
  | "badType"
  | "pdfRefused"
  | "invalid"
  | "infected"
  | "tooManyUnsent"
  | "rateLimited"
  | UnavailableRefusal
  | "busy"
  | "keyReused"
  | "forbidden";

/** Why a file of the composer is not sent: also a cut, and an upload the server no longer holds. */
export type FileProblem = UploadRefusal | "unavailable" | "expired";

export function uploadRefusalOf(status: number, body: unknown): UploadRefusal | null {
  const error = (body as { error?: { code?: string; fields?: { reason?: string }[] } } | undefined)
    ?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  if (status === 403) return "forbidden";
  if (status === 409) return error?.code === "KEY_REUSED" ? "keyReused" : "busy";
  if (status === 429) return "rateLimited";
  if (status === 503) return unavailableRefusalOf(body);
  if (status === 400 || status === 422)
    return (
      (["tooLarge", "badType", "pdfRefused", "infected", "tooManyUnsent"] as const).find((r) =>
        reasons.includes(r),
      ) ?? "invalid"
    );
  return null;
}

/** Problems a second try can get past. */
export const canRetryUpload = (problem: FileProblem): boolean =>
  [
    "unavailable",
    "busy",
    "rateLimited",
    ...UNAVAILABLE_REFUSALS,
    "keyReused",
    "tooManyUnsent",
    "expired",
  ].includes(problem);

/** R202: while nothing is decided the retry keeps its key (the server replays a stored answer); otherwise it takes a new one. */
export const keepsUploadKey = (problem: FileProblem): boolean =>
  ["unavailable", "busy", "rateLimited", ...UNAVAILABLE_REFUSALS].includes(problem);

/** POST /v1/ticket-attachments: one part, `file`. */
export async function uploadAttachment(
  client: ApiClient,
  file: File,
  key: string,
): Promise<StepAnswerOf<ClaimFile, UploadRefusal>> {
  try {
    const { data, error, response } = await client.POST("/v1/ticket-attachments", {
      params: { header: { "Idempotency-Key": key } },
      // The contract types a binary part as a string; the serializer sends the File itself.
      body: { file: file as unknown as string },
      bodySerializer: () => {
        const form = new FormData();
        form.append("file", file, wireName(file.name));
        return form;
      },
    });
    if (response.ok && data) return { status: "ok", item: data };
    if (response.status === 401) return { status: "unauthorized" };
    const refusal = uploadRefusalOf(response.status, error);
    return refusal ? { status: "refused", refusal } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export type OpenAnswer =
  | { status: "ok"; blob: Blob }
  | { status: "refused"; refusal: "infected" | "gone" }
  | { status: "unauthorized" | "unavailable" };

/** GET /v1/tickets/{ref}/attachments/{id}: the bytes. `infected` is the first opening of a contact file the scan refuses. */
export async function openAttachment(
  client: ApiClient,
  ref: string,
  attachmentId: string,
): Promise<OpenAnswer> {
  try {
    const { data, response } = await client.GET("/v1/tickets/{id}/attachments/{attachment_id}", {
      params: { path: { id: ref, attachment_id: attachmentId } },
      parseAs: "blob",
    });
    if (response.ok && data !== undefined) return { status: "ok", blob: data as unknown as Blob };
    if (response.status === 401) return { status: "unauthorized" };
    if (response.status === 422) return { status: "refused", refusal: "infected" };
    if (response.status === 403 || response.status === 404)
      return { status: "refused", refusal: "gone" };
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

const KB = 1024;
const MB = KB * KB;

/** The size as it is read: whole Ko (at least 1), or Mo with one decimal. 1 Mo = 1024 x 1024. */
export function fileSize(bytes: number): { unit: "kb" | "mb"; value: number } {
  const kb = Math.max(1, Math.round(bytes / KB));
  return kb < KB
    ? { unit: "kb", value: kb }
    : { unit: "mb", value: Math.round((bytes / MB) * 10) / 10 };
}
