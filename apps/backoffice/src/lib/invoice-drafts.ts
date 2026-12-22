import type { components, paths } from "@fastgo/contract";
import { rightOf, type BackofficeRole } from "@fastgo/domain";
import { listAnswer, readOne, sendStep } from "./answers";
import type { ListAnswer, OneAnswer, StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import type { InvoiceDetail } from "./invoices";

// FIN-02 R601 R602 R603 (A19): the monthly invoice drafts of merchants, checked and issued by the accountant.

export type InvoiceDraft = components["schemas"]["InvoiceDraftSummary"];
export type InvoiceDraftDetail = components["schemas"]["InvoiceDraftDetail"];
export type InvoiceDraftQuery = NonNullable<
  paths["/v1/invoice-drafts"]["get"]["parameters"]["query"]
>;

/** DR25 "G": only the accountant issues. */
export const canIssueDrafts = (role: BackofficeRole): boolean => rightOf(role, "DR25") === "G";

/** A draft can be issued once its month (YYYY-MM) is over; `today` is the Africa/Tunis date. */
export const isMonthOver = (period: string, today: string): boolean => period < today.slice(0, 7);

/** GET /v1/invoice-drafts. */
export async function fetchDrafts(
  client: ApiClient,
  query: InvoiceDraftQuery,
  cursor?: string,
): Promise<ListAnswer<InvoiceDraft>> {
  try {
    const { data, response } = await client.GET("/v1/invoice-drafts", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

/** Every open draft, all pages, oldest month first. `null` when a page cannot be read. */
export async function fetchOpenDrafts(
  client: ApiClient,
): Promise<InvoiceDraft[] | "unauthorized" | null> {
  const items: InvoiceDraft[] = [];
  let cursor: string | undefined;
  do {
    const page = await fetchDrafts(client, { status: "open", limit: 100 }, cursor);
    if (page.status === "unauthorized") return "unauthorized";
    if (page.status !== "ok") return null;
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

/** GET /v1/invoice-drafts/{id}. */
export const fetchDraft = (client: ApiClient, id: string): Promise<OneAnswer<InvoiceDraftDetail>> =>
  readOne(() => client.GET("/v1/invoice-drafts/{id}", { params: { path: { id } } }));

/** Why an issue was refused: a key of `backoffice.invoices.drafts.errors`. */
export type DraftRefusal =
  | "alreadyIssued"
  | "periodOpen"
  | "noContract"
  | "noBuyer"
  | "busy"
  | "keyReused"
  | "forbidden"
  | "notFound"
  | "stale"
  | "invalid"
  /** Found by `issueSeenDraft`, not by the API: the draft is no longer what the accountant was shown. */
  | "changed";
export type DraftStep = StepAnswerOf<InvoiceDetail, DraftRefusal>;

type ErrorBody = { error?: { code?: string; fields?: { reason?: string }[] } };

/** From the status, the code and the reasons, never the server's text. `null`: not a refusal (a 5xx). */
export function draftRefusalOf(status: number, body: unknown): DraftRefusal | null {
  const error = (body as ErrorBody | undefined)?.error;
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) {
    if (error?.code === "KEY_REUSED") return "keyReused";
    const reasons = (error?.fields ?? []).map((f) => f.reason);
    const known = (["alreadyIssued", "periodOpen", "noContract", "noBuyer", "busy"] as const).find(
      (reason) => reasons.includes(reason),
    );
    return known ?? "stale";
  }
  return status === 400 || status === 422 ? "invalid" : null;
}

/** POST /v1/invoice-drafts/{id}/issue (R202 by key). */
export const issueDraft = (client: ApiClient, id: string, key: string): Promise<DraftStep> =>
  sendStep(
    () =>
      client.POST("/v1/invoice-drafts/{id}/issue", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    draftRefusalOf,
  );

const SEEN = [
  "period",
  "order_count",
  "net_millimes",
  "vat_millimes",
  "stamp_millimes",
  "total_millimes",
  "updated_at",
] as const satisfies readonly (keyof InvoiceDraft)[];

/**
 * Issues a draft only as it was shown: it is read again first, and one that gained a line since (a page left open past the end of the month)
 * is refused as `changed`, because an issued invoice is never modified (R602, FIN-02 "avec contrôle du comptable"). A draft issued meanwhile
 * still goes to the API, which replays a lost answer by its key (R202) or says `alreadyIssued`.
 */
export async function issueSeenDraft(
  client: ApiClient,
  seen: InvoiceDraft,
  key: string,
): Promise<DraftStep> {
  const now = await fetchDraft(client, seen.id);
  if (now.status === "notFound" || now.status === "forbidden")
    return { status: "refused", refusal: now.status };
  if (now.status !== "ok") return { status: now.status };
  if (now.item.status === "open" && SEEN.some((field) => now.item[field] !== seen[field]))
    return { status: "refused", refusal: "changed" };
  return issueDraft(client, seen.id, key);
}

export type IssueResult = {
  issued: InvoiceDraft[];
  /** Already issued by someone else: not an error. */
  skipped: InvoiceDraft[];
  failed: { draft: InvoiceDraft; refusal: DraftRefusal | "unavailable" }[];
  unauthorized: boolean;
};

/**
 * One call per draft, in the list's order, so the numbers follow it (R603). `keys` holds one Idempotency-Key per draft and is kept across
 * runs: a call that was cut, or that the server still runs, is retried with the same key. A definitive answer drops it. A 401 stops.
 */
export async function issueDrafts({
  drafts,
  keys,
  send,
  onProgress,
  stopped = () => false,
}: {
  drafts: InvoiceDraft[];
  keys: Map<string, string>;
  send: (draft: InvoiceDraft, key: string) => Promise<DraftStep>;
  onProgress: (done: number) => void;
  stopped?: () => boolean;
}): Promise<IssueResult> {
  const result: IssueResult = { issued: [], skipped: [], failed: [], unauthorized: false };
  for (const [index, draft] of drafts.entries()) {
    if (stopped()) break;
    const key = keys.get(draft.id) ?? crypto.randomUUID();
    keys.set(draft.id, key);
    const answer = await send(draft, key);
    if (answer.status === "unauthorized") {
      result.unauthorized = true;
      break;
    }
    if (answer.status === "ok") {
      keys.delete(draft.id);
      result.issued.push(draft);
    } else if (answer.status === "refused") {
      if (answer.refusal !== "busy") keys.delete(draft.id);
      if (answer.refusal === "alreadyIssued") result.skipped.push(draft);
      else result.failed.push({ draft, refusal: answer.refusal });
    } else result.failed.push({ draft, refusal: "unavailable" });
    onProgress(index + 1);
  }
  return result;
}
