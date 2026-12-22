import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { pricingSettings } from "../db/schema/core.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { SETTING_NAMES } from "./settings.repo.ts";
import { refusalsOf } from "./settings.service.ts";

// ADM3 (DR34): the keys of the settings are written in the contract, in `gestion.setting_rule`, in the CHECK of `gestion.setting_changes`
// and in the repo. No database here.

const migration = readFileSync(
  createRequire(import.meta.url).resolve("../../migrations/0086_setting_changes.sql"),
  "utf8",
).replace(/\r\n/g, "\n");
const quoted = (text: string) => [...text.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]!);

const contractNames = (
  parse(readFileSync(bundledSpecPath(), "utf8")) as {
    components: { schemas: { SettingName: { enum: string[] } } };
  }
).components.schemas.SettingName.enum;

describe("DR34: one list of settings", () => {
  const rules = migration.slice(
    migration.indexOf("from (values"),
    migration.indexOf(") r(setting,"),
  );
  const ruleNames = [...rules.matchAll(/\('([a-z0-9_]+)',/g)].map((m) => m[1]!);

  it("setting_rule holds the contract's SettingName, in its order, and the credit ceiling", () => {
    expect(ruleNames).toEqual([...contractNames, "credit_limit_millimes"]);
    expect([...SETTING_NAMES]).toEqual(contractNames);
  });

  it("the CHECK of the table holds the same keys", () => {
    const from = migration.indexOf("constraint setting_changes_setting");
    const check = migration.slice(from, migration.indexOf("constraint setting_changes_status"));
    expect(quoted(check)).toEqual(ruleNames);
  });

  it("every platform setting is a column of core.pricing_settings", () => {
    const columns = Object.values(getTableColumns(pricingSettings)).map((c) => c.name);
    for (const name of contractNames) expect(columns).toContain(name);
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
});
