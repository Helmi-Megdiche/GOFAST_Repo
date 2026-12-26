"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Dialog, Field, Input, Ltr } from "@fastgo/ui";
import { Link, useRouter } from "@/i18n/navigation";
import { scanQuery, searchParcels, type ParcelRow } from "@/lib/parcels";
import { useSession } from "../session";

type Result =
  | { kind: "none"; code: string }
  | { kind: "several"; items: ParcelRow[] }
  | { kind: "tooLong" | "error" | "forbidden" }
  | null;

/**
 * BO-08: a hand scanner types the number and sends Enter. One parcel opens its page; several (a tracking number) are listed; nothing found
 * keeps the text selected, so the next scan replaces it.
 */
export function ScanDialog({ onClose }: { onClose: () => void }) {
  const t = useTranslations("backoffice.parcels.scan");
  const status = useTranslations("parcels.status");
  const next = useTranslations("backoffice.parcels.next");
  const { client, reload } = useSession();
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>(null);
  // The last search wins; none counts once the dialog is closed.
  const asked = useRef(0);
  useEffect(() => () => void (asked.current = -1), []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    input.current?.select();
    if (text.trim() === "") return;
    const q = scanQuery(text);
    if (q === null) return setResult({ kind: "tooLong" });
    const mine = ++asked.current;
    setBusy(true);
    setResult(null);
    const answer = await searchParcels(client, q);
    if (asked.current !== mine) return;
    setBusy(false);
    if (answer.status === "unauthorized") return reload();
    if (answer.status === "forbidden") return setResult({ kind: "forbidden" });
    if (answer.status === "unavailable") return setResult({ kind: "error" });
    const items = answer.status === "ok" ? answer.items : [];
    if (items.length === 1) return router.push(`/colis/${items[0]!.parcel_id}`);
    setResult(items.length === 0 ? { kind: "none", code: q } : { kind: "several", items });
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t("title")}
      actions={
        <Button type="submit" variant="ghost">
          {t("close")}
        </Button>
      }
    >
      <form onSubmit={submit} className="flex items-end gap-2">
        <Field label={t("field")} hint={t("hint")} className="min-w-0 flex-1">
          <Input
            ref={input}
            autoFocus
            dir="ltr"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </Field>
      </form>
      <div aria-live="polite" className="mt-3">
        {busy ? <p>{t("busy")}</p> : null}
        {result?.kind === "none" ? (
          <Alert tone="warning">
            {t.rich("none", { code: () => <Ltr mono>{result.code}</Ltr> })}
          </Alert>
        ) : null}
        {result && result.kind !== "none" && result.kind !== "several" ? (
          <Alert tone="error">{t(result.kind)}</Alert>
        ) : null}
        {result?.kind === "several" ? (
          <>
            <p>{t("several")}</p>
            <ul className="mt-2 flex flex-col gap-1">
              {result.items.map((parcel) => (
                <li key={parcel.parcel_id}>
                  <Link
                    href={`/colis/${parcel.parcel_id}`}
                    className="flex items-center justify-between gap-3 rounded-lg border border-line px-3 py-2 text-ink"
                  >
                    <Ltr mono>{parcel.barcode}</Ltr>
                    <span className="flex flex-wrap items-center justify-end gap-2 text-muted">
                      {status(parcel.status)}
                      {parcel.next_action === "recover" ? (
                        <Badge tone="danger">{next("recover")}</Badge>
                      ) : null}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
