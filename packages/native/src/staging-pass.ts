// APP-01: the pass through staging's password wall, one place for the app, its build and its checks. No import: Node loads this file.

export const STAGING_PASS_HEADER = "X-Gofast-Staging-Pass";

export const STAGING_PASS_ERROR =
  "FG_STAGING_PASS must be 64 lowercase hex characters (openssl rand -hex 32). Its value is not shown.";

export const isStagingPass = (value: string): boolean => /^[0-9a-f]{64}$/.test(value);
