/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" in the e2e build: enables the dev-only way to mark this device as known. */
  readonly VITE_FG_DEV?: string;
}
