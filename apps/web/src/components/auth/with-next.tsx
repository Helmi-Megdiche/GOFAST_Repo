"use client";

import { useState, type ComponentType } from "react";
import { useSearchParams } from "next/navigation";
import { ParamFromUrl } from "@/components/param-from-url";
import { CodePage } from "./code-page";
import { ForgotForm } from "./forgot-form";
import { GooglePhone } from "./google-phone";
import { NewPasswordForm } from "./new-password-form";
import { SignInForm } from "./sign-in-form";
import { SignUpForm } from "./sign-up-form";

/**
 * ?next= is read in the browser so the auth pages stay static.
 *
 * The three pages a visitor opens directly keep the form of the server HTML: what is typed before
 * the scripts load stays, and `next` is null until <ParamFromUrl> has read it.
 */
function WithNext({ form: Form }: { form: ComponentType<{ next: string | null }> }) {
  const [next, setNext] = useState<string | null>(null);
  return (
    <>
      <ParamFromUrl name="next" onValue={setNext} />
      <Form next={next} />
    </>
  );
}

export const SignInFromUrl = () => <WithNext form={SignInForm} />;
export const SignUpFromUrl = () => <WithNext form={SignUpForm} />;
export const ForgotFromUrl = () => <WithNext form={ForgotForm} />;

/**
 * The later steps need `next` at once (they redirect on mount) and lose nothing: opened directly,
 * they show no field or go back to the first step. Each page renders the same component with
 * next = null as its Suspense fallback, so the server HTML already has the h1.
 */
const useNext = () => useSearchParams().get("next");

export const CodeFromUrl = () => <CodePage next={useNext()} />;
export const NewPasswordFromUrl = () => <NewPasswordForm next={useNext()} />;
export const GooglePhoneFromUrl = () => <GooglePhone next={useNext()} />;
