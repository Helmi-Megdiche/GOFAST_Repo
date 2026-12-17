import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/seo";
import { buildRobotsRules, indexingEnabled } from "@/lib/seo-routes";

// Read at each request: one image serves staging and production, so the switch is a runtime variable.
export const dynamic = "force-dynamic";

/** /robots.txt (FE-08). Everything is disallowed unless FG_INDEXING=on and the site url is a real one. */
export default function robots(): MetadataRoute.Robots {
  const indexing = indexingEnabled({
    flag: process.env.FG_INDEXING,
    siteUrl: process.env.NEXT_PUBLIC_SITE_URL,
  });
  return buildRobotsRules({ siteUrl: SITE_URL, indexing });
}
