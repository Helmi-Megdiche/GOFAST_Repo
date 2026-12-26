import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Card, TBody, THead, Table, Td, Th, Tr } from "@fastgo/ui";
import { ParcelLimit } from "@/components/parcel-limit";
import { FeeValue } from "@/components/placeholder-values";
import type { PublicCatalog } from "@/lib/data/public-catalog";
import { Link } from "@/i18n/navigation";
import { offerSlug } from "@/lib/seo-routes";
import { ForbiddenNotice } from "./forbidden-notice";
import { OFFER_ROWS, OfferCell } from "./offer-cells";

function RowHeader({ children }: { children: ReactNode }) {
  return (
    <th scope="row" className="border-b border-row-line px-3.5 py-3 text-start font-semibold">
      {children}
    </th>
  );
}

/** Everything on W02 that comes from the catalog: offers, parcel types, extras, forbidden objects. */
export function PriceTables({
  catalog,
  terms,
  unavailable,
}: Pick<PublicCatalog, "catalog" | "terms" | "unavailable">) {
  const t = useTranslations("services");
  const o = useTranslations("offers");
  const c = useTranslations("common");
  const p = useTranslations("placeholders");

  return (
    <>
      {unavailable ? <Alert tone="warning">{c("pricesUnavailable")}</Alert> : null}
      <Card flush>
        <Table label={t("tableLabel")}>
          <THead>
            <Tr>
              <Th>
                <span className="sr-only">{t("tableLabel")}</span>
              </Th>
              {catalog.offers.map((offer) => (
                <Th key={offer.code}>
                  <Link
                    href={`/services/${offerSlug(offer.code)}`}
                    className="underline underline-offset-2"
                  >
                    {o(`${offer.code}.name`)}
                  </Link>
                </Th>
              ))}
            </Tr>
          </THead>
          <TBody>
            {OFFER_ROWS.map((row) => (
              <Tr key={row}>
                <RowHeader>{t(`rows.${row}`)}</RowHeader>
                {catalog.offers.map((offer) => (
                  <Td key={offer.code}>
                    <OfferCell row={row} offer={offer} terms={terms} />
                  </Td>
                ))}
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>

      <div className="grid gap-4 md:grid-cols-2">
        <Card className="flex flex-col gap-2">
          <h2 className="text-h4">{t("parcelTypes.title")}</h2>
          <ul className="flex flex-col gap-2 text-sm">
            {catalog.parcelTypes.map((type) => (
              <li key={type.code} className="flex items-center justify-between gap-4">
                <span>{t(`parcelTypes.${type.code}`)}</span>
                <span className="text-end text-muted">
                  <ParcelLimit {...type} fallback={p("limit")} />
                </span>
              </li>
            ))}
          </ul>
        </Card>
        <Card className="flex flex-col gap-2">
          <h2 className="text-h4">{t("extras.title")}</h2>
          <ul className="flex flex-col gap-2 text-sm">
            {catalog.extras.map((extra) => (
              <li key={extra.code} className="flex items-center justify-between gap-4">
                <span>{t(`extras.${extra.code}`)}</span>
                <span className="text-muted">
                  <FeeValue millimes={extra.feeMillimes} />
                </span>
              </li>
            ))}
          </ul>
        </Card>
      </div>
      <ForbiddenNotice objects={catalog.forbiddenObjects} />
    </>
  );
}
