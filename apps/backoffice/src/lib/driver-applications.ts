import type { components } from "@fastgo/contract";
import { normalizePhone, type DriverApplicationKind } from "@fastgo/domain";
import { listAnswer, readOne, type ListAnswer, type OneAnswer } from "./answers";
import type { ApiClient } from "./api";
import { phoneRefusal, type PhoneRefusal } from "./drivers";

// BO-11 DR19 A14: the reads and writes of the driver applications (the list and one application), mapped to what a screen does with them.

export type Application = components["schemas"]["DriverApplication"];
export type ApplicationItem = components["schemas"]["DriverApplicationItem"];
export type ApplicationDocument = components["schemas"]["DriverApplicationDocument"];
export type ApplicationStatus = components["schemas"]["DriverApplicationStatus"];
export type AcceptBody = components["schemas"]["DriverApplicationAccept"];

/** The tabs of the list, in the order shown: the three states of the contract, then all. */
export const TABS = ["received", "accepted", "refused", "all"] as const;
export type Tab = (typeof TABS)[number];
const ETATS: Record<Tab, string | null> = {
  received: null,
  accepted: "acceptees",
  refused: "refusees",
  all: "toutes",
};

/** `?etat=`: the word of the address for a tab; À étudier is the address with none. */
export const etatOf = (tab: Tab): string | null => ETATS[tab];
export const tabOf = (etat: string | null): Tab =>
  TABS.find((tab) => etat !== null && ETATS[tab] === etat) ?? "received";

/** GET /v1/driver-applications, one page. A 400 is a stale cursor: the screen starts again from the first page. */
export async function fetchApplications(
  client: ApiClient,
  tab: Tab,
  cursor: string | null,
): Promise<ListAnswer<ApplicationItem>> {
  try {
    const { data, response } = await client.GET("/v1/driver-applications", {
      params: {
        query: {
          ...(tab === "all" ? {} : { status: tab }),
          limit: 20,
          ...(cursor ? { cursor } : {}),
        },
      },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** GET /v1/driver-applications/{id}. An id that is not a uuid is not found, with no call. */
export async function fetchApplication(
  client: ApiClient,
  id: string,
): Promise<OneAnswer<Application>> {
  if (!UUID.test(id)) return { status: "notFound" };
  return readOne(() => client.GET("/v1/driver-applications/{id}", { params: { path: { id } } }));
}

const EXTENSIONS: Record<ApplicationDocument["content_type"], string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

/** The name the API gives the file too: `<reference>-<kind>.<ext>`. */
export const documentFileName = (
  reference: string,
  kind: DriverApplicationKind,
  contentType: ApplicationDocument["content_type"],
): string => `${reference}-${kind}.${EXTENSIONS[contentType]}`;

export type DocumentAnswer =
  | { status: "ok"; blob: Blob }
  | { status: "refused"; refusal: "gone" | "forbidden" }
  | { status: "unauthorized" | "unavailable" };

/** GET /v1/driver-applications/{id}/documents/{kind}: the bytes. Each call is written in the audit log. */
export async function openDocument(
  client: ApiClient,
  id: string,
  kind: DriverApplicationKind,
): Promise<DocumentAnswer> {
  try {
    const { data, response } = await client.GET("/v1/driver-applications/{id}/documents/{kind}", {
      params: { path: { id, kind } },
      parseAs: "blob",
    });
    if (response.ok && data !== undefined) return { status: "ok", blob: data as unknown as Blob };
    if (response.status === 401) return { status: "unauthorized" };
    if (response.status === 403) return { status: "refused", refusal: "forbidden" };
    if (response.status === 404) return { status: "refused", refusal: "gone" };
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

/** The body of an acceptance: `phone` only when it is not the application's. Null when the number typed is not one. */
export function acceptBody(applicationPhone: string, typed: string): AcceptBody | null {
  const phone = normalizePhone(typed);
  if (phone === null) return null;
  return phone === applicationPhone ? {} : { phone };
}

/** The reason of a refusal as it is sent (trimmed); null when blank. */
export const reasonOf = (text: string): string | null => text.trim() || null;

export type DecisionAnswer =
  | { status: "ok"; item: Application }
  | { status: "alreadyDecided" }
  | { status: "notFound" }
  | PhoneRefusal;

type Sent = { data?: Application; error?: unknown; response: Response };

/** Both decisions refuse alike. A cut, a 502 or a 504 is `unsure`: the application is read again and shows what happened. */
async function decide(send: () => Promise<Sent>): Promise<DecisionAnswer> {
  try {
    const { data, error, response } = await send();
    if (response.ok && data) return { status: "ok", item: data };
    if (response.status === 404) return { status: "notFound" };
    const fields = (error as { error?: { fields?: { reason?: string }[] } } | undefined)?.error
      ?.fields;
    if (response.status === 409 && fields?.some((f) => f.reason === "alreadyDecided"))
      return { status: "alreadyDecided" };
    return phoneRefusal(response, error);
  } catch {
    return { status: "unsure" };
  }
}

export const acceptApplication = (client: ApiClient, id: string, body: AcceptBody) =>
  decide(() =>
    client.POST("/v1/driver-applications/{id}/accept", { params: { path: { id } }, body }),
  );

export const refuseApplication = (client: ApiClient, id: string, reason: string) =>
  decide(() =>
    client.POST("/v1/driver-applications/{id}/refuse", {
      params: { path: { id } },
      body: { reason },
    }),
  );
