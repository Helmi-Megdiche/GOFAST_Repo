import type { DriverAuthPort, DutyPort, MissionPort } from "./ports";
import { createMockAuthPort } from "./mock/auth";
import { createMockDutyPort } from "./mock/duty";
import { createMockMissionPort, type MockMissionPort } from "./mock/missions";

/**
 * The adapters. The mock is the only one in D0 (no driver route in packages/contract yet), so nothing here reads an
 * environment switch. When the API adapter exists, it is chosen here and nowhere else.
 */
const auth = createMockAuthPort();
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

/** Dev only: the mock's extra tools (the "send a new offer" button of the dev screen). */
export function mockMissionTools(): MockMissionPort {
  return missions;
}

export type {
  DeviceStatus,
  DriverAuthPort,
  DriverSession,
  DutyPort,
  DriverEvent,
  DutyState,
  Mission,
  MissionKind,
  MissionPort,
  MissionRefusal,
  MissionResult,
  MissionStop,
  SignInResult,
} from "./ports";
