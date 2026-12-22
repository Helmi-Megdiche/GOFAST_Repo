"use client";

import { useTranslations } from "next-intl";
import type { UserRefusal } from "@/lib/users";
import { useStepWith } from "../use-step";

/** `useStep` with the refusals of A31. */
export function useUserStep<T>() {
  const t = useTranslations("backoffice.users.errors");
  return useStepWith<T, UserRefusal>((refusal) => t(refusal));
}
