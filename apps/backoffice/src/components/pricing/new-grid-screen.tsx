"use client";

import { useId, useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Button, Card, Field, Input, PageHeader, RadioCard } from "@fastgo/ui";
import { Link, useRouter } from "@/i18n/navigation";
import type { ApiClient } from "@/lib/api";
import { todayTunis } from "@/lib/dates";
import type { Company } from "@/lib/merchants";
import { fetchCatalog } from "@/lib/phone-order";
import {
  canPrepareGrid,
  createPriceList,
  fetchPriceLists,
  formFromGrid,
  parseGridForm,
  removedServices,
  type GridErrors,
  type GridForm,
  type GridScope,
  type PriceList,
  type PriceListRefusal,
} from "@/lib/price-grids";
import { canSimulateGrid, simulationContent } from "@/lib/price-simulation";
import { LINK, useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { ContractPick } from "./contract-pick";
import { PriceCards, useFocusInvalid } from "./price-cards";
import { PriceSimulation } from "./price-simulation";
import { StepFields } from "../step-fields";
import { useCreateStepWith } from "../use-step";
import { type Catalog } from "./shared";

/** DR15: the page of a new grid. */
export function NewGridScreen() {
  const role = useRole();
  return role && canPrepareGrid(role) ? <NewGrid /> : <ForbiddenPage />;
}

/** The grid in force of the contract, else the general one. */
async function baseGrid(client: ApiClient, contract: string) {
  if (contract) {
    const own = await fetchPriceLists(client, { contract_id: contract, in_force: true });
    if (own.status !== "ok" || own.items.length > 0) return own;
  }
  return fetchPriceLists(client, { scope: "general", in_force: true });
}

function NewGrid() {
  const t = useTranslations("backoffice.pricing");
  const f = useTranslations("backoffice.pricing.form");
  const { answer, reload } = useRead(fetchCatalog, "grid-catalog");
  return (
    <>
      <PageHeader
        title={t("newGrid")}
        subtitle={f("replaces")}
        actions={
          <Link href="/contrats" className={LINK}>
            {f("back")}
          </Link>
        }
      />
      {answer === null ? (
        <Loading>{f("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={f("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <NewGridForm catalog={answer.catalog} />
      )}
    </>
  );
}

function NewGridForm({ catalog }: { catalog: Catalog }) {
  const t = useTranslations("backoffice.pricing.form");
  const retry = useTranslations("backoffice.pricing")("retry");
  const offers = useTranslations("offers");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const role = useRole();
  const today = todayTunis();
  const [scope, setScope] = useState<GridScope>("general");
  const [company, setCompany] = useState<Company | null>(null);
  const [contract, setContract] = useState("");
  const contractId = scope === "contract" ? contract : "";
  const { answer, reload } = useRead(
    (client) => baseGrid(client, contractId),
    `base-grid:${contractId}`,
  );
  const base: PriceList | null = answer?.status === "ok" ? (answer.items[0] ?? null) : null;
  // Null while untouched: the form then follows the grid in force of the scope.
  const [edited, setEdited] = useState<Omit<GridForm, "effectiveOn"> | null>(null);
  const [effectiveOn, setEffectiveOn] = useState("");
  const shown = edited ?? (answer?.status === "ok" ? formFromGrid(base, locale) : null);
  const [errors, setErrors] = useState<GridErrors | null>(null);
  const [noContract, setNoContract] = useState(false);
  const refusals = useTranslations("backoffice.pricing.errors");
  const step = useCreateStepWith<PriceList, PriceListRefusal>((refusal) => refusals(refusal));
  const send = useId();
  // Stays true until the page of the grids replaces this one: a second click would make a second grid.
  const [made, setMade] = useState(false);
  const { form, flag } = useFocusInvalid();

  // Another grid is the target: the prices on screen belong to the previous one, and a contract's prices are secret (R206).
  const aim = (nextScope: GridScope, nextContract: string) => {
    setScope(nextScope);
    setContract(nextContract);
    if ((nextScope === "contract" ? nextContract : "") === contractId) return;
    setEdited(null);
    setErrors(null);
  };

  const edit = (patch: Partial<Omit<GridForm, "effectiveOn">>) => {
    if (shown) setEdited({ lines: shown.lines, fees: shown.fees, ...patch });
  };

  const content =
    shown && !(scope === "contract" && !contract)
      ? simulationContent(shown, contractId || null, locale, today)
      : null;

  // BO-14: the simulation shows the field errors as the submit does, without the start date, which it does not need.
  const check = () => {
    if (!shown) return;
    const missing = scope === "contract" && !contract;
    const parsed = parseGridForm(
      { effectiveOn: today, lines: shown.lines, fees: shown.fees },
      contractId || null,
      locale,
      today,
    );
    setNoContract(missing);
    setErrors((before) => {
      const effectiveOn = before?.effectiveOn;
      if (!parsed.ok) return { ...parsed.errors, effectiveOn };
      return effectiveOn ? { effectiveOn, lines: [], fees: {} } : null;
    });
    if (!parsed.ok || missing) flag();
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!shown) return;
    const missing = scope === "contract" && !contract;
    const parsed = parseGridForm(
      { effectiveOn, lines: shown.lines, fees: shown.fees },
      contractId || null,
      locale,
      today,
    );
    setNoContract(missing);
    setErrors(parsed.ok ? null : parsed.errors);
    if (!parsed.ok || missing) {
      flag();
      return;
    }
    const done = await step.run(JSON.stringify(parsed.body), (client, key) =>
      createPriceList(client, parsed.body, key),
    );
    if (!done) return;
    setMade(true);
    router.push(
      `/contrats?onglet=grilles${done.contract_id ? "&portee=contrat" : ""}&grille=${done.id}&nouvelle=1`,
    );
  }

  const removed = shown && base ? removedServices(shown.lines, base.prices) : [];
  return (
    <form ref={form} noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
      <StepFields step={step} send={send} className="flex flex-col gap-4">
        <Card className="flex flex-col gap-4">
          <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
            <legend className="mb-1 text-xs font-medium text-ink">{t("scope")}</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {(["general", "contract"] as const).map((value) => (
                <RadioCard
                  key={value}
                  name="scope"
                  value={value}
                  checked={scope === value}
                  onChange={() => aim(value, contract)}
                  title={t(value === "general" ? "scopeGeneral" : "scopeContract")}
                />
              ))}
            </div>
          </fieldset>
          {scope === "contract" ? (
            <ContractPick
              company={company}
              contract={contract}
              missing={noContract}
              onCompany={(next) => {
                setCompany(next);
                aim(scope, "");
              }}
              onContract={(id) => aim(scope, id)}
            />
          ) : null}
          <Field
            label={t("start")}
            required
            className="max-w-60"
            error={
              errors?.effectiveOn
                ? t(errors.effectiveOn === "past" ? "startPast" : "startRequired")
                : undefined
            }
          >
            <Input
              type="date"
              dir="ltr"
              min={today}
              value={effectiveOn}
              onChange={(e) => setEffectiveOn(e.target.value)}
            />
          </Field>
        </Card>
        {shown === null ? (
          answer === null ? (
            <Loading>{t("loading")}</Loading>
          ) : (
            <ReadError message={t("error")} retry={retry} onRetry={reload} />
          )
        ) : (
          <>
            <PriceCards
              lines={shown.lines}
              fees={shown.fees}
              errors={errors}
              catalog={catalog}
              onChange={edit}
              onLineCount={() =>
                setErrors((e) => (e ? { ...e, lines: [], noLines: undefined } : e))
              }
            >
              {removed.map((service) => (
                <Alert key={service} tone="warning">
                  {t("removedService", { service: offers(`${service}.name`) })}
                </Alert>
              ))}
            </PriceCards>
          </>
        )}
      </StepFields>
      {/* Outside the branch above, so a result already asked for says it is stale while another scope loads. */}
      {role && canSimulateGrid(role) ? (
        <PriceSimulation content={content} disabled={shown === null} onAsk={check} />
      ) : null}
      {shown === null ? null : (
        <>
          {step.error ? <Alert tone="error">{step.error}</Alert> : null}
          <Button
            id={send}
            type="submit"
            className="self-start"
            disabled={step.busy || made}
            aria-busy={step.busy || made}
          >
            {step.busy || made ? t("sending") : t("submit")}
          </Button>
        </>
      )}
    </form>
  );
}
