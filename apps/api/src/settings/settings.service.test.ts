import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { pricingSettings } from "../db/schema/core.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { SETTING_NAMES, SURCHARGE_SETTING_NAMES } from "./settings.repo.ts";
import { refusalsOf } from "./settings.service.ts";

// ADM3 (DR34): the keys of the settings are written in the contract, in `gestion.setting_rule`, in the CHECK of `gestion.setting_changes`
// and in the repo. No database here.

const migration = readFileSync(
  createRequire(import.meta.url).resolve("../../migrations/0197_driver_pin_and_manager_phone.sql"),
  "utf8",
).replace(/\r\n/g, "\n");
const quoted = (text: string) => [...text.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]!);

const schemas = (
  parse(readFileSync(bundledSpecPath(), "utf8")) as {
    components: {
      schemas: { SettingName: { enum: string[] }; SurchargeSettingName: { enum: string[] } };
    };
  }
).components.schemas;
const contractNames = schemas.SettingName.enum;
const surchargeNames = schemas.SurchargeSettingName.enum;

describe("DR34: one list of settings", () => {
  const rules = migration.slice(
    migration.indexOf("from (values"),
    migration.indexOf(") r(setting,"),
  );
  const ruleNames = [...rules.matchAll(/\('([a-z0-9_]+)',/g)].map((m) => m[1]!);

  // The newest definition is 0197's (`create or replace`, and the CHECK replaced).
  it("setting_rule holds the contract's SettingName and SurchargeSettingName, in order, and the credit ceiling", () => {
    expect(ruleNames).toEqual([...contractNames, ...surchargeNames, "credit_limit_millimes"]);
    expect([...SETTING_NAMES]).toEqual(contractNames);
    expect([...SURCHARGE_SETTING_NAMES]).toEqual(surchargeNames);
  });

  it("the CHECK of the table holds the same keys", () => {
    const from = migration.indexOf("add constraint setting_changes_setting");
    const check = migration.slice(from, migration.indexOf("));", from));
    expect(quoted(check)).toEqual(ruleNames);
  });

  it("every platform setting is a column of core.pricing_settings", () => {
    const columns = Object.values(getTableColumns(pricingSettings)).map((c) => c.name);
    for (const name of [...contractNames, ...surchargeNames]) expect(columns).toContain(name);
  });

  it("a contract goes with the credit ceiling and with nothing else", () => {
    const contract_id = "00000000-0000-4000-8000-000000000001";
    expect(refusalsOf({ setting: "credit_limit_millimes", value: 1 })).toEqual([
      { name: "contract_id", reason: "required" },
    ]);
    expect(refusalsOf({ setting: "cash_warn_percent", contract_id, value: 1 })).toEqual([
      { name: "contract_id", reason: "invalid" },
    ]);
    expect(refusalsOf({ setting: "cash_warn_percent", contract_id: null, value: 1 })).toEqual([]);
    expect(refusalsOf({ setting: "credit_limit_millimes", contract_id, value: 1 })).toEqual([]);
  });

  it("FE-03: a text goes with forbidden_objects only, with its key and a null value", () => {
    const list = { fr: "Armes", ar: "أسلحة", en: "Weapons" };
    const of = (body: object) => refusalsOf(body as Parameters<typeof refusalsOf>[0]);
    expect(of({ setting: "forbidden_objects", value: null, texts: list })).toEqual([]);
    expect(of({ setting: "forbidden_objects", value: null, texts: null })).toEqual([]);
    expect(of({ setting: "forbidden_objects", value: null })).toEqual([
      { name: "texts", reason: "required" },
    ]);
    expect(of({ setting: "forbidden_objects", value: 1, texts: list })).toEqual([
      { name: "value", reason: "invalid" },
    ]);
    for (const bad of ["a\0", "a\uD800"])
      expect(
        of({ setting: "forbidden_objects", value: null, texts: { ...list, ar: bad } }),
      ).toEqual([{ name: "texts", reason: "invalid" }]);
    expect(of({ setting: "cash_warn_percent", value: 1, texts: list })).toEqual([
      { name: "texts", reason: "invalid" },
    ]);
    expect(of({ setting: "cash_warn_percent", value: 1, texts: null })).toEqual([]);
  });
});
