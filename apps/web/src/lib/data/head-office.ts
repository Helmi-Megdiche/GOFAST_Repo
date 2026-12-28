import { readJson } from "../storage";
import type { HeadOffice } from "./ports";

/** A value a test (or a demo) writes to show the page with an address. Nothing writes it in the app. */
export const MOCK_HEAD_OFFICE_KEY = "fg.mock.headOffice";

/** Mock of GET /v1/head-office (FE-12): no address is set, unless the key above holds one. */
export function readHeadOffice(): HeadOffice | null {
  const stored = readJson(MOCK_HEAD_OFFICE_KEY) as Partial<HeadOffice> | null;
  const { address, point } = stored ?? {};
  return address?.fr && address.ar && address.en && point ? { address, point } : null;
}
