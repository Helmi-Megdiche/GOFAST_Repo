import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// LIVE2: the alert kinds and roles of `alert.created` (packages/contract/schemas/live.yaml) are the ones the migrations write, and 0062 sends
// each event to the roles the contract names. A new alert kind or role in a migration fails here until the contract lists it.

const dir = fileURLToPath(new URL("../../migrations/", import.meta.url));
const sqlText = readdirSync(dir)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(dir + f, "utf8"))
  .join("\n");
const live = parse(
  readFileSync(
    fileURLToPath(new URL("../../../../packages/contract/schemas/live.yaml", import.meta.url)),
    "utf8",
  ),
) as Record<string, { enum?: string[]; properties?: Record<string, { enum?: string[] }> }>;

describe("LIVE2 alert.created matches the migrations", () => {
  it("StaffAlertKind is the last staff_alerts_kind CHECK", () => {
    const checks = [
      ...sqlText.matchAll(/constraint staff_alerts_kind\s+check \(kind in\s*\(([^)]*)\)/g),
    ];
    const last = checks.at(-1)![1]!;
    const kinds = [...last.matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]);
    expect([...kinds].sort()).toEqual([...live.StaffAlertKind!.enum!].sort());
  });

  it("every role an alert writer passes is a recipient_role of the contract, and the contract lists no role nobody writes", () => {
    const written = new Set<string>();
    for (const m of sqlText.matchAll(
      /(?:cash_alert|driver_proof_alert|order_alert)\([^,]+, '[A-Z0-9]+', '([a-z_]+)'/g,
    ))
      written.add(m[1]!);
    for (const m of sqlText.matchAll(
      /values \((?:'[A-Za-z]+'|case [^)]*end), 'R[0-9]+', '([a-z_]+)'/g,
    ))
      written.add(m[1]!);
    expect(written.size).toBeGreaterThan(3);
    expect([...written].sort()).toEqual(
      [...live.LiveAlertCreated!.properties!.recipient_role!.enum!].sort(),
    );
  });

  it("0062 sends order and parcel events to the roles of the order read, mission events to those of the queue", () => {
    const m = readFileSync(dir + "0062_live_backoffice.sql", "utf8");
    const roles = [...m.matchAll(/v_roles := '(\[[^\]]*\])'/g)].map(
      (x) => JSON.parse(x[1]!) as string[],
    );
    expect(roles).toEqual([
      ["agent", "operations", "logistics", "customer_service", "admin"],
      ["agent", "operations", "logistics", "customer_service", "admin"],
      ["agent", "operations", "logistics", "admin"],
    ]);
  });
});
