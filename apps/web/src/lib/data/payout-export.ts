import { csvAmount, toCsv } from "./csv";
import type { CodPayoutSummary } from "./merchant-money";
import type { MerchantMoneyPort } from "./ports";
import type { Session } from "./session";

const MAX_PAGES = 100;

/** Every page of the payouts, for the export: the whole list or a failure, never a cut one. */
export async function allPayouts(
  port: Pick<MerchantMoneyPort, "payouts">,
  session: Session,
): Promise<CodPayoutSummary[]> {
  const all: CodPayoutSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { items, next_cursor } = await port.payouts(session, cursor);
    all.push(...items);
    if (!next_cursor) return all;
    cursor = next_cursor;
  }
  throw new Error("too many pages");
}

/** Columns in the order of the header: from, to, payout date, parcels, amounts, status, transfer. */
export function payoutsCsv(
  items: readonly CodPayoutSummary[],
  header: string[],
  status: (status: CodPayoutSummary["status"]) => string,
  locale: string,
): string {
  return toCsv([
    header,
    ...items.map((item) => [
      item.period_from,
      item.period_to,
      item.payout_on,
      String(item.parcel_count),
      csvAmount(item.collected_millimes, locale),
      csvAmount(item.fees_millimes, locale),
      csvAmount(item.deducted_millimes, locale),
      csvAmount(item.net_millimes, locale),
      status(item.status),
      item.transferred_on ?? "",
      item.transfer_reference ?? "",
    ]),
  ]);
}
