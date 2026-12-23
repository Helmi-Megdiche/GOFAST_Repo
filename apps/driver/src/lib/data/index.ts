import { Capacitor } from "@capacitor/core";
import type { CashPort, DriverAuthPort, DutyPort, MissionPort, PositionPort } from "./ports";
import { usesApi } from "./api-domains";
import { createApiAuth } from "./api/auth";
import { createApiCash } from "./api/cash";
import { createApiDuty } from "./api/duty";
import { createApiMissions } from "./api/missions";
import { createNativePositions } from "./api/native-positions";
import { createApiPositions } from "./api/positions";
import { createMockAuthPort } from "./mock/auth";
import { createMockCashPort } from "./mock/cash";
import { createMockDutyPort } from "./mock/duty";
import { createMockMissionPort } from "./mock/missions";
import { createMockPositionPort } from "./mock/positions";

/**
 * The adapters, and the only place that picks one. `VITE_FG_API_DOMAINS` (see `api-domains.ts`) puts a domain on the API; empty means
 * the mock, which is the default in dev, in tests and in the e2e build. `auth` is A1; `missions` is A2 and covers the duty switch and
 * the missions together (the server refuses going off duty during a mission, and the offers depend on the duty). Both read the signed-in
 * driver from whichever auth adapter is chosen; a 401 from them makes the API auth adapter ask the server and drop its session.
 *
 * `__FG_MOCK_AUTH__` is false in a build that lists `auth`: the mock auth adapter, and with it the fixture PINs, are then left out of the
 * bundle (`pnpm --filter @fastgo/driver check:dist`).
 */
const auth: DriverAuthPort =
  __FG_MOCK_AUTH__ && !usesApi("auth") ? createMockAuthPort() : createApiAuth();
const onUnauthorized = () => void auth.restore();
const duty: DutyPort = usesApi("missions")
  ? createApiDuty(auth, { onUnauthorized })
  : createMockDutyPort(auth, async (driverId) =>
      // Lazy: `missions` is created after `duty` and reads it.
      (await missions.list(driverId)).missions.some(
        (m) => m.status === "accepted" || m.status === "arrived",
      ),
    );
const missions: MissionPort = usesApi("missions")
  ? createApiMissions(auth, duty, { onUnauthorized })
  : createMockMissionPort(auth, duty);

const cash: CashPort = usesApi("cash")
  ? createApiCash(auth, { onUnauthorized })
  : createMockCashPort(auth);

// The Android app sends natively: the WebView stops requests once it has left the screen.
const createPositions =
  Capacitor.getPlatform() === "android" ? createNativePositions : createApiPositions;
const positions: PositionPort = usesApi("missions")
  ? createPositions(auth, { onUnauthorized })
  : createMockPositionPort(auth);

export function driverAuthPort(): DriverAuthPort {
  return auth;
}

export function dutyPort(): DutyPort {
  return duty;
}

export function missionPort(): MissionPort {
  return missions;
}

export function cashPort(): CashPort {
  return cash;
}

export function positionPort(): PositionPort {
  return positions;
}

export { DutyRefused } from "./ports";
export { MISSION_CASH_REASONS } from "./ports";
export type {
  CashCeiling,
  CashKind,
  CashSegment,
  CashCeilingLevel,
  CashEntry,
  CashPort,
  CashReceipt,
  CashRefusal,
  CashResult,
  CashSession,
  CashSessionStatus,
  CashTotals,
  MissionCashReason,
  MissionCashRecord,
  DeliveryFailure,
  DeviceStatus,
  DriverAuthPort,
  DriverSession,
  DutyPort,
  DutyRefusal,
  DutyState,
  FailedParcel,
  Mission,
  MissionKind,
  MissionPort,
  MissionRead,
  MissionRefusal,
  MissionResult,
  AgentAskResult,
  AgentRefusal,
  AgentValidation,
  OfflineCheck,
  PhotoRefusal,
  PhotoResult,
  PickupFailure,
  PositionItem,
  PositionPort,
  PositionSendResult,
  ProofInput,
  ProofOutcome,
  ProofPosition,
  ProofRefusal,
  ProofRejectReason,
  ProofRequest,
  RefuseResult,
  RegisterInput,
  RegisterResult,
  SendCodeResult,
  MissionStop,
  RecipientPosition,
  SignInResult,
  SignOutResult,
} from "./ports";
