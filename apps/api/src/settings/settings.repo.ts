import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  SettingChangeCreateIn,
  SettingChangeOut,
  SettingChangePageOut,
  SettingChangeQuery,
  SettingNameOut,
  SettingListOut,
  SettingsPort,
} from "./settings.service.ts";

type Raw = Record<string, unknown>;

/** The values of the surcharges (contract `SurchargeSettingName`): changed like a setting, listed by `listSurcharges` only. */
export const SURCHARGE_SETTING_NAMES = [
  "night_surcharge_millimes",
  "night_ceiling_millimes",
  "night_start_hour",
  "night_end_hour",
  "rain_surcharge_millimes",
  "rain_ceiling_millimes",
  "demand_surcharge_millimes",
  "demand_ceiling_millimes",
] as const satisfies readonly components["schemas"]["SurchargeSettingName"][];

/** Every platform setting, once, in the order of the contract's `SettingName` (a test compares the two, and `gestion.setting_rule`). */
export const SETTING_NAMES = [
  "cash_ceiling_b2b_millimes",
  "cash_ceiling_b2c_millimes",
  "cash_warn_percent",
  "cash_handover_cutoff_hour",
  "cash_answer_hours",
  "auto_confirm_max_millimes",
  "auto_confirm_refusals_count",
  "auto_confirm_refusals_days",
  "mission_offer_seconds",
  "mission_refusals_alert",
  "driver_presence_seconds",
  "proof_distance_alert_m",
  "driver_alerts_escalate_count",
  "driver_alerts_window_hours",
  "promise_express_hours",
  "promise_standard_days",
  "confirm_alert_express_minutes",
  "confirm_alert_standard_minutes",
  "cancel_fee_millimes",
  "retry_fee_millimes",
  "return_fee_millimes",
  "travel_fee_millimes",
  "auto_dispatch_lead_minutes",
  "document_order_months",
  "document_customer_months",
  "document_contract_months",
  "document_driver_months",
  "document_vehicle_months",
  "document_staff_months",
  "cutoff_express_time",
  "cutoff_standard_time",
  "cutoff_scheduled_time",
  "parcel_document_max_weight_g",
  "parcel_small_max_weight_g",
  "parcel_medium_max_weight_g",
  "parcel_large_max_weight_g",
  "parcel_document_max_side_cm",
  "parcel_small_max_side_cm",
  "parcel_medium_max_side_cm",
  "parcel_large_max_side_cm",
  "forbidden_objects",
  "claims_per_hour",
  "delivery_attempts_max",
  "recipient_answer_hours",
  "depot_keeping_hours",
  "code_value_threshold_millimes",
  "quote_validity_minutes",
  "weight_tolerance_flat_g",
  "weight_tolerance_flat_up_to_g",
  "weight_tolerance_percent",
  "claim_report_delay_hours",
  "claim_flat_cap_millimes",
  "claim_reopen_days",
  "claim_answer_hours",
  "driver_manager_phone",
  "head_office",
] as const satisfies readonly SettingNameOut[];

const pgDetail = (error: unknown): string | undefined => {
  const e = error as { detail?: string; cause?: { detail?: string } };
  return e.cause?.detail ?? e.detail;
};

