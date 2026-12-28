import { Capacitor } from "@capacitor/core";
import type {
  ActivityPort,
  CashPort,
  CallPort,
  ChatPort,
  DriverAuthPort,
  DutyPort,
  MissionPort,
  PositionPort,
} from "./ports";
import { usesApi } from "./api-domains";
import { createApiActivity } from "./api/activity";
import { createApiAuth } from "./api/auth";
import { createApiCash } from "./api/cash";
import { createApiCalls } from "./api/calls";
import { createApiChat } from "./api/chat";
import { createApiDuty } from "./api/duty";
import { createApiMissions } from "./api/missions";
import { createNativePositions } from "./api/native-positions";
import { createApiPositions } from "./api/positions";
import { createMockActivityPort } from "./mock/activity";
import { createMockAuthPort } from "./mock/auth";
import { createMockCashPort } from "./mock/cash";
import { createMockCallPort } from "./mock/calls";
import { createMockChatPort } from "./mock/chat";
import { createMockDutyPort } from "./mock/duty";
import { createMockMissionPort } from "./mock/missions";
import { createMockPositionPort } from "./mock/positions";
import { buildApiOrigin } from "./api/origin";
import { createNativeWiring } from "./api/native-wiring";
import { createSessionToken } from "@fastgo/native/session-token";
import { createOfflineCopy } from "./api/offline-copy";
import { createDriverVault, createOfflineVault } from "./api/vault";
import { cookieMark } from "./api/cookie-mark";
import { createWebVault } from "./api/web-vault";
import { isInstalledApp } from "../installed";
import { now } from "../clock";
import { setLiveChannel } from "./live-channel";
import { getDeviceId } from "./device-id";

/**
 * The adapters, and the only place that picks one. `VITE_FG_API_DOMAINS` (see `api-domains.ts`) puts a domain on the API; empty means
 * the mock, which is the default in dev, in tests and in the e2e build. `auth` is A1; `missions` is A2 and covers the duty switch and
 * the missions together (the server refuses going off duty during a mission, and the offers depend on the duty). Both read the signed-in
 * driver from whichever auth adapter is chosen; a 401 from them makes the API auth adapter ask the server and drop its session.
 *
 * `__FG_MOCK_AUTH__` is false in a build that lists `auth`: the mock auth adapter, and with it the fixture PINs, are then left out of the
 * bundle (`pnpm --filter @fastgo/driver check:dist`).
 */
// The native app sends to the API origin with a bearer token (no CORS on the API); the browser uses its own origin and the cookie.
const native = Capacitor.isNativePlatform();
const tokens =
  native && usesApi("auth")
    ? createSessionToken({ vault: createDriverVault(), deviceId: getDeviceId })
    : null;
// #612: the Android app on the API keeps what opens it without network, next to its token. ZC2: so does the web app installed on the
// home screen, in IndexedDB.
const installed = tokens !== null || isInstalledApp();
const vault = tokens ? createOfflineVault() : !native && usesApi("auth") ? createWebVault() : null;
const stored = vault
  ? createOfflineCopy({
      vault,
      deviceId: getDeviceId,
      now,
      ...(tokens ? {} : { sessionKey: cookieMark.current }),
    })
  : null;
// A browser tab keeps nothing, but outside the iPhone it shares its storage and its session with the installed app: a sign-in, a sign-out
// or a 401 in the tab wipes the app's copy.
const copy =
  stored && !installed
    ? { ...stored, start: () => stored.clear(), session: async () => null }
    : stored;
const wiring = native ? createNativeWiring({ origin: buildApiOrigin(), tokens }) : null;
if (wiring) setLiveChannel(wiring.live);
const auth: DriverAuthPort =
  __FG_MOCK_AUTH__ && !usesApi("auth")
    ? createMockAuthPort()
    : createApiAuth({
        ...wiring?.client,
        ...(tokens ? { tokens } : {}),
        ...(copy ? { copy } : {}),
      });
const onUnauthorized = () => void auth.restore();
const duty: DutyPort = usesApi("missions")
  ? createApiDuty(auth, { ...wiring?.client, onUnauthorized })
  : createMockDutyPort(auth, async (driverId) =>
      // Lazy: `missions` is created after `duty` and reads it.
      (await missions.list(driverId)).missions.some(
        (m) => m.status === "accepted" || m.status === "arrived",
      ),
    );
const missions: MissionPort = usesApi("missions")
  ? createApiMissions(auth, duty, { ...wiring?.client, onUnauthorized })
  : createMockMissionPort(auth, duty);

const cash: CashPort = usesApi("cash")
  ? createApiCash(auth, { ...wiring?.client, onUnauthorized })
  : createMockCashPort(auth);

// LIV-11: the history and the planning are part of the `missions` domain.
const activity: ActivityPort = usesApi("missions")
  ? createApiActivity(auth, { ...wiring?.client, onUnauthorized })
  : createMockActivityPort(auth);

// XC4: the chat with the customer is part of the `missions` domain.
const chat: ChatPort = usesApi("missions")
  ? createApiChat(auth, { ...wiring?.client, onUnauthorized })
  : createMockChatPort(auth);

// SUI-08: the masked call to the person at the stop, in the `missions` domain too.
const calls: CallPort = usesApi("missions")
  ? createApiCalls(auth, { ...wiring?.client, onUnauthorized })
  : createMockCallPort(auth);

// The Android app sends natively: the WebView stops requests once it has left the screen.
const apiPositions = () =>
  Capacitor.getPlatform() === "android"
    ? createNativePositions(auth, { ...wiring?.positions, onUnauthorized })
    : createApiPositions(auth, { ...wiring?.client, onUnauthorized });
const positions: PositionPort = usesApi("missions") ? apiPositions() : createMockPositionPort(auth);

export function driverAuthPort(): DriverAuthPort {
  return auth;
}

/** #612, ZC2: the missions kept for an app reopened without network. Null in a browser tab and on the mock. */
export function offlineMissions() {
  return copy && installed ? { save: copy.saveMissions, read: copy.missions } : null;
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

export function activityPort(): ActivityPort {
  return activity;
}

export function chatPort(): ChatPort {
  return chat;
}

export function callPort(): CallPort {
  return calls;
}

export function positionPort(): PositionPort {
  return positions;
}

export { DutyRefused } from "./ports";
export { MISSION_CASH_REASONS } from "./ports";
export { PLANNING_STATES } from "./ports";
export { PAPER_KINDS } from "./ports";
export type {
  ActivityPort,
  ActivityRefusal,
  ActivityResult,
  DriverHistory,
  HistoryDay,
  HistoryMission,
  OwnPaper,
  OwnVehicle,
  PaperKind,
  PaperState,
  VehicleKind,
  Planning,
  PlanningDay,
  PlanningState,
  PlanningZone,
  CashCeiling,
  CashKind,
  CashSegment,
  CashCeilingLevel,
  CashEntry,
  CashPort,
  CallPort,
  CallRefusal,
  CallResult,
  ChatMessage,
  ChatPort,
  ChatRefusal,
  ChatSendResult,
  MissionChat,
  CashReceipt,
  CashRefusal,
  CashResult,
  CashSession,
  CashSessionStatus,
  CashTotals,
  ChangePinResult,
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
