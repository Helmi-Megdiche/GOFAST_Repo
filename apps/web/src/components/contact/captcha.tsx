"use client";

import { CaptchaAltcha } from "./captcha-altcha";
import { CaptchaMock } from "./captcha-mock";

/** The captcha of a contact request: ALTCHA on the API, the mock checkbox otherwise. */
export function Captcha({
  kind,
  ...props
}: {
  kind: "mock" | "api";
  token: string;
  onToken: (token: string) => void;
  error?: string;
}) {
  return kind === "api" ? <CaptchaAltcha {...props} /> : <CaptchaMock {...props} />;
}
