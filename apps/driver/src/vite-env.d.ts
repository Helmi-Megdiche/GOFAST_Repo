/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" in the e2e build: enables the dev-only way to mark this device as known. */
  readonly VITE_FG_DEV?: string;
  /** Comma list of the data domains served by the API (only `auth` for now). Empty or unset: everything on the mock. */
  readonly VITE_FG_API_DOMAINS?: string;
  /** The API's origin, for the native app on the API only (`lib/data/api/origin.ts`). The browser ignores it. */
  readonly VITE_FG_API_ORIGIN?: string;
}

/** Build flag of `vite.config.ts`: false when auth is on the API, so the mock auth adapter and the fixture PINs are left out of the bundle. */
declare const __FG_MOCK_AUTH__: boolean;
