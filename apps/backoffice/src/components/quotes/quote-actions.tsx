"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { todayTunis } from "@/lib/dates";
import {
  QUOTE_LANGS,
  approveQuote,
  canApproveQuote,
  canPrepareQuote,
  closeQuote,
  contractQuote,
  downloadQuotePdf,
  quoteSteps,
  type Quote,
  type QuoteLang,
  type QuoteOutcome,
} from "@/lib/merchant-quotes";
import type { Company } from "@/lib/merchants";
import { ConfirmDialog } from "../confirm-dialog";
import { Name } from "../format";
import { CompanyPicker } from "../merchants/contracts";
import { LINK, useRole } from "../merchants/shared";
import { saveFile } from "../save-file";
import { useSession } from "../session";
import { useQuoteStep } from "./shared";

type Ask = "approve" | "accept" | "refuse" | "withdraw" | "contract";
const OUTCOMES = { accept: "accepted", refuse: "refused", withdraw: "withdrawn" } as const;

/** What the person may do with the quote in its state. */
export function QuoteActions({
  quote,
  onDone,
  onStale,
}: {
  quote: Quote;
  onDone: (quote: Quote, said: string) => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.quotes.actions");
  const role = useRole();
  const { state } = useSession();
  const [asked, setAsked] = useState<Ask | null>(null);
  if (!role) return null;
  const may = quoteSteps(quote);
  const prepares = canPrepareQuote(role);
  const approves = may.approve && canApproveQuote(role);
  const own = state.phase === "ready" && state.me?.account_id === quote.created_by;
  const ask = (next: Ask, label: string, variant?: "secondary" | "danger") => (
    <Button variant={variant} onClick={() => setAsked(next)}>
      {label}
    </Button>
  );
  const done = (next: Quote, step: Ask) => {
    setAsked(null);
    onDone(next, t(`done.${step}`));
  };
  const close = (stale: boolean) => {
    setAsked(null);
    if (stale) onStale();
  };
  return (
    <Card as="section" aria-labelledby="quote-actions" className="flex flex-col gap-3">
      <h2 id="quote-actions" className="text-h4">
        {t("title")}
      </h2>
      {approves ? (
        own ? (
          <p className="text-sm text-muted">{t("own")}</p>
        ) : (
          ask("approve", t("approve"))
        )
      ) : null}
      {quote.status === "draft" && !quote.expired && !canApproveQuote(role) ? (
        <p className="text-sm text-muted">{t("waitsApproval")}</p>
      ) : null}
      {!prepares && quote.status === "withdrawn" ? (
        <p className="text-sm text-muted">{t("withdrawn")}</p>
      ) : null}
      {!prepares && quote.status === "draft" && quote.expired ? (
        <p className="text-sm text-muted">{t("expired")}</p>
      ) : null}
      {may.pdf ? <Pdf quote={quote} /> : null}
      {prepares ? (
        <>
          {may.accept ? ask("accept", t("accept")) : null}
          {may.refuse ? ask("refuse", t("refuse"), "danger") : null}
          {may.contract ? ask("contract", t("contract")) : null}
        </>
      ) : null}
      {quote.status === "contracted" && quote.contract_id && quote.price_list_id ? (
        <div className="flex flex-col items-start gap-2 text-sm">
          <p className="text-muted">{t("contracted")}</p>
          <Link href="/contrats?onglet=contrats" className={LINK}>
            {t("toContracts")}
          </Link>
          <Link
            href={`/contrats?onglet=grilles&portee=contrat&grille=${quote.price_list_id}`}
            className={LINK}
          >
            {t("toGrid")}
          </Link>
        </div>
      ) : null}
      {prepares ? (
        <>
          {may.withdraw ? ask("withdraw", t("withdraw"), "danger") : null}
          <Button as={Link} variant="secondary" href={`/contrats/devis/nouveau?modele=${quote.id}`}>
            {t("again")}
          </Button>
        </>
      ) : null}
      {asked === "approve" || asked === "accept" || asked === "refuse" || asked === "withdraw" ? (
        <StepDialog quote={quote} step={asked} onDone={done} onClose={close} />
      ) : null}
      {asked === "contract" ? <ContractDialog quote={quote} onDone={done} onClose={close} /> : null}
    </Card>
  );
}

function Pdf({ quote }: { quote: Quote }) {
  const t = useTranslations("backoffice.quotes.pdf");
  const errors = useTranslations("backoffice.quotes.errors");
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function download(lang: QuoteLang) {
    setBusy(true);
    setError(null);
    const answer = await downloadQuotePdf(client, quote, lang);
    setBusy(false);
    if (answer.status === "ok") saveFile(answer.blob, answer.fileName);
    else if (answer.status === "unauthorized") reload();
    else setError(errors(answer.status === "refused" ? answer.refusal : "unavailable"));
  }
  return (
    <div role="group" aria-label={t("title")} className="flex flex-col gap-2">
      <p className="text-sm font-medium text-ink">{t("title")}</p>
      <div className="flex flex-wrap gap-2">
        {QUOTE_LANGS.map((lang) => (
          <Button
            key={lang}
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void download(lang)}
          >
            <span lang={lang}>{t(`lang.${lang}`)}</span>
          </Button>
        ))}
      </div>
      {error ? <Alert tone="error">{error}</Alert> : null}
    </div>
  );
}

