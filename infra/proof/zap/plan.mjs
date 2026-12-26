// The ZAP Automation Framework plan of one role (ZC4, #235). JSON is valid YAML, so it writes JSON.
// Usage: node plan.mjs <role> <origin> <site|driver|backoffice> <none|quick|full> <out.yaml>
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const SEEDS = { site: ["/fr", "/ar", "/en", "/sitemap.xml"], driver: ["/fr"], backoffice: ["/fr"] };
const OWN_PAGES = { individual: ["/fr/compte"], merchant: ["/fr/pro"] };
// reflected XSS, SQL injection (generic, PostgreSQL), path traversal, code and command injection
const QUICK_RULES = [40012, 40018, 40022, 6, 90019, 90020];

// opens each page in a browser for each attack: hours a role, so it is left to the pentest (zap.md)
const DOM_XSS = 40026;

export const QUICK_MINUTES = 2;

export function plan(role, origin, surface, active) {
  if (!SEEDS[surface] || !["none", "quick", "full"].includes(active))
    throw new Error("unknown surface or active level");
  const context = "gofast";
  const scope = `^${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/.*)?$`;
  const full = active === "full";
  const jobs = [
    // 0 = no limit: at a limit ZAP switches the whole rule off and says nothing, so a Medium on a later page is lost
    { type: "passiveScan-config", parameters: { scanOnlyInScope: true, maxAlertsPerRule: 0 } },
    { type: "openapi", parameters: { apiFile: "/zap/wrk/spec.json", targetUrl: origin, context } },
  ];
  // the partner is an API key: it has no pages
  if (role !== "partner") {
    const seeds = [...SEEDS[surface], ...(OWN_PAGES[role] ?? [])];
    jobs.push({
      type: "requestor",
      requests: seeds.map((path) => ({ url: origin + path, method: "GET" })),
    });
    jobs.push({
      type: "spider",
      parameters: {
        context,
        url: origin + seeds[0],
        maxDuration: active === "quick" ? 2 : 10,
        postForm: false,
        processForm: false,
        threadCount: 2,
      },
    });
  }
  jobs.push({ type: "passiveScan-wait", parameters: { maxDuration: 5 } });
  if (active !== "none") {
    const limits = full
      ? { maxScanDurationInMins: 180 } // no limit a rule: ZAP drops a rule at it and still says "finished"
      : { maxScanDurationInMins: QUICK_MINUTES };
    jobs.push({
      type: "activeScan-config",
      parameters: limits,
      inputVectors: {
        urlQueryStringAndDataDrivenNodes: { enabled: true },
        postData: { enabled: true, json: { enabled: true } },
        urlPath: false, // the gate refuses an attack in the path: it could reach another route
        httpHeaders: { enabled: false },
        cookieData: { enabled: false },
      },
    });
    jobs.push({
      type: "activeScan",
      parameters: { context, ...limits },
      policyDefinition: full
        ? {
            defaultStrength: "medium",
            defaultThreshold: "medium",
            rules: [{ id: DOM_XSS, threshold: "off" }],
          }
        : {
            defaultThreshold: "off",
            rules: QUICK_RULES.map((id) => ({ id, strength: "low", threshold: "medium" })),
          },
    });
  }
  jobs.push({
    type: "report",
    parameters: { template: "traditional-json", reportDir: "/zap/wrk/raw", reportFile: "raw.json" },
  });
  return {
    env: {
      contexts: [{ name: context, urls: [origin], includePaths: [scope] }],
      parameters: { failOnError: true },
    },
    jobs,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [role, origin, surface, active, out] = process.argv.slice(2);
  if (!out) {
    console.error(
      "usage: plan.mjs <role> <origin> <site|driver|backoffice> <none|quick|full> <out.yaml>",
    );
    process.exit(64);
  }
  writeFileSync(out, JSON.stringify(plan(role, origin, surface, active), null, 1));
}
