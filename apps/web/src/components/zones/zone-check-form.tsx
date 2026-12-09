"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { usesApi } from "@/lib/api/domains";
import { checkZone } from "@/lib/data/zones";
import { type ZoneResult } from "@fastgo/domain";
import { zoneFormSchema, type ZoneFormValues } from "@/lib/forms/schemas";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { ApiZoneCheckForm } from "./api-zone-check-form";
import { InZone, OutOfZoneAnswer } from "./zone-answers";

type State = { kind: "idle" } | { kind: "loading" } | { kind: "done"; result: ZoneResult };

/** Zone check (FE-04). On the API the délégation is picked (GH-164). */
export function ZoneCheckForm() {
  return usesApi("pricing") ? <ApiZoneCheckForm /> : <TextZoneCheckForm />;
}

/** The mock: in zone, out of zone, or an address we do not recognise. */
function TextZoneCheckForm() {
  const t = useTranslations("zones");
  const message = useErrorMessage();
  const [state, setState] = useState<State>({ kind: "idle" });
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<ZoneFormValues>({
    resolver: zodResolver(zoneFormSchema),
    defaultValues: { address: "" },
  });

  const onSubmit = handleSubmit(async ({ address }) => {
    if (state.kind === "loading") return;
    setState({ kind: "loading" });
    setState({ kind: "done", result: await checkZone(address) });
  });

  const result = state.kind === "done" ? state.result : null;

  return (
    <Card className="flex max-w-[720px] flex-col gap-4">
      <form method="post" noValidate onSubmit={onSubmit} className="flex flex-col gap-4">
        <Field label={t("addressLabel")} error={message(errors.address?.message)}>
          <Input
            placeholder={t("addressPlaceholder")}
            autoComplete="street-address"
            {...register("address")}
          />
        </Field>
        <Button type="submit" fullWidth aria-disabled={state.kind === "loading" || undefined}>
          {state.kind === "loading" ? t("checking") : t("submit")}
        </Button>
      </form>

      <div aria-live="polite" className="flex flex-col gap-3">
        {result?.status === "in-zone" ? <InZone services={result.services} /> : null}
        {result?.status === "out-of-zone" ? <OutOfZoneAnswer /> : null}
        {result?.status === "unknown" ? (
          <>
            <Alert tone="info">
              <b>{t("unknown.title")}</b>
              <br />
              {t("unknown.text")}
            </Alert>
            <Button as={Link} href="/contact" variant="ghost">
              {t("unknown.contact")}
            </Button>
          </>
        ) : null}
      </div>
    </Card>
  );
}
