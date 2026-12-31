import type { components } from "@fastgo/contract";
import { rightOf, type BackofficeRole } from "@fastgo/domain";
import { sendStep, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";

// ADM4 (A25 "Frais et majorations", CMD-04, R207): the night, rain and high-demand surcharges.

export type Surcharge = components["schemas"]["Surcharge"];
export type SurchargeCode = components["schemas"]["SurchargeCode"];
export type SurchargeSettingName = components["schemas"]["SurchargeSettingName"];

export const canSwitchSurcharge = (role: BackofficeRole): boolean => rightOf(role, "DR15") !== "–";

export type SurchargeValue = {
  setting: SurchargeSettingName;
  unit: "millimes" | "hour";
  value: number | null;
};

/** The values of one surcharge, each under the name a change request uses. */
export function surchargeValues(s: Surcharge): SurchargeValue[] {
  const money: SurchargeValue[] = [
    { setting: `${s.code}_surcharge_millimes`, unit: "millimes", value: s.amount_millimes },
    { setting: `${s.code}_ceiling_millimes`, unit: "millimes", value: s.ceiling_millimes },
  ];
  if (s.code !== "night") return money;
  return [
    ...money,
    { setting: "night_start_hour", unit: "hour", value: s.start_hour },
    { setting: "night_end_hour", unit: "hour", value: s.end_hour },
  ];
}

export const isComplete = (s: Surcharge): boolean =>
  surchargeValues(s).every((v) => v.value !== null);

/** A key of `backoffice.pricing.surcharges.errors`. */
export type SurchargeRefusal = "incomplete" | "amountAboveCeiling" | "forbidden" | "invalid";

export function surchargeRefusalOf(status: number, body: unknown): SurchargeRefusal | null {
  const error = (body as { error?: { fields?: { reason?: string }[] } } | undefined)?.error;
  if ((error?.fields ?? []).some((f) => f.reason === "surchargeIncomplete")) return "incomplete";
  if ((error?.fields ?? []).some((f) => f.reason === "amountAboveCeiling"))
    return "amountAboveCeiling";
  if (status === 403) return "forbidden";
  return status === 400 || status === 422 ? "invalid" : null;
}

export type SurchargesAnswer =
  { status: "ok"; items: Surcharge[] } | { status: "unauthorized" | "forbidden" | "unavailable" };

export async function fetchSurcharges(client: ApiClient): Promise<SurchargesAnswer> {
  try {
    const { data, response } = await client.GET("/v1/surcharges");
    if (response.ok && data) return { status: "ok", items: data.items };
    const code = response.status;
    return { status: code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export const switchSurcharge = (
  client: ApiClient,
  code: SurchargeCode,
  active: boolean,
): Promise<StepAnswerOf<Surcharge, SurchargeRefusal>> =>
  sendStep(
    () => client.PATCH("/v1/surcharges/{code}", { params: { path: { code } }, body: { active } }),
    surchargeRefusalOf,
  );
