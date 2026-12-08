"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@fastgo/ui";
import { DelegationAddressField } from "@/components/order/delegation-field";
import { useRouter } from "@/i18n/navigation";
import { seedFromHome, type AddressDraft } from "@/lib/order/draft";

const empty: AddressDraft = { text: "", confirmed: false, pin: null, zone: null, landmark: "" };

/**
 * "Voir le prix" on the API (GH-164): the same street and délégation as W11 and W12, both optional,
 * checked on the pick. The délégation goes into the draft, so the funnel does not ask for it again.
 */
export function ApiQuoteForm() {
  const t = useTranslations("home.hero");
  const router = useRouter();
  const [departure, setDeparture] = useState(empty);
  const [arrival, setArrival] = useState(empty);

  return (
    <form
      method="post"
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        // Addresses never go into the URL: they go into the order draft (CMD-07, decision 3).
        seedFromHome(departure, arrival);
        router.push("/commander");
      }}
    >
      {/* Each group names its délégation: both selects have the same label. */}
      <div role="group" aria-label={t("departure")}>
        <DelegationAddressField
          label={t("departure")}
          value={departure}
          onChange={setDeparture}
          autoComplete="street-address"
          required={false}
        />
      </div>
      <div role="group" aria-label={t("arrival")}>
        <DelegationAddressField
          label={t("arrival")}
          value={arrival}
          onChange={setArrival}
          required={false}
        />
      </div>
      <Button type="submit" size="lg" fullWidth>
        {t("cta")}
      </Button>
      <p className="text-center text-xs text-muted">{t("note")}</p>
    </form>
  );
}
