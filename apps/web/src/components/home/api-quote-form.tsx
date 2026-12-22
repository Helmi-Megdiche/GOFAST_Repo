"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Input } from "@fastgo/ui";
import { DelegationSelect } from "@/components/order/delegation-select";
import { useDelegationAddress } from "@/components/order/delegation-field";
import { useRouter } from "@/i18n/navigation";
import { typedAddress } from "@/lib/order/funnel";
import { seedFromHome, type AddressDraft } from "@/lib/order/draft";

const empty: AddressDraft = { text: "", confirmed: false, pin: null, zone: null, landmark: "" };

/**
 * "Voir le prix" on the API (GH-164): the same street and délégation as W11 and W12, both optional,
 * checked on the pick. The délégation goes into the draft, so the funnel does not ask for it again.
 *
 * Laid out like the mockup's form (Main): one labelled row per address with the ring and dot route
 * marks, the placeholder, and one hint for both rows. The délégation sits beside the street from
 * `md` and under it on a phone.
 */
export function ApiQuoteForm() {
  const t = useTranslations("home.hero");
  const a = useTranslations("order.address");
  const router = useRouter();
  const hintId = useId();
  const [departure, setDeparture] = useState(empty);
  const [arrival, setArrival] = useState(empty);

  return (
    <form
      method="post"
      noValidate
      className="flex flex-col gap-2.5"
      onSubmit={(event) => {
        event.preventDefault();
        // Addresses never go into the URL: they go into the order draft (CMD-07, decision 3).
        seedFromHome(departure, arrival);
        router.push("/commander");
      }}
    >
      <div className="flex flex-col gap-2.5">
        <AddressRow
          mark="departure"
          label={t("departure")}
          value={departure}
          onChange={setDeparture}
          autoComplete="street-address"
          hintId={hintId}
        />
        <AddressRow
          mark="arrival"
          label={t("arrival")}
          value={arrival}
          onChange={setArrival}
          hintId={hintId}
        />
      </div>
      <p id={hintId} className="ps-[26px] text-2xs text-muted">
        {a("delegationHint")}
      </p>
      <Button type="submit" size="lg" fullWidth>
        {t("cta")}
      </Button>
      <p className="text-center text-xs text-muted">{t("note")}</p>
    </form>
  );
}

/** The dashed line of the route marks, in the 26 px column at the start of each row. */
const LINE = "absolute start-[7px] border-s-2 border-dashed border-field-border";

/**
 * One address: its route mark, the street and the délégation. The group names the délégation, whose
 * own label is not shown: its empty choice reads "Délégation" and the hint under the rows says what
 * to do with it.
 */
function AddressRow({
  mark,
  label,
  value,
  onChange,
  autoComplete = "off",
  hintId,
}: {
  mark: "departure" | "arrival";
  label: string;
  value: AddressDraft;
  onChange: (next: AddressDraft) => void;
  autoComplete?: string;
  hintId: string;
}) {
  const t = useTranslations("home.hero");
  const a = useTranslations("order.address");
  const s = useTranslations("order.service");
  const apiError = useTranslations("apiErrors");
  const id = useId();
  const { catalog, failed, reload, pick, status, checkFailed, retryCheck } = useDelegationAddress(
    value,
    onChange,
  );

  return (
    <div
      role="group"
      aria-label={label}
      className="grid grid-cols-[26px_minmax(0,1fr)] md:grid-cols-[26px_minmax(0,1fr)_168px]"
    >
      {/* Route marks: a ring at the departure, a dot at the arrival, a dashed line between. The
          street input is 48 px high at the bottom of this cell, so the mark is centred on it. */}
      <span aria-hidden="true" className="relative col-start-1 row-start-1">
        {mark === "departure" ? (
          <>
            <span className={`${LINE} bottom-0 h-4`} />
            <span className="absolute start-0 bottom-4 size-4 rounded-full border-[3px] border-orange bg-surface" />
          </>
        ) : (
          <>
            <span className={`${LINE} top-0 bottom-8`} />
            <span className="absolute start-0 bottom-4 size-4 rounded-full bg-orange" />
          </>
        )}
      </span>
      {mark === "departure" ? (
        // The line goes on under the departure, down to the arrival row (10 px further).
        <span aria-hidden="true" className="relative col-start-1 row-start-2 row-end-5 -mb-2.5">
          <span className={`${LINE} inset-y-0`} />
        </span>
      ) : null}

      <div className="col-start-2 row-start-1 flex min-w-0 flex-col gap-1.5">
        <label htmlFor={id} className="text-xs font-medium text-ink">
          {label}
        </label>
        <Input
          id={id}
          value={value.text}
          placeholder={t("addressPlaceholder")}
          autoComplete={autoComplete}
          aria-describedby={hintId}
          className="h-12 text-md"
          onChange={(event) => onChange(typedAddress(value, event.target.value))}
        />
      </div>

      {failed ? (
        <div className="col-start-2 row-start-2 mt-2 md:col-span-2">
          <Alert tone="error">
            <div className="flex flex-col items-start gap-2">
              <span>{a("delegationsFailed")}</span>
              <Button variant="secondary" size="sm" onClick={reload}>
                {s("retry")}
              </Button>
            </div>
          </Alert>
        </div>
      ) : (
        <div className="col-start-2 row-start-2 mt-2 min-w-0 md:col-start-3 md:row-start-1 md:ms-2 md:mt-0 md:self-end">
          <DelegationSelect
            zones={catalog?.zones ?? []}
            aria-label={a("delegation")}
            emptyLabel={a("delegation")}
            value={catalog && value.zoneId ? value.zoneId : ""}
            className="h-12 text-md"
            onChange={(event) => pick(event.target.value)}
          />
        </div>
      )}

      {/* Always there, so a screen reader hears the answer; it takes no room while it is empty. */}
      <p
        role="status"
        className={`col-start-2 row-start-3 text-xs font-medium md:col-span-2 [&:not(:empty)]:mt-1.5 ${
          value.zone?.status === "out-of-zone" ? "text-danger" : "text-success"
        }`}
      >
        {status}
      </p>
      {checkFailed ? (
        <div className="col-start-2 row-start-4 mt-2 md:col-span-2">
          <Alert tone="error">
            <div className="flex flex-col items-start gap-2">
              <span>
                {checkFailed === "limited" ? apiError("TOO_MANY_ATTEMPTS") : a("checkFailed")}
              </span>
              <Button variant="secondary" size="sm" onClick={retryCheck}>
                {s("retry")}
              </Button>
            </div>
          </Alert>
        </div>
      ) : null}
    </div>
  );
}
