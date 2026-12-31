import { teamMember } from "./accounts";
import { FIXTURE_API_KEYS, FIXTURE_TEST_ORDERS } from "./fixtures/api-keys";
import { readTable, writeRow } from "./mock-db";
import { canPayOnAccount, type Session } from "./session";
import type { MerchantResult } from "./team";

/**
 * PRO-07 (screen P08): the API keys of a company and its test orders, as the mock of
 * /v1/me/api-keys and /v1/me/test-orders. The key itself is returned once by `createApiKey` and
 * never written anywhere: a row holds its last 4 characters only.
 */
export type ApiKeyMode = "live" | "test";

export type ApiKey = {
  id: string;
  name: string;
  mode: ApiKeyMode;
  last4: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type ApiKeyInput = { name: string; mode: ApiKeyMode };

/** `secret` is shown once: it lives in the screen's memory only. */
export type CreatedApiKey = { key: ApiKey; secret: string };

export type TestOrder = {
  id: string;
  trackingNumber: string;
  recipientName: string | null;
  totalMillimes: number;
  createdAt: string;
};

export const API_KEYS_TABLE = "fg.mock.apiKeys";
export const API_KEY_NAME_MAX = 60;
/** Working keys of one company (contract, provisional). */
export const MAX_ACTIVE_KEYS = 10;

type KeyRow = ApiKey & { accountId: string; createdBy: string };

function keyRows(accountId: string): KeyRow[] {
  const saved = readTable<KeyRow>(API_KEYS_TABLE);
  const added = Object.values(saved).filter(
    (row) => !FIXTURE_API_KEYS.some((key) => key.id === row.id),
  );
  return [...FIXTURE_API_KEYS.map((key): KeyRow => saved[key.id] ?? key), ...added].filter(
    (row) => row.accountId === accountId,
  );
}

const toKey = ({ id, name, mode, last4, createdAt, lastUsedAt, revokedAt }: KeyRow): ApiKey => ({
  id,
  name,
  mode,
  last4,
  createdAt,
  lastUsedAt,
  revokedAt,
});

const isAdmin = (session: Session) =>
  teamMember(session.accountId, session.userId)?.role === "admin";

/** The working keys first, then the revoked ones, newest first, 50 at most (as the API). */
export function listApiKeys(session: Session): ApiKey[] {
  return keyRows(session.accountId)
    .sort(
      (a, b) =>
        Number(a.revokedAt !== null) - Number(b.revokedAt !== null) ||
        b.createdAt.localeCompare(a.createdAt),
    )
    .slice(0, 50)
    .map(toKey);
}

export function createApiKey(session: Session, input: ApiKeyInput): MerchantResult<CreatedApiKey> {
  if (!isAdmin(session)) return { status: "forbidden" };
  const name = input.name.trim();
  if (!name || [...name].length > API_KEY_NAME_MAX) return { status: "invalid", fields: ["name"] };
  if (input.mode === "live" && !canPayOnAccount(session)) return { status: "contractRequired" };
  if (keyRows(session.accountId).filter((row) => !row.revokedAt).length >= MAX_ACTIVE_KEYS) {
    return { status: "tooManyKeys" };
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const row: KeyRow = {
    id: `key-${crypto.randomUUID()}`,
    accountId: session.accountId,
    createdBy: session.userId,
    name,
    mode: input.mode,
    last4: hex.slice(-4),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    revokedAt: null,
  };
  writeRow(API_KEYS_TABLE, row.id, row);
  return { status: "ok", value: { key: toKey(row), secret: `fg_${input.mode}_${hex}` } };
}

const revoke = (row: KeyRow) =>
  writeRow<KeyRow>(API_KEYS_TABLE, row.id, { ...row, revokedAt: new Date().toISOString() });

export function revokeApiKey(session: Session, id: string): MerchantResult<null> {
  if (!isAdmin(session)) return { status: "forbidden" };
  const row = keyRows(session.accountId).find((other) => other.id === id);
  if (!row) return { status: "notFound" };
  // Revoking a revoked key answers like the first time and keeps its date.
  if (!row.revokedAt) revoke(row);
  return { status: "ok", value: null };
}

/** A person who leaves the company takes their keys with them (contract, provisional). */
export function revokeKeysCreatedBy(accountId: string, userId: string): void {
  keyRows(accountId)
    .filter((row) => row.createdBy === userId && !row.revokedAt)
    .forEach(revoke);
}

/** The mock has no partner API, so the only test orders are the fixtures. */
export function listTestOrders(session: Session): TestOrder[] {
  return FIXTURE_TEST_ORDERS.filter((order) => order.accountId === session.accountId).map(
    ({ id, trackingNumber, recipientName, totalMillimes, createdAt }) => ({
      id,
      trackingNumber,
      recipientName,
      totalMillimes,
      createdAt,
    }),
  );
}
