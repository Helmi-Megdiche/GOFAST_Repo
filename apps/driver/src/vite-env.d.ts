/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" in the e2e build: enables the dev-only way to mark this device as known. */
  readonly VITE_FG_DEV?: string;
  /** Comma list of the data domains served by the API (only `auth` for now). Empty or unset: everything on the mock. */
  readonly VITE_FG_API_DOMAINS?: string;
}
