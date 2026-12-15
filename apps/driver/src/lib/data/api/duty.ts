import type { components } from "@fastgo/contract";
import type { DriverAuthPort, DutyPort, DutyState } from "../ports";
import { DutyRefused } from "../ports";
import { createApiClient, type ApiClientOptions } from "./client";
import { asErrorBody } from "./errors";

type ContractDuty = components["schemas"]["DutyState"];

export type ApiDutyOptions = ApiClientOptions;

const isDuty = (value: unknown): value is ContractDuty =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as ContractDuty).on_duty === "boolean" &&
  ((value as ContractDuty).since === null || typeof (value as ContractDuty).since === "string");

const toState = (value: ContractDuty): DutyState => ({
  onDuty: value.on_duty,
  since: value.since,
});

/**
 * The API adapter of the duty switch (LIV-02). A failed read throws: the screen shows an error, never "off duty" as a default (RV-28).
 * The only refusal of the contract is 409 STATE_CONFLICT on `on_duty` with the reason `activeMission` (going off duty during an
 * `accepted` or `arrived` mission): it throws `DutyRefused`. A 409 with another reason (`request` / `busy`: ask again) is a plain error.
 * A 401 from this route tells `onUnauthorized` (the auth adapter asks the server and drops its session).
 */
export function createApiDuty(
  auth: Pick<DriverAuthPort, "currentSession">,
  options: ApiDutyOptions = {},
): DutyPort {
  const client = createApiClient(options);
  // The signed-in driver is the only one this device can read or change; the server uses its own session, never the id given here.
  function requireDriver(driverId: string): void {
    if (auth.currentSession()?.driverId !== driverId)
      throw new Error("not signed in as this driver");
  }

  return {
    async get(driverId) {
      requireDriver(driverId);
      const { data, response } = await client.GET("/v1/driver/duty");
      if (response.status === 200 && isDuty(data)) return toState(data);
      throw new Error(`duty read answered ${response.status}`);
    },

    async set(driverId, onDuty) {
      requireDriver(driverId);
      const { data, response, error } = await client.PUT("/v1/driver/duty", {
        body: { on_duty: onDuty },
      });
      if (response.status === 200 && isDuty(data)) return toState(data);
      if (response.status === 409) {
        const field = asErrorBody(error)?.error.fields[0];
        if (field?.name === "on_duty" && field.reason === "activeMission")
          throw new DutyRefused("activeMission");
      }
      throw new Error(`duty write answered ${response.status}`);
    },
  };
}
