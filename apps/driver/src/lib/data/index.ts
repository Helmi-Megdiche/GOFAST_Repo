import type { DriverAuthPort, DutyPort } from "./ports";
import { createMockAuthPort } from "./mock/auth";
import { createMockDutyPort } from "./mock/duty";

/**
 * The adapters. The mock is the only one in D0 (no driver route in packages/contract yet), so nothing here reads an
 * environment switch. When the API adapter exists, it is chosen here and nowhere else.
 */
const auth = createMockAuthPort();
const duty = createMockDutyPort(auth);

export function driverAuthPort(): DriverAuthPort {
  return auth;
}

export function dutyPort(): DutyPort {
  return duty;
}

export type {
  DeviceStatus,
  DriverAuthPort,
  DriverSession,
  DutyPort,
  DutyState,
  SignInResult,
} from "./ports";
