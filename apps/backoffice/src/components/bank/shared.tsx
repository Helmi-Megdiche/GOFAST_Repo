"use client";

import { useTranslations } from "next-intl";
import type { BankRefusal } from "@/lib/bank-statements";
import { useStepWith } from "../use-step";

/** `useStep` with the refusals of the bank statements. */
export function useBankStep<T>() {
  const t = useTranslations("backoffice.bankStatements.errors");
  return useStepWith<T, BankRefusal>((refusal) => t(refusal));
}
