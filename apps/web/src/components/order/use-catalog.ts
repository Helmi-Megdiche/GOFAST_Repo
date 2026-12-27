"use client";

import { useCallback, useEffect, useState } from "react";
import { usesApi } from "@/lib/api/domains";
import { pricingPort } from "@/lib/data";
import { MOCK_TERMS } from "@/lib/data/mock-rules";
import type { Catalog, Terms } from "@/lib/data/ports";

/**
 * The service catalog on the API (GH-158): one read per page load, shared by every step. On the
 * mock there is none. `reload` shows it again (a failed read, or one the server's refusal dropped).
 * `wanted` false: nothing is read yet.
 */
export function useCatalog(wanted = true) {
  const api = usesApi("pricing");
  const [read, setRead] = useState<{ catalog: Catalog | null; done: boolean }>({
    catalog: null,
    done: false,
  });
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!api || !wanted) return;
    let active = true;
    void pricingPort()
      .loadCatalog()
      .then((catalog) => {
        if (active) setRead({ catalog, done: true });
      });
    return () => {
      active = false;
    };
  }, [api, wanted, round]);

  const reload = useCallback(() => setRound((n) => n + 1), []);
  return { api, catalog: read.catalog, failed: read.done && !read.catalog, reload };
}

/** The terms of a catalog already held: `useTerms` without a second read. */
export function termsOf({ api, catalog }: { api: boolean; catalog: Catalog | null }): Terms | null {
  return api ? (catalog?.terms ?? null) : MOCK_TERMS;
}

/** ZA4: the times the screens announce; on the API, null until the catalog is read (or if it fails). */
export function useTerms(): Terms | null {
  return termsOf(useCatalog());
}
