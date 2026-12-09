import { z } from "zod";

/**
 * zod with its JIT compiler off (GH-162). By default zod probes `new Function("")` once, to know whether
 * it may compile validators. The probe is caught, but a Content-Security-Policy without 'unsafe-eval'
 * still reports it as a violation on every page that validates something. Our schemas are small forms:
 * the interpreted path costs nothing, and the policy stays free of 'unsafe-eval'.
 * Import `z` from here, never from "zod", so the setting is applied before any schema is built.
 */
z.config({ jitless: true });

export { z };
