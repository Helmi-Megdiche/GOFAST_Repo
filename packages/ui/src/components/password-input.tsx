"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { Icon } from "./icon";
import { Input, type InputProps } from "./input";

export type PasswordInputProps = Omit<InputProps, "type" | "dir"> & {
  /** "Afficher le mot de passe". */
  showLabel: string;
  /** "Masquer le mot de passe". */
  hideLabel: string;
};

/**
 * P1: a password with an eye that shows what is typed. It is hidden at first, and again as soon as the form is sent.
 * Left to right in Arabic too: "abc1!" would read "!abc1". Works in a `Field` like any control: the label, the errors and `ref` go to the input.
 */
export function PasswordInput({ showLabel, hideLabel, className, ...props }: PasswordInputProps) {
  const [shown, setShown] = useState(false);
  const box = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const form = box.current?.closest("form");
    if (!form) return;
    const hide = () => setShown(false);
    form.addEventListener("submit", hide);
    return () => form.removeEventListener("submit", hide);
  }, []);

  return (
    <span ref={box} dir="ltr" className="relative flex">
      <Input
        {...props}
        type={shown ? "text" : "password"}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        // Edge draws an eye of its own.
        className={cn("pe-11 [&::-ms-reveal]:hidden", className)}
      />
      <button
        type="button"
        disabled={props.disabled}
        // The keyboard of the phone stays open: the field keeps the focus.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setShown(!shown)}
        className="absolute inset-y-0 end-0 inline-flex w-11 cursor-pointer items-center justify-center rounded-md text-muted hover:text-ink disabled:cursor-default"
      >
        <Icon name={shown ? "eyeOff" : "eye"} />
        {/* A text, not aria-label: the field alone answers to "Mot de passe". */}
        <span className="sr-only">{shown ? hideLabel : showLabel}</span>
      </button>
    </span>
  );
}
