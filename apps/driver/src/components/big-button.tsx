import type { ElementType } from "react";
import { Button, type ButtonProps } from "@fastgo/ui";

/** The full-width button of a step or a cash screen, 60 px for a thumb in the street. With a large text on the phone its words go to a second line and it grows with them. */
export function BigButton<T extends ElementType = "button">(props: ButtonProps<T>) {
  return (
    <Button
      {...(props as ButtonProps)}
      size="lg"
      fullWidth
      className="h-auto! min-h-[60px] py-2 text-center whitespace-normal!"
    />
  );
}
