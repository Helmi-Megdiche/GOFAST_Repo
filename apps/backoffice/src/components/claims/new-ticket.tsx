"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  CLAIM_CATEGORIES,
  CLAIM_MESSAGE_MAX_CHARS,
  claimMessageProblem,
  normalizeTrackingCode,
} from "@fastgo/domain";
import { Alert, Button, Dialog, Field, Input, Select, Textarea } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { createTicket } from "@/lib/claims";
import { useClaimStep, useCategoryLabel } from "./shared";

const EMPTY = { order: "", category: "", message: "" };

/** A claim opened for a customer on the phone (POST /v1/tickets). The message is theirs to read. */
export function NewTicket() {
  const t = useTranslations("backoffice.claims.new");
  const composer = useTranslations("backoffice.claims.composer");
  const category = useCategoryLabel();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [checked, setChecked] = useState(false);
  const { busy, error, setError, run } = useClaimStep<{ ref: string }>();
  const problem = claimMessageProblem(form.message);
  const messageError =
    problem === "minLength"
      ? composer("required")
      : problem === "maxLength"
        ? composer("tooLong", { max: String(CLAIM_MESSAGE_MAX_CHARS) })
        : problem
          ? composer("invalidText")
          : undefined;
  const set = (patch: Partial<typeof EMPTY>) => setForm((f) => ({ ...f, ...patch }));
  async function submit() {
    setChecked(true);
    const order_code = normalizeTrackingCode(form.order);
    if (!order_code || !form.category || problem) return;
    const body = { order_code, category: form.category, message: form.message };
    const created = await run(JSON.stringify(body), (client, key) =>
      createTicket(client, body, key),
    );
    if (created) router.push(`/reclamations/${created.ref}`);
  }
  return (
    <>
      <Button
        data-new-ticket
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        {t("button")}
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        locked={busy}
        title={t("title")}
        actions={
          <>
            <Button type="submit" variant="secondary" disabled={busy} autoFocus>
              {t("cancel")}
            </Button>
            <Button onClick={() => void submit()} disabled={busy} aria-busy={busy}>
              {t("submit")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-ink">
          <Field
            label={t("order")}
            error={checked && !form.order.trim() ? t("orderRequired") : undefined}
          >
            <Input
              dir="ltr"
              autoComplete="off"
              value={form.order}
              onChange={(e) => set({ order: e.target.value })}
            />
          </Field>
          <Field label={t("category")} error={checked && !form.category ? t("choose") : undefined}>
            <Select value={form.category} onChange={(e) => set({ category: e.target.value })}>
              <option value="">{t("choose")}</option>
              {CLAIM_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {category(c)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("message")} hint={t("hint")} error={checked ? messageError : undefined}>
            <Textarea
              dir="auto"
              value={form.message}
              onChange={(e) => set({ message: e.target.value })}
            />
          </Field>
          {error ? <Alert tone="error">{error}</Alert> : null}
        </div>
      </Dialog>
    </>
  );
}
