import { labelOrder, NOT_PICKED_UP } from "../data/labels";
import type { LabelsPort } from "../data/ports";
import type { createApiClient } from "./client";
import { AuthRequiredError, NetworkError, ServerError, asErrorBody } from "./errors";
import { fail, listAll } from "./orders-read";

/** The file is drawn on each call, up to 50 orders: longer than the client's usual 10 s. A technical value. */
export const LABELS_TIMEOUT_MS = 60_000;

export function createApiLabels(client: ReturnType<typeof createApiClient>): LabelsPort {
  return {
    kind: "api",

    async listToLabel() {
      const orders = await listAll(client, NOT_PICKED_UP);
      return orders.flatMap((order) => {
        const row = labelOrder(
          {
            id: order.id,
            code: order.tracking_number,
            name: order.recipient.name,
            phone: order.recipient.phone,
            address: order.recipient.address,
            city: order.recipient.city,
          },
          order.parcels,
        );
        return row ? [row] : [];
      });
    },

    async print(_session, orderIds, locale, format) {
      let answer;
      try {
        answer = await client.GET("/v1/parcel-labels", {
          params: { query: { order_id: orderIds, lang: locale, format } },
          parseAs: "blob",
        });
      } catch (error) {
        if (error instanceof AuthRequiredError || error instanceof ServerError) throw error;
        // Also a file cut half-way, which fails when its body is read.
        throw new NetworkError();
      }
      const { data, error, response } = answer;
      if (response.ok && data) return { status: "ok", pdf: data as unknown as Blob };
      if (response.status === 404) return { status: "changed" };
      const reasons = asErrorBody(error)?.error.fields ?? [];
      if (response.status === 409 && reasons.some((f) => f.reason === "noParcelToLabel"))
        return { status: "nothingToLabel" };
      return fail(response.status, error);
    },
  };
}
