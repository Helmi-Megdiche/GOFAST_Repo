import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";

/** The names of the fields that differ from one route to another. */
export type Fields = { km?: string; below?: string; date?: string; expenses?: string };

/** The refusals of the definers of 0149, 0180 and 0201 as the contract's errors. */
export function fleetErrorOf(error: unknown, fields: Fields = {}): ApiError | undefined {
  const code = pgCode(error);
  const hint = pgHint(error);
  const rule = (name: string, reason: string) => new ApiError("RULE_REFUSED", [{ name, reason }]);
  const conflict = (name: string, reason: string) =>
    new ApiError("STATE_CONFLICT", [{ name, reason }]);
  const bad = (name: string, reason: string) =>
    new ApiError("VALIDATION_FAILED", [{ name, reason }]);
  if (code === "22023") {
    switch (hint) {
      case "mileageBelowEarlier":
        return rule(fields.below ?? fields.km!, hint);
      case "mileageAboveLater":
        return rule(fields.km!, hint);
      case "futureDate":
      case "replacementSameDay":
        return rule(fields.date!, hint);
      case "monthClosed":
        return rule(fields.date ?? "spent_on", hint);
      case "vehicleNotFound":
        return rule("vehicle_id", hint);
      case "driverNotFound":
        return rule("driver_id", hint);
      case "referenceTaken":
        return rule("reference", hint);
      case "expenseNotFound":
      case "expenseTaken":
        return rule(fields.expenses!, hint);
      case "dueRequired":
        return bad("due_on", "required");
      case "doneKmInvalid":
        return bad("done_km", "invalid");
      case "vehicleRequired":
        return bad("vehicle_id", "required");
      case "fuelNotFuel":
        return bad("fuel_ml", "invalid");
      case "mileageNoVehicle":
        return bad("mileage_km", "invalid");
    }
  }
  if (code === "55000") {
    if (hint === "notUsableDriver") return conflict("driver_id", "notUsable");
    if (hint === "notUsableVehicle") return conflict("vehicle_id", "notUsable");
    if (hint === "outOfService") return conflict("vehicle_id", hint);
    if (hint === "monthClosed" || hint === "laterReadings") return conflict("id", hint);
  }
  return definerErrorOf(error);
}

/** One transaction under the actor, the definers' refusals mapped. */
export async function fleetRun<T>(
  db: Db,
  actor: Actor,
  work: (tx: Tx) => Promise<T>,
  fields?: Fields,
): Promise<T> {
  try {
    return await db.withActor(actor, work);
  } catch (error) {
    throw fleetErrorOf(error, fields) ?? error;
  }
}
