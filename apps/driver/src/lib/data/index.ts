import type { DriverAuthPort, DutyPort, MissionPort } from "./ports";
import { usesApi } from "./api-domains";
import { createApiAuth } from "./api/auth";
import { createMockAuthPort } from "./mock/auth";
import { createMockDutyPort } from "./mock/duty";
import { createMockMissionPort } from "./mock/missions";

/**
 * The adapters, and the only place that picks one. `VITE_FG_API_DOMAINS` (see `api-domains.ts`) puts a domain on the API; empty means
 * the mock, which is the default in dev, in tests and in the e2e build. Only `auth` can be on the API for now (A1); duty and missions
 * stay on the mock until A2 (the mock duty and missions read the signed-in driver from whichever auth adapter is chosen).
 */
const auth: DriverAuthPort = usesApi("auth") ? createApiAuth() : createMockAuthPort();
const duty = createMockDutyPort(auth);
const missions = createMockMissionPort(auth, duty);

export function driverAuthPort(): DriverAuthPort {
  return auth;
}

export function dutyPort(): DutyPort {
  return duty;
}

export function missionPort(): MissionPort {
  return missions;
}

export type {
  DeviceStatus,
  DriverAuthPort,
  DriverSession,
  DutyPort,
  DutyState,
  Mission,
  MissionKind,
  MissionPort,
  MissionRead,
  MissionRefusal,
  MissionResult,
  RefuseResult,
  MissionStop,
  SignInResult,
  SignOutResult,
} from "./ports";
