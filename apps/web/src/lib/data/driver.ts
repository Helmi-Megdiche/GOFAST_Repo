import { fileError } from "@fastgo/domain";
import { verifyCaptcha } from "./captcha";
import { mockDelay } from "./delay";
import { FIXTURE_APPLICATION_ID } from "./fixtures/contact";

/** GOFAST's vehicles for the driver application (reponses-gofast.md, "Livreurs"). */
export const DRIVER_VEHICLES = ["scooter", "motorbike", "car", "lightVan"] as const;
export type VehicleCode = (typeof DRIVER_VEHICLES)[number];

/**
 * GOFAST's list of documents. The phone is the phone field, not an upload. Nothing else is asked
 * without legal advice.
 */
export const DRIVER_DOCUMENTS = [
  "cin",
  "licence",
  "registration",
  "insurance",
  "vehiclePhoto",
  "bankDetails",
] as const;
export type DriverDocumentCode = (typeof DRIVER_DOCUMENTS)[number];

/** What the server keeps of a file: never its content. */
export type DriverDocumentInfo = { name: string; type: string; sizeBytes: number };

/**
 * What the mock server received, in memory only (identity documents are personal data: nothing in
 * localStorage, nothing in the URL). Per document: name, type and size, never the content.
 */
type ReceivedApplication = {
  vehicle: VehicleCode;
  documents: Record<DriverDocumentCode, DriverDocumentInfo>;
};
let received: ReceivedApplication[] = [];
/** The mock server's open applications: token -> the documents stored so far, and whether sent. */
type Upload = { documents: Partial<ReceivedApplication["documents"]>; sent: boolean };
const uploads = new Map<string, Upload>();
let tokens = 0;
const TOKEN_HOURS = 24;

export const receivedDriverApplications = (): readonly ReceivedApplication[] => received;
export const resetDriverApplications = (): void => {
  received = [];
  uploads.clear();
};

/** Mock of POST /v1/driver-application-uploads. */
export async function startMockApplication(captcha: string) {
  await mockDelay(300);
  if (!(await verifyCaptcha(captcha))) return { status: "captchaFailed" } as const;
  const token = `mock-upload-${++tokens}`;
  uploads.set(token, { documents: {}, sent: false });
  const expiresAt = new Date(Date.now() + TOKEN_HOURS * 3_600_000).toISOString();
  return { status: "started", token, expiresAt } as const;
}

/** Mock of POST /v1/driver-application-uploads/documents. Checks every file again, as the server does. */
export async function uploadMockDocument(token: string, kind: DriverDocumentCode, file: File) {
  await mockDelay(300);
  const upload = uploads.get(token);
  if (!upload || upload.sent) return { status: "expired" } as const;
  const info = { name: file.name, type: file.type, sizeBytes: file.size };
  // One file rule for every upload: images and PDF, 5 MB (packages/domain/src/attachments.ts).
  const problem = fileError(info);
  if (problem) return { status: "refused", reason: problem } as const;
  upload.documents[kind] = info;
  return { status: "stored" } as const;
}

/** Mock of POST /v1/driver-applications. */
export async function submitMockApplication(token: string, vehicle: VehicleCode) {
  await mockDelay(600);
  const upload = uploads.get(token);
  if (!upload) return { status: "expired" } as const;
  const created = { status: "created", reference: FIXTURE_APPLICATION_ID } as const;
  if (upload.sent) return created;
  const missing = DRIVER_DOCUMENTS.filter((kind) => !upload.documents[kind]);
  if (missing.length > 0) return { status: "missing", documents: missing } as const;
  upload.sent = true;
  received.push({ vehicle, documents: upload.documents as ReceivedApplication["documents"] });
  return created;
}
