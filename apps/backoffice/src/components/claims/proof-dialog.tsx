"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog } from "@fastgo/ui";
import { DateTime } from "@/components/format";
import { fetchProofs, proofImageHref } from "@/lib/claims";
import { Loading } from "../orders/read-states";
import { useRead } from "../orders/use-read";

/** "Voir la preuve de remise": the accepted proof of each parcel, read through the claim only. */
export function ProofButton({ ticketRef }: { ticketRef: string }) {
  const t = useTranslations("backoffice.claims.proof");
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button data-proof variant="secondary" size="sm" onClick={() => setOpen(true)}>
        {t("button")}
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={t("title")}
        actions={
          <Button type="submit" variant="secondary" autoFocus>
            {t("close")}
          </Button>
        }
      >
        {open ? <Proofs ticketRef={ticketRef} /> : null}
      </Dialog>
    </>
  );
}

function Proofs({ ticketRef }: { ticketRef: string }) {
  const t = useTranslations("backoffice.claims.proof");
  const loading = useTranslations("backoffice.claims")("loading");
  const { answer } = useRead((client) => fetchProofs(client, ticketRef), `proofs ${ticketRef}`);
  if (answer === null) return <Loading>{loading}</Loading>;
  if (answer.status !== "ok") return <Alert tone="error">{t("error")}</Alert>;
  if (answer.item.items.length === 0) return <p>{t("none")}</p>;
  return (
    <ul tabIndex={0} className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto">
      {answer.item.items.map((proof, index) => {
        const number = String(index + 1);
        return (
          <li key={proof.parcel_id} className="flex flex-col gap-2">
            <p className="font-semibold text-ink">{t("parcel", { number })}</p>
            <DateTime value={proof.captured_at} />
            {proof.code_verified ? <p>{t("verified")}</p> : null}
            {!proof.code_verified && proof.images.length === 0 ? <p>{t("noImage")}</p> : null}
            {proof.images.map((image) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={image.id}
                src={proofImageHref(ticketRef, image.id)}
                alt={t(image.kind, { number })}
                /* The pad exports black strokes on nothing: paper stays white in dark mode (ESP-07). */
                className="w-full rounded-md border border-line bg-white"
              />
            ))}
          </li>
        );
      })}
    </ul>
  );
}
