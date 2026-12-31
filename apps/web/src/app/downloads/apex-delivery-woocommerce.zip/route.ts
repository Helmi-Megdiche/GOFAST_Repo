import path from "node:path";
import { pluginZip } from "@fastgo/woocommerce";
import { SITE_URL } from "@/lib/seo";

// PRO-08: built with the site, the plugin's files are read at build time only.
export const dynamic = "force-static";

export function GET() {
  const zip = pluginZip({
    // `next build` runs in apps/web.
    pluginDir: path.resolve(process.cwd(), "../../packages/woocommerce/plugin"),
    siteUrl: SITE_URL,
  });
  return new Response(new Uint8Array(zip), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="apex-delivery-woocommerce.zip"',
      "X-Content-Type-Options": "nosniff",
    },
  });
}
