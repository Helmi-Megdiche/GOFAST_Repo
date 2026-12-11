import { rmSync } from "node:fs";
import { expect, test as setup } from "@playwright/test";
import { AUTH_DIR, ensureAuthDir } from "./stack";

/**
 * Before the smoke tests: the stack answers through Caddy, and no session saved by an earlier run is left over. It
 * asks only public routes (no sign-in: the seed phone allows 5 sign-ins in 15 minutes, and the suite uses 2).
 */
setup("GH-183: the stack is up behind Caddy, with the web and the API", async ({ request }) => {
  rmSync(AUTH_DIR, { recursive: true, force: true });
  ensureAuthDir();

  const hint = "Start it from infra/compose: see 'Smoke tests' in infra/compose/README.md.";
  const health = await request.get("/v1/health");
  expect(health.status(), `GET /v1/health through Caddy. ${hint}`).toBe(200);

  const web = await request.get("/fr");
  expect(web.status(), `GET /fr through Caddy. ${hint}`).toBe(200);
  expect(await web.text()).toContain('lang="fr"');

  // The catalog is read from the database: the migrations ran and the délégations exist.
  const services = await request.get("/v1/services");
  expect(services.status(), "GET /v1/services").toBe(200);
  const catalog = (await services.json()) as { zones: unknown[] };
  expect(catalog.zones.length, "délégations in the catalog").toBeGreaterThan(1);
});
