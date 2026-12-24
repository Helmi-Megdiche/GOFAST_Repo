// `next/image`: a plain image, the files are in the app.
import type { ComponentPropsWithoutRef } from "react";

type Props = ComponentPropsWithoutRef<"img"> & {
  src: string;
  alt: string;
  priority?: boolean;
  unoptimized?: boolean;
  fill?: boolean;
};

export default function Image({ priority, unoptimized, fill, alt, ...rest }: Props) {
  void priority;
  void unoptimized;
  void fill;
  return <img alt={alt} {...rest} />;
}
