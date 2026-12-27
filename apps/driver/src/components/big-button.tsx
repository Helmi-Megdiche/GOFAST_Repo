import type { ElementType } from "react";
import { Button, type ButtonProps } from "@fastgo/ui";

/** The full-width button of a cash screen. With a large text on the phone its words go to a second line and it grows with them. */
export function BigButton<T extends ElementType = "button">(props: ButtonProps<T>) {
  return (
    <Button
      {...(props as ButtonProps)}
      size="lg"
      fullWidth
      className="h-auto! min-h-[54px] py-2 text-center whitespace-normal!"
    />
  );
}