function StepDialog({
  quote,
  step,
  onDone,
  onClose,
}: {
  quote: Quote;
  step: Exclude<Ask, "contract">;
  onDone: (quote: Quote, step: Ask) => void;
  onClose: (stale: boolean) => void;
}) {
  const t = useTranslations("backoffice.quotes.dialog");
  const send = useQuoteStep<Quote>();
  async function confirm() {
    const outcome: QuoteOutcome | null = step === "approve" ? null : OUTCOMES[step];
    const done = await send.run(`${step}:${quote.id}`, (client, key) =>
      outcome ? closeQuote(client, quote.id, outcome, key) : approveQuote(client, quote.id, key),
    );
    if (done) onDone(done, step);
  }
  return (
    <ConfirmDialog
      destructive={step === "refuse" || step === "withdraw"}
      open
      title={t(`${step}.title`)}
      confirm={t(`${step}.confirm`)}
      cancel={t("cancel")}
      sending={t("sending")}
      busy={send.busy}
      error={send.error}
      onConfirm={() => void confirm()}
      onClose={() => onClose(send.error !== null)}
    >
      <p>{t.rich(`${step}.text`, { shop: () => <Name>{quote.shop}</Name> })}</p>
    </ConfirmDialog>
  );
}

/** A draft contract and its draft price grid (R206): the company, and the day the grid starts. */
function ContractDialog({
  quote,
  onDone,
  onClose,
}: {
  quote: Quote;
  onDone: (quote: Quote, step: Ask) => void;
  onClose: (stale: boolean) => void;
}) {
  const t = useTranslations("backoffice.quotes.dialog");
  const form = useTranslations("backoffice.pricing.form");
  const company = useTranslations("backoffice.contracts.create");
  const send = useQuoteStep<Quote>();
  const [picked, setPicked] = useState<Company | null>(null);
  const [start, setStart] = useState("");
  const [problem, setProblem] = useState<{ company?: boolean; start?: "required" | "past" }>({});
  const today = todayTunis();
  const companyId = quote.company_id ?? picked?.id;

  async function confirm() {
    const late = !start ? "required" : start < today ? "past" : undefined;
    setProblem({ company: !companyId, start: late });
    if (!companyId || late) {
      // After the render that marks the fields.
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>('dialog [aria-invalid="true"]')?.focus(),
      );
      return;
    }
    const body = { company_id: companyId, effective_on: start };
    const done = await send.run(`contract:${quote.id}:${JSON.stringify(body)}`, (client, key) =>
      contractQuote(client, quote.id, body, key),
    );
    if (done) onDone(done, "contract");
  }
  return (
    <ConfirmDialog
      open
      title={t("contract.title")}
      confirm={t("contract.confirm")}
      cancel={t("cancel")}
      sending={t("sending")}
      busy={send.busy}
      error={send.error}
      onConfirm={() => void confirm()}
      onClose={() => onClose(send.error !== null)}
    >
      <p>{t("contract.text")}</p>
      {quote.company_id ? (
        <p className="flex flex-col">
          <span className="text-xs font-medium text-ink">{company("company")}</span>
          <span className="text-base text-ink">
            <Name>{quote.company_name}</Name>
          </span>
          <span className="text-xs text-muted">{t("contract.locked")}</span>
        </p>
      ) : (
        <CompanyPicker
          value={picked}
          onPick={setPicked}
          error={problem.company && !picked ? company("companyMissing") : undefined}
        />
      )}
      <Field
        label={form("start")}
        required
        error={
          problem.start ? form(problem.start === "past" ? "startPast" : "startRequired") : undefined
        }
      >
        <Input
          type="date"
          dir="ltr"
          min={today}
          value={start}
          onChange={(e) => setStart(e.target.value)}
        />
      </Field>
    </ConfirmDialog>
  );
}
