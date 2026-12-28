/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1": a DEV build, which may run on the mock and, in a plain browser, keeps a dev token. */
  readonly VITE_FG_DEV?: string;
  /** "1" with VITE_FG_DEV=1: the website's mock data instead of the API. */
  readonly VITE_FG_MOCK?: string;
  /** The API's origin, for the native app (`lib/transport.ts`). The browser dev build ignores it: same origin. */
  readonly VITE_FG_API_ORIGIN?: string;
}

/** Build flags of `vite.config.ts`, constants so that the bundler drops what a release build must not hold. */
declare const __FG_DEV__: boolean;
declare const __FG_MOCK__: boolean;
/** `FG_STAGING_PASS` in a DEV build on the API, else "" (APP-01). */
declare const __FG_STAGING_PASS__: string;
