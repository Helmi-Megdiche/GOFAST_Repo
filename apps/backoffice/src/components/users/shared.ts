"use client";

import { useTranslations } from "next-intl";
import type { UserRefusal } from "@/lib/users";
import { useStepWith } from "../use-step";

/** `useStep` with the refusals of A31. */
/** `lost`: what a lost answer says, in place of "try again". */
export function useUserStep<T>(lost?: string) {
  const t = useTranslations("backoffice.users.errors");
  return useStepWith<T, UserRefusal>((refusal) =>
    refusal === "unavailable" && lost ? lost : t(refusal),
  );
}
