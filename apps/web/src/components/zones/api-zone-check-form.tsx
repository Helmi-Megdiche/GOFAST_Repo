"use client";

import { useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import type { ServiceCode } from "@fastgo/domain";
import { Alert, Button, Card, Field } from "@fastgo/ui";
import { DelegationSelect } from "@/components/order/delegation-select";
import { useCatalog } from "@/components/order/use-catalog";
import { pricingPort } from "@/lib/data";
import type { ZoneAnswer } from "@/lib/data/ports";
import { InZone, OutOfZoneAnswer } from "./zone-answers";

// The API sorts the codes alphabetically.
const ORDER: ServiceCode[] = ["express", "standard", "scheduled"];

/**
 * The zone check on the API (GH-164): a délégation from the catalog and nothing else, since the
 * check uses nothing else. The answer shown is always the one of the délégation selected.
 */
export function ApiZoneCheckForm() {
  const t = useTranslations("zones");
  const a = useTranslations("order.address");
  const s = useTranslations("order.service");
  const apiError = useTranslations("apiErrors");
  const { catalog, failed, reload } = useCatalog();
  const [zoneId, setZoneId] = useState("");
  const [missing, setMissing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [answer, setAnswer] = useState<ZoneAnswer | null>(null);
  // A new pick or a new check makes an answer still on its way worthless.
  const round = useRef(0);

  function pick(next: string) {
    round.current += 1;
    setZoneId(next);
    setMissing(false);
    setChecking(false);
    setAnswer(null);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (checking) return;
    if (!zoneId) {
      setMissing(true);
      return;
    }
    const mine = ++round.current;
    setChecking(true);
    setAnswer(null);
    const next = await pricingPort().checkZone({ text: "", pin: null, zoneId });
    if (mine !== round.current) return;
    setChecking(false);
    setAnswer(next);
  }

  return (
    <Card className="flex max-w-[720px] flex-col gap-4">
      <form method="post" noValidate onSubmit={submit} className="flex flex-col gap-4">
        {failed ? (
          <Alert tone="error">
            <div className="flex flex-col items-start gap-2">
              <span>{a("delegationsFailed")}</span>
              <Button variant="secondary" size="sm" onClick={reload}>
                {s("retry")}
              </Button>
            </div>
          </Alert>
        ) : (
          <>
            <Field
              label={a("delegation")}
              error={missing ? a("delegationMissing") : undefined}
              required
            >
              <DelegationSelect
                zones={catalog?.zones ?? []}
                value={catalog ? zoneId : ""}
                onChange={(event) => pick(event.target.value)}
              />
            </Field>
            <Button type="submit" fullWidth aria-disabled={checking || undefined}>
              {checking ? t("checking") : t("submit")}
            </Button>
          </>
        )}
      </form>

      <div aria-live="polite" className="flex flex-col gap-3">
        {answer?.status === "in-zone" ? (
          <InZone services={ORDER.filter((code) => answer.services.includes(code))} />
        ) : null}
        {answer?.status === "out-of-zone" ? <OutOfZoneAnswer /> : null}
        {answer?.status === "limited" ? (
          <Alert tone="warning">{apiError("TOO_MANY_ATTEMPTS")}</Alert>
        ) : null}
        {answer?.status === "unavailable" || answer?.status === "unknown" ? (
          <Alert tone="error">{a("checkFailed")}</Alert>
        ) : null}
      </div>
    </Card>
  );
}
