import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/seo";
import { buildSitemapEntries } from "@/lib/seo-routes";

/** /sitemap.xml (FE-08): public pages in fr, ar and en with hreflang. Never a private page. */
export default function sitemap(): MetadataRoute.Sitemap {
  return buildSitemapEntries(SITE_URL);
}
