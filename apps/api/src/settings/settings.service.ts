import type { components } from "@fastgo/contract";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { jsonbRefuses } from "../http/text.ts";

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
  refuse(actor: Actor, at: Date, id: string): Promise<SettingChangeOut>;
  withdraw(actor: Actor, at: Date, id: string): Promise<SettingChangeOut>;
}

/** FE-12: an address is one line of at most 300 characters (`gestion.head_office_ok`). */
const addressRefuses = (text: string): boolean =>
  [...text].length > 300 || /[\p{Cc}\p{Surrogate}]/u.test(text);

/**
 * The 400s the body alone decides: a contract goes with the credit ceiling and with nothing else, a text with `forbidden_objects` and
 * `head_office`, a point with the address of `head_office`.
 */
export function refusalsOf(body: SettingChangeCreateIn): FieldError[] {
  const contract = body.contract_id ?? null;
  const out: FieldError[] = [];
  if (body.setting === "credit_limit_millimes") {
    if (contract === null) out.push({ name: "contract_id", reason: "required" });
  } else if (contract !== null) out.push({ name: "contract_id", reason: "invalid" });
  const texts = body.texts ?? null;
  const point = body.point ?? null;
  if (body.setting === "forbidden_objects" || body.setting === "head_office") {
    const refuses = body.setting === "head_office" ? addressRefuses : jsonbRefuses;
    // The key must be sent: a null takes the text away, and an absent key must not do that by mistake (FE-03).
    if (body.texts === undefined) out.push({ name: "texts", reason: "required" });
    else if (texts && Object.values(texts).some(refuses))
      out.push({ name: "texts", reason: "invalid" });
    if (body.value !== null) out.push({ name: "value", reason: "invalid" });
  } else if (texts !== null) out.push({ name: "texts", reason: "invalid" });
  if (body.setting === "head_office" && texts !== null) {
    if (point === null) out.push({ name: "point", reason: "required" });
  } else if (point !== null && !(body.setting === "head_office" && body.texts === undefined))
    out.push({ name: "point", reason: "invalid" });
  return out;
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

  refuse(actor: Actor, id: string): Promise<SettingChangeOut> {
    return this.d.port.refuse(actor, this.now(), id);
  }

  withdraw(actor: Actor, id: string): Promise<SettingChangeOut> {
    return this.d.port.withdraw(actor, this.now(), id);
  }
}
