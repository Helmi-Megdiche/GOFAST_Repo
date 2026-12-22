import type { components } from "@fastgo/contract";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// ADM3 (DR34, CC3, T54): the ceilings, rates and thresholds. Admin asks for a new value, management approves it, never the person who asked.
// This class refuses what the input alone decides (RV-22); the bounds (`gestion.setting_rule`), the contract, the value in force, the author
// and the audit log are the definers' of migration 0086.

export type SettingNameOut = components["schemas"]["SettingName"];
export type SettingListOut = components["schemas"]["SettingList"];
export type SettingChangeOut = components["schemas"]["SettingChange"];
export type SettingChangeCreateIn = components["schemas"]["SettingChangeCreate"];
export type SettingChangePageOut = components["schemas"]["SettingChangePage"];
export type SettingChangeStatusOut = components["schemas"]["SettingChangeStatus"];

export type SettingChangeQuery = {
  status?: SettingChangeStatusOut[];
  setting?: SettingChangeCreateIn["setting"];
  contractId?: string;
  cursor?: string;
  limit: number;
};

export interface SettingsPort {
  settings(actor: Actor): Promise<SettingListOut>;
  /** `"badCursor"` when the cursor is not one this port gave. */
  changes(actor: Actor, q: SettingChangeQuery): Promise<SettingChangePageOut | "badCursor">;
  request(actor: Actor, at: Date, body: SettingChangeCreateIn): Promise<SettingChangeOut>;
  approve(actor: Actor, at: Date, id: string): Promise<SettingChangeOut>;
}

/** The 400s the body alone decides: a contract goes with the credit ceiling, and with nothing else. */
export function refusalsOf(body: SettingChangeCreateIn): FieldError[] {
  const contract = body.contract_id ?? null;
  if (body.setting === "credit_limit_millimes")
    return contract === null ? [{ name: "contract_id", reason: "required" }] : [];
  return contract === null ? [] : [{ name: "contract_id", reason: "invalid" }];
}

export class SettingsService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: SettingsPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  settings(actor: Actor): Promise<SettingListOut> {
    return this.d.port.settings(actor);
  }

  async changes(actor: Actor, q: SettingChangeQuery): Promise<SettingChangePageOut> {
    const page = await this.d.port.changes(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  async request(actor: Actor, body: SettingChangeCreateIn): Promise<SettingChangeOut> {
    const refused = refusalsOf(body);
    if (refused.length > 0) throw new ApiError("VALIDATION_FAILED", refused);
    return this.d.port.request(actor, this.now(), body);
  }

  approve(actor: Actor, id: string): Promise<SettingChangeOut> {
    return this.d.port.approve(actor, this.now(), id);
  }
}
