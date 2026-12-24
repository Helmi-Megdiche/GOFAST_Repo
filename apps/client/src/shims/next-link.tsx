// `next/link`: the href already holds the language.
import type { ComponentPropsWithoutRef } from "react";
import { Link as RouterLink } from "react-router";
import { isExternal } from "./navigation";

type Props = Omit<ComponentPropsWithoutRef<"a">, "href"> & {
  href: string;
  replace?: boolean;
  prefetch?: boolean;
};

export default function Link({ href, replace, prefetch, target, ...rest }: Props) {
  void prefetch;
  if (isExternal(href))
    return (
      <a href={href} target={target} {...rest}>
        {rest.children}
      </a>
    );
  return <RouterLink to={href} replace={replace} {...rest} />;
}
