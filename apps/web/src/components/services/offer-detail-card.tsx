import { useTranslations } from "next-intl";
import { Alert, Card, TBody, Table, Td, Tr } from "@fastgo/ui";
import type { PublicCatalog, PublicOffer } from "@/lib/data/public-catalog";
import { OFFER_ROWS, OfferCell } from "./offer-cells";

/** The rows of one offer (delay, cut-off, from-price, proof, COD): the values of the /services table. */
export function OfferDetailCard({
  offer,
  terms,
  unavailable,
}: {
  offer: PublicOffer;
  terms: PublicCatalog["terms"];
  unavailable: PublicCatalog["unavailable"];
}) {
  const t = useTranslations("services");
  const o = useTranslations("offers");
  const c = useTranslations("common");

  return (
    <>
      {unavailable ? <Alert tone="warning">{c("pricesUnavailable")}</Alert> : null}
      <Card flush>
        <Table label={`${t("tableLabel")} : ${o(`${offer.code}.name`)}`}>
          <TBody>
            {OFFER_ROWS.map((row) => (
              <Tr key={row}>
                <th
                  scope="row"
                  className="border-b border-row-line px-3.5 py-3 text-start font-semibold"
                >
                  {t(`rows.${row}`)}
                </th>
                <Td>
                  <OfferCell row={row} offer={offer} terms={terms} />
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
    </>
  );
}
