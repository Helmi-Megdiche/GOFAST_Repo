// The plan of a load run (ZC5, #235): three figures in, the k6 scenarios out. No figure has a default.
// Usage: node plan.mjs <orders_per_hour> <minutes> <p95_ms>   prints the plan as one JSON line; exit 2 when refused.

// The most one run may ask of staging from one address. Raising one takes a pull request (k6.md).
export const CEILINGS = { orders_per_hour: 600, minutes: 60, p95_ms: 60000 };
export const MIN_ORDERS = 20; // a p95 of fewer says nothing
// Calls per order. PROVISIONAL: ours, not GOFAST's.
export const MIX = { site: 5, quote: 3, order: 1, tracking: 10, staff: 5 };
export const OPERATIONS = [
  "home",
  "services",
  "quote",
  "orderQuote",
  "orderCreate",
  "orderCancel",
  "tracking",
  "staffList",
  "staffOrder",
];
// Per minute and per address: TRACKING_LIMITS (orders.service.ts) and PRICING_LIMITS (pricing.service.ts). All calls come from one PC.
export const LIMITS = { tracking: 120, quote: 120 };
export const MOST_PER_MINUTE = 110;

const refuse = (why) => {
  throw new Error(why);
};

/** `ceilings` is a parameter for the tests only: the CLI passes none. */
export function plan(input, ceilings = CEILINGS) {
  const figures = {};
  for (const name of Object.keys(CEILINGS)) {
    const text = String(input?.[name] ?? "");
    if (!/^[1-9][0-9]{0,8}$/.test(text)) refuse(`${name} must be a whole number above 0`); // MUT-whole
    figures[name] = Number(text);
    if (figures[name] > ceilings[name]) refuse(`${name} is above the ceiling of ${ceilings[name]}`); // MUT-ceiling
  }
  const { orders_per_hour: perHour, minutes } = figures;
  const orders = Math.floor((perHour * minutes) / 60);
  if (orders < MIN_ORDERS) refuse(`the plan makes ${orders} orders, fewer than ${MIN_ORDERS}`); // MUT-few
  for (const name of Object.keys(LIMITS)) {
    if ((perHour * MIX[name]) / 60 > MOST_PER_MINUTE)
      refuse(`${name} would pass ${MOST_PER_MINUTE} calls a minute from one address`); // MUT-limit
  }
  const scenarios = {};
  for (const [name, each] of Object.entries(MIX)) {
    const rate = perHour * each;
    const vus = Math.max(5, Math.ceil((rate / 3600) * 30));
    scenarios[name] = {
      options: {
        executor: "constant-arrival-rate",
        exec: name,
        rate,
        timeUnit: "1h",
        duration: `${minutes}m`,
        preAllocatedVUs: vus,
        maxVUs: vus,
        gracefulStop: "35s",
      },
      expected: Math.floor((rate * minutes) / 60),
    };
  }
  return { ...figures, operations: OPERATIONS, scenarios };
}

if (typeof process !== "undefined" && /[\\/]plan\.mjs$/.test(process.argv[1] ?? "")) {
  const [orders_per_hour, minutes, p95_ms, ...rest] = process.argv.slice(2);
  try {
    if (rest.length) refuse("too many arguments");
    console.log(JSON.stringify(plan({ orders_per_hour, minutes, p95_ms })));
  } catch (e) {
    console.error(`k6: refused: ${e.message}`);
    process.exitCode = 2;
  }
}
