import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { Field } from "./field";
import { PasswordInput } from "./password-input";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("P1: hidden at first, shown by the eye, hidden again when the form is sent", () => {
  const ref = createRef<HTMLInputElement>();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <form onSubmit={(event) => event.preventDefault()}>
        <Field label="Password" error="Too short">
          <PasswordInput ref={ref} showLabel="Show" hideLabel="Hide" />
        </Field>
      </form>,
    ),
  );
  const input = host.querySelector("input")!;
  const eye = host.querySelector("button")!;
  // The label and the error go to the input, not to its wrapper.
  expect(ref.current).toBe(input);
  expect(host.querySelector("label")!.htmlFor).toBe(input.id);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(eye.type).toBe("button");

  expect([input.type, eye.textContent]).toEqual(["password", "Show"]);
  act(() => eye.click());
  expect([input.type, eye.textContent]).toEqual(["text", "Hide"]);
  act(() => host.querySelector("form")!.requestSubmit());
  expect([input.type, eye.textContent]).toEqual(["password", "Show"]);
  act(() => root.unmount());
});
