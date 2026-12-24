// `next/navigation`, on react-router: raw paths, language included.
import { useMemo } from "react";
import { useLocation, useNavigate, useParams as useRouteParams } from "react-router";

export function useRouter() {
  const navigate = useNavigate();
  return useMemo(
    () => ({
      push: (href: string) => void navigate(href),
      replace: (href: string) => void navigate(href, { replace: true }),
      back: () => void navigate(-1),
      forward: () => void navigate(1),
      refresh: () => {},
      prefetch: () => {},
    }),
    [navigate],
  );
}

export const usePathname = (): string => useLocation().pathname;

export function useSearchParams(): URLSearchParams {
  const { search } = useLocation();
  return useMemo(() => new URLSearchParams(search), [search]);
}

export const useParams = () => useRouteParams();

export function notFound(): never {
  throw new Error("not found");
}