/** What the definers of 0086 raise, as the API's own error (the contract's table). */
export const settingErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "CN001")
    return new ApiError("SAME_ACTOR", [{ name: "status", reason: hint ?? "requestedBySelf" }]);
  if (code === "55000")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: hint ?? "stale" }]);
  if (code === "22023" && hint === "unchanged")
    return new ApiError("RULE_REFUSED", [{ name: "value", reason: "unchanged" }]);
  if (
    code === "22023" &&
    (hint === "invalid" || hint === "required" || hint === "amountAboveCeiling")
  )
    return new ApiError("VALIDATION_FAILED", [{ name: pgDetail(error) ?? "value", reason: hint }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
/** A bigint column comes as a string; every value is within the safe integers (`gestion.setting_rule`). */
const int = (v: unknown): number | null => (v == null ? null : Number(v));

/**
 * A jsonb column of the three languages, with the point of the head office beside them (FE-12); SQL NULL and the JSON null of `to_jsonb`
 * both read as null.
 */
const split = (v: unknown) => {
  if (v == null) return { texts: null, point: null };
  const { lat, lng, ...texts } = v as {
    fr: string;
    ar: string;
    en: string;
    lat?: number;
    lng?: number;
  };
  return { texts, point: lat === undefined || lng === undefined ? null : { lat, lng } };
};

const columns = sql`c.id, c.setting, r.unit, c.contract_id, k.company_id, co.legal_name as company_name, c.value_before, c.value_after,
  c.texts_before, c.texts_after, c.status,
  coalesce(c.status = 'pending' and (
      (case when c.setting = 'forbidden_objects' then s.forbidden_objects is distinct from c.texts_before
            when c.setting = 'head_office' then s.head_office is distinct from c.texts_before
            else (case when c.contract_id is null then (to_jsonb(s) ->> c.setting)::bigint else k.credit_limit_millimes end)
                   is distinct from c.value_before end)
      or exists (select 1 from gestion.setting_changes o where o.setting = c.setting and o.contract_id is not distinct from c.contract_id
                  and o.status = 'approved' and o.approved_at > c.requested_at)
      or (c.contract_id is not null and k.status is distinct from 'approved')), false) as outdated,
  c.requested_by, rq.full_name as requested_by_name, c.requested_at, c.approved_by, ap.full_name as approved_by_name, c.approved_at,
  c.closed_by, cl.full_name as closed_by_name, c.closed_at,
  to_char(c.requested_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as requested_cursor`;
const FROM = sql`gestion.setting_changes c cross join lateral gestion.setting_rule(c.setting) r cross join core.pricing_settings s
  left join core.contracts k on k.id = c.contract_id left join core.companies co on co.id = k.company_id
  left join core.accounts rq on rq.id = c.requested_by left join core.accounts ap on ap.id = c.approved_by
  left join core.accounts cl on cl.id = c.closed_by`;

// The names are those of the accounts today. Who reads a change (management, admin) reads every account (RLS of 0001).
const change = (r: Raw): SettingChangeOut => ({
  id: r.id as string,
  setting: r.setting as SettingChangeOut["setting"],
  unit: r.unit as SettingChangeOut["unit"],
  contract_id: (r.contract_id as string | null) ?? null,
  company_id: (r.company_id as string | null) ?? null,
  company_name: (r.company_name as string | null) ?? null,
  value_before: int(r.value_before),
  value_after: int(r.value_after),
  texts_before: split(r.texts_before).texts,
  texts_after: split(r.texts_after).texts,
  point_before: split(r.texts_before).point,
  point_after: split(r.texts_after).point,
  status: r.status as SettingChangeOut["status"],
  outdated: r.outdated as boolean,
  requested_by: r.requested_by as string,
  requested_by_name: (r.requested_by_name as string | null) ?? null,
  requested_at: iso(r.requested_at)!,
  approved_by: (r.approved_by as string | null) ?? null,
  approved_by_name: (r.approved_by_name as string | null) ?? null,
  approved_at: iso(r.approved_at),
  closed_by: (r.closed_by as string | null) ?? null,
  closed_by_name: (r.closed_by_name as string | null) ?? null,
  closed_at: iso(r.closed_at),
});

/** ADM3: reads under the actor (RLS); every step runs its definer (0086) and the read of its result in one transaction. */
export class SettingsRepo implements SettingsPort {
  constructor(private readonly db: Db) {}

  async settings(actor: Actor): Promise<SettingListOut> {
    const names = sql.join(
      SETTING_NAMES.map((name) => sql`${name}`),
      sql`, `,
    );
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select n.setting, r.unit, r.nullable, r.minimum, r.maximum,
                     case when r.unit not in ('texts', 'place') then (to_jsonb(s) ->> n.setting)::bigint end as value,
                     case when r.unit in ('texts', 'place') then to_jsonb(s) -> n.setting end as texts, c.approved_at, c.approved_by
                from unnest(array[${names}]::text[]) with ordinality n(setting, position)
               cross join lateral gestion.setting_rule(n.setting) r
               cross join core.pricing_settings s
                left join lateral (select x.approved_at, x.approved_by from gestion.setting_changes x
                                    where x.setting = n.setting and x.status = 'approved' order by x.approved_at desc limit 1) c on true
               order by n.position`,
        )
      ).rows as Raw[];
      return {
        items: found.map((r) => ({
          setting: r.setting as SettingNameOut,
          unit: r.unit as SettingListOut["items"][number]["unit"],
          value: int(r.value),
          ...split(r.texts),
          nullable: r.nullable as boolean,
          minimum: Number(r.minimum),
          maximum: Number(r.maximum),
          changed_at: iso(r.approved_at),
          changed_by: (r.approved_by as string | null) ?? null,
        })),
      };
    });
  }

  async changes(actor: Actor, q: SettingChangeQuery): Promise<SettingChangePageOut | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    if (q.status?.length)
      conds.push(
        sql`c.status in (${sql.join(
          q.status.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    if (q.setting) conds.push(sql`c.setting = ${q.setting}`);
    if (q.contractId) conds.push(sql`c.contract_id = ${q.contractId}::uuid`);
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      conds.push(sql`(c.requested_at, c.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${columns} from ${FROM} where ${sql.join(conds, sql` and `)}
              order by c.requested_at desc, c.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(change),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(
                `${last.requested_cursor as string}|${last.id as string}`,
                "utf8",
              ).toString("base64url")
            : null,
      };
    });
  }

  request(actor: Actor, at: Date, body: SettingChangeCreateIn) {
    // FE-12: the address and its point are stored as one object; the service has checked they come together.
    const sent = body.texts ? JSON.stringify({ ...body.texts, ...body.point }) : null;
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select gestion.request_setting_change(${body.setting}, ${body.contract_id ?? null}::uuid, ${body.value}::bigint,
              ${sent}::jsonb, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  approve(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select gestion.approve_setting_change(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  refuse(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select gestion.refuse_setting_change(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  withdraw(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select gestion.withdraw_setting_change(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  private async step(
    actor: Actor,
    call: (tx: Tx) => Promise<{ rows: unknown[] }>,
  ): Promise<SettingChangeOut> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const { id } = (await call(tx)).rows[0] as { id: string };
        const r = await tx.execute(sql`select ${columns} from ${FROM} where c.id = ${id}::uuid`);
        return change(r.rows[0] as Raw);
      });
    } catch (error) {
      throw settingErrorOf(error) ?? error;
    }
  }
}
