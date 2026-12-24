import type { components } from "@fastgo/contract";
import {
  millimesInputText,
  parseMillimes,
  toLatinDigits,
  type BackofficeRole,
  type ServiceCode,
} from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import { sendStep, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import {
  canApproveGrid,
  canPrepareGrid,
  parseGridForm,
  priceListRefusalOf,
  type GridForm,
  type LineForm,
  type PriceListRefusal,
} from "./price-grids";

// BO-14 (XB5): what the orders of the last 30 days would cost on a grid that is not applied.

export type PriceSimulation = components["schemas"]["PriceSimulation"];
export type PriceSimulationRequest = components["schemas"]["PriceSimulationRequest"];

export const canSimulateGrid = (role: BackofficeRole): boolean =>
  canPrepareGrid(role) || canApproveGrid(role);

export const simulateGrid = (
  client: ApiClient,
  body: PriceSimulationRequest,
): Promise<StepAnswerOf<PriceSimulation, PriceListRefusal>> =>
  sendStep(() => client.POST("/v1/price-simulations", { body }), priceListRefusalOf);

/** The grid of the form as the simulation takes it, or null while a field is wrong. No start date is needed. */
export function simulationContent(
  form: Pick<GridForm, "lines" | "fees">,
  contractId: string | null,
  locale: Locale,
  today: string,
): PriceSimulationRequest | null {
  const parsed = parseGridForm(
    { effectiveOn: today, lines: form.lines, fees: form.fees },
    contractId,
    locale,
    today,
  );
  if (!parsed.ok) return null;
  const { prices, fees, contract_id } = parsed.body;
  return { prices, ...(fees ? { fees } : {}), ...(contract_id ? { contract_id } : {}) };
}

/** A percentage in tenths of a percent: above -100, at most 1000, one decimal. */
function tenthsOf(text: string): number | null {
  const match = /^([+\-\u2212]?)(\d{1,4})(?:[.,](\d))?$/.exec(toLatinDigits(text).trim());
  if (!match) return null;
  const size = Number(match[2]) * 10 + Number(match[3] ?? 0);
  const tenths = match[1] === "-" || match[1] === "\u2212" ? -size : size;
  return tenths > -1000 && tenths <= 10_000 ? tenths : null;
}

export type Raise =
  | { ok: true; lines: LineForm[] }
  /** `percent`: the text is not accepted. `base`: a base price of the service cannot be read. */
  | { ok: false; error: "percent" | "base" };

/** Applies a percentage to the base of every line of one service, to the nearest millime. */
export function raiseBase(
  lines: readonly LineForm[],
  service: ServiceCode,
  percentText: string,
  locale: Locale,
): Raise {
  const tenths = tenthsOf(percentText);
  if (tenths === null) return { ok: false, error: "percent" };
  const next: LineForm[] = [];
  for (const line of lines) {
    if (line.service !== service) {
      next.push(line);
      continue;
    }
    const base = parseMillimes(line.base, locale);
    if (!base.ok || base.millimes === null) return { ok: false, error: "base" };
    // Integers only: money is never a float. Both factors are positive, so +500 rounds half up.
    const millimes = Number((BigInt(base.millimes) * BigInt(1000 + tenths) + 500n) / 1000n);
    if (!Number.isSafeInteger(millimes)) return { ok: false, error: "base" };
    next.push({ ...line, base: millimesInputText(millimes, locale) });
  }
  return { ok: true, lines: next };
}
