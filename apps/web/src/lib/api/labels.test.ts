import { describe, expect, it } from "vitest";
import type { Session } from "../data/session";
import { createApiClient } from "./client";
import { AuthRequiredError, NetworkError, ServerError } from "./errors";
import { createApiLabels } from "./labels";

const session = {} as Session;
const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];

function port(answer: (request: Request) => Response | Promise<Response>) {
  const seen: Request[] = [];
  const client = createApiClient({
    baseUrl: "http://api.test",
    clearSessionOn401: false,
    fetch: async (request) => {
      seen.push(request);
      return answer(request);
    },
  });
  return { labels: createApiLabels(client), seen };
}
const refusal = (status: number, code: string, reason?: string) =>
  Response.json(
    {
      error: { code, trace_id: "t", fields: reason ? [{ name: "order_id", reason }] : [] },
    },
    { status },
  );

describe("PRO-06: the api adapter of the labels", () => {
  it("PRO-06: the list asks the states not picked up and counts the parcels to collect", async () => {
    const party = { name: "Amel B.", phone: "+21650000000", address: "Rue Exemple", city: "Tunis" };
    const parcel = (status: string, n: number) => ({ status, barcode: `FG-1-${n}` });
    const { labels, seen } = port(() =>
      Response.json({
        items: [
          {
            id: ids[0],
            tracking_number: "FG-1",
            recipient: party,
            parcels: [parcel("to_collect", 1), parcel("to_collect", 2), parcel("canceled", 3)],
          },
          { id: ids[1], tracking_number: "FG-2", recipient: party, parcels: [parcel("taken", 1)] },
        ],
        next_cursor: null,
      }),
    );
    expect(await labels.listToLabel(session)).toEqual([
      { id: ids[0], code: "FG-1", ...party, parcels: 2, barcode: "FG-1-1" },
    ]);
    expect(new URL(seen[0]!.url).searchParams.getAll("status")).toEqual([
      "received",
      "confirmed",
      "assigned",
      "pickup_failed",
    ]);
  });

  it("PRO-06: print repeats order_id, sends the page language and the format, returns the file", async () => {
    const { labels, seen } = port(
      () => new Response("%PDF-1.4", { headers: { "Content-Type": "application/pdf" } }),
    );
    const result = await labels.print(session, ids, "ar", "thermal");
    expect(result.status).toBe("ok");
    if (result.status === "ok") expect(await result.pdf.text()).toBe("%PDF-1.4");
    const url = new URL(seen[0]!.url);
    expect(url.pathname).toBe("/v1/parcel-labels");
    expect(url.searchParams.getAll("order_id")).toEqual(ids);
    expect(url.searchParams.get("lang")).toBe("ar");
    expect(url.searchParams.get("format")).toBe("thermal");
  });

  it("PRO-06: A6 is sent too, not left to the API's default", async () => {
    const { labels, seen } = port(() => new Response("%PDF-1.4"));
    await labels.print(session, ids, "fr", "a6");
    expect(new URL(seen[0]!.url).searchParams.get("format")).toBe("a6");
  });

  it("PRO-06: 409 noParcelToLabel and 404 are results", async () => {
    const taken = port(() => refusal(409, "STATE_CONFLICT", "noParcelToLabel"));
    expect(await taken.labels.print(session, ids, "fr", "a6")).toEqual({
      status: "nothingToLabel",
    });
    const gone = port(() => refusal(404, "NOT_FOUND"));
    expect(await gone.labels.print(session, ids, "fr", "a6")).toEqual({ status: "changed" });
  });

  it("PRO-06: 401, 500, another 409 and a cut throw", async () => {
    const throwing = (answer: () => Response) =>
      port(answer).labels.print(session, ids, "fr", "a6");
    await expect(throwing(() => refusal(401, "AUTH_REQUIRED"))).rejects.toThrow(AuthRequiredError);
    await expect(throwing(() => refusal(500, "INTERNAL_ERROR"))).rejects.toThrow(ServerError);
    await expect(throwing(() => refusal(409, "STATE_CONFLICT"))).rejects.toThrow(ServerError);
    await expect(
      throwing(() => {
        throw new TypeError("cut");
      }),
    ).rejects.toThrow(NetworkError);
  });
});
