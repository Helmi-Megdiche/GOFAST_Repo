// `@/i18n/navigation` of the website, on react-router: the same paths, so the website's links work in the app.
import { useMemo, type ComponentPropsWithoutRef } from "react";
import { Link as RouterLink, useLocation, useNavigate } from "react-router";
import { useLocale } from "use-intl";
import { isLocale } from "@fastgo/i18n";

export type Href =
  string | { pathname: string; query?: Record<string, string | number | undefined> };

const EXTERNAL = /^([a-z][a-z0-9+.-]*:|\/\/|#)/i;

export const isExternal = (href: Href): href is string =>
  typeof href === "string" && EXTERNAL.test(href);

function withQuery(href: Href): string {
  if (typeof href === "string") return href;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(href.query ?? {}))
    if (value !== undefined) query.set(key, String(value));
  const search = query.toString();
  return search === "" ? href.pathname : `${href.pathname}?${search}`;
}

export function getPathname({ href, locale }: { href: Href; locale: string }): string {
  const path = withQuery(href);
  if (EXTERNAL.test(path)) return path;
  if (path === "/") return `/${locale}`;
  return path.startsWith("/?") ? `/${locale}${path.slice(1)}` : `/${locale}${path}`;
}

type LinkProps = Omit<ComponentPropsWithoutRef<"a">, "href"> & {
  href: Href;
  locale?: string;
  replace?: boolean;
  prefetch?: boolean;
  scroll?: boolean;
};

export function Link({ href, locale, replace, prefetch, scroll, target, ...rest }: LinkProps) {
  const current = useLocale();
  void prefetch;
  void scroll;
  if (isExternal(href))
    return (
      <a href={href} target={target} {...rest}>
        {rest.children}
      </a>
    );
  // An internal link never opens "a new tab": the WebView has none.
  return (
    <RouterLink to={getPathname({ href, locale: locale ?? current })} replace={replace} {...rest} />
  );
}

type To = { locale?: string; scroll?: boolean };

export function useRouter() {
  const navigate = useNavigate();
  const current = useLocale();
  return useMemo(() => {
    const go = (href: Href, options: To | undefined, replace: boolean) =>
      void navigate(getPathname({ href, locale: options?.locale ?? current }), { replace });
    return {
      push: (href: Href, options?: To) => go(href, options, false),
      replace: (href: Href, options?: To) => go(href, options, true),
      back: () => void navigate(-1),
      forward: () => void navigate(1),
      refresh: () => {},
      prefetch: () => {},
    };
  }, [navigate, current]);
}

/** The path without its language. */
export function usePathname(): string {
  const { pathname } = useLocation();
  const [, first, ...rest] = pathname.split("/");
  return isLocale(first) ? `/${rest.join("/")}` : pathname;
}
