/**
 * Ids of the fake drivers, with no PIN. The mock missions import this file, never `drivers.ts`: the PINs live only there, so a build
 * that puts auth on the API (`VITE_FG_API_DOMAINS` has `auth`) can leave them out (`scripts/check-dist-no-dev.mjs`).
 */
export const SAMI_ID = "drv-sami";
export const AMINE_ID = "drv-amine";
export const WALID_ID = "drv-walid";
