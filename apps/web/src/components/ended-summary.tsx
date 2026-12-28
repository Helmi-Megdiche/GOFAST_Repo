import { useTranslations } from "next-intl";
import { DateTime } from "@/components/money";
import { endedOutcome, type EndedOrder } from "@/lib/order/ended";

/**
 * D5: a delivery that is over says how it ended and when, where an arrival time stood. A fragment:
 * the page lays the sentence and the date out. `as` is the element of the sentence.
 */
export function EndedSummary({
  order,
  as: Sentence,
}: {
  order: EndedOrder;
  as: "h1" | "h2" | "p";
}) {
  const o = useTranslations("orders");
  const outcome = endedOutcome(order);
  if (!outcome) return null;
  return (
    <>
      <Sentence className="font-display text-2xl leading-tight font-bold">
        {outcome.status === "canceled"
          ? o("client.canceled")
          : outcome.partly
            ? o("ended.returnedPartly")
            : o(`ended.${outcome.status}`, { count: outcome.count })}
      </Sentence>
      {outcome.atUtc ? (
        <p className="text-sm">
          <DateTime value={outcome.atUtc} />
        </p>
      ) : null}
    </>
  );
}
