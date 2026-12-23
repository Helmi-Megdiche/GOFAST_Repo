import type { components } from "@fastgo/contract";

const iso = (v: unknown): string => new Date(v as string).toISOString();
const timeOrNull = (v: unknown): string | null => (v == null ? null : iso(v));

/** The contract's StaffAgentValidation, from the JSON of `core.agent_validation_json` (the database writes its times with an offset). */
export function agentValidationOf(
  j: Record<string, unknown>,
): components["schemas"]["StaffAgentValidation"] {
  return {
    request_id: j.request_id as string,
    requested_at: iso(j.requested_at),
    driver_name: (j.driver_name as string | null) ?? null,
    validated_at: timeOrNull(j.validated_at),
    validated_by_name: (j.validated_by_name as string | null) ?? null,
    used_at: timeOrNull(j.used_at),
    open: j.open === true,
  };
}
