import type { components } from "@fastgo/contract";
import type { Page } from "@playwright/test";
import { NEWBIE, type driversFake } from "./drivers-fixtures";
import type { Call } from "./helpers";

// Fake driver applications for the back-office e2e (BO-11, DR19). Typed on the contract. Fake names and Tunisian-format fake phones only.

type Application = components["schemas"]["DriverApplication"];
type Item = components["schemas"]["DriverApplicationItem"];
type Kind = components["schemas"]["DriverApplicationKind"];
type Piece = components["schemas"]["DriverApplicationDocument"];

export const A_AMINE = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
export const A_RIM = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a02";
export const A_WALID = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a03";
export const A_SALMA = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a04";
export const D_ACCEPTED = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d09";

export const piece = (
  kind: Kind,
  content_type: Piece["content_type"] = "image/jpeg",
  size_bytes = 1_258_291,
): Piece => ({ kind, content_type, size_bytes, uploaded_at: "2026-12-20T09:00:00Z" });

/** Every piece but the bank details; the licence is a PDF. */
const PIECES: Piece[] = [
  piece("vehicle_photo", "image/webp", 840_000),
  piece("cin"),
  piece("licence", "application/pdf", 310_000),
  piece("registration", "image/png", 920_000),
  piece("insurance"),
];

const BASE = {
  decided_at: null,
  same_phone_count: 0,
  documents: PIECES,
  refusal_reason: null,
  decided_by: null,
  driver_id: null,
};

export const AMINE: Application = {
  ...BASE,
  id: A_AMINE,
  reference: "CL-0001",
  status: "received",
  full_name: "Amine Ben Test",
  phone: "+21622123456",
  vehicle: "moto",
  submitted_at: "2026-12-20T09:05:00Z",
  same_phone_count: 1,
  erase_at: "2027-03-20T09:05:00Z",
};
export const RIM: Application = {
  ...BASE,
  id: A_RIM,
  reference: "CL-0002",
  status: "received",
  full_name: "Rim Exemple",
  phone: "+21655123789",
  vehicle: "voiture",
  submitted_at: "2026-12-19T14:30:00Z",
  erase_at: null,
};
export const WALID: Application = {
  ...BASE,
  id: A_WALID,
  reference: "CL-0003",
  status: "accepted",
  full_name: "Walid Démo",
  phone: "+21694123321",
  vehicle: "utilitaire_leger",
  submitted_at: "2026-12-10T08:00:00Z",
  decided_at: "2026-12-12T10:00:00Z",
  erase_at: null,
  decided_by: { id: "u-1", name: "Nadia B." },
  driver_id: D_ACCEPTED,
};
export const SALMA: Application = {
  ...BASE,
  id: A_SALMA,
  reference: "CL-0004",
  status: "refused",
  full_name: "Salma Essai",
  phone: "+21629123654",
  vehicle: "scooter",
  submitted_at: "2026-12-08T11:00:00Z",
  decided_at: "2026-12-09T15:00:00Z",
  erase_at: "2027-01-08T15:00:00Z",
  refusal_reason: "Permis expiré.\nPièce d'assurance illisible.",
  decided_by: { id: "u-1", name: "Nadia B." },
};
export const APPLICATIONS = [AMINE, RIM, WALID, SALMA];

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "abort";

export const itemOf = (a: Application): Item => ({
  id: a.id,
  reference: a.reference,
  status: a.status,
  full_name: a.full_name,
  phone: a.phone,
  vehicle: a.vehicle,
  submitted_at: a.submitted_at,
  decided_at: a.decided_at,
  same_phone_count: a.same_phone_count,
  erase_at: a.erase_at,
});

const notFound: Reply = {
  status: 404,
  body: { error: { code: "NOT_FOUND", message: "", fields: [], trace_id: "t" } },
};

/**
 * A stateful fake of the driver application routes. `accept` and `refuse` are replies given in turn before the default (success);
 * `lost` cuts that many answers AFTER applying the decision. With `drivers`, an acceptance adds the driver so that their page opens.
 */
export function applicationsFake(
  options: {
    applications?: Application[];
    list?: (query: URLSearchParams) => Reply;
    detail?: Reply;
    accept?: Reply[];
    refuse?: Reply[];
    lost?: number;
    drivers?: ReturnType<typeof driversFake>;
    /** The answer of a piece; the default is its bytes. */
    piece?: Reply;
    /** The bytes of an image piece (the screenshots send a drawing). */
    image?: Buffer;
  } = {},
) {
  const applications = (options.applications ?? APPLICATIONS).map((a) => ({ ...a }));
  const accept = [...(options.accept ?? [])];
  const refuse = [...(options.refuse ?? [])];
  let lost = options.lost ?? 0;
  const state = {
    applications,
    accepts: [] as unknown[],
    refusals: [] as unknown[],
    opened: [] as string[],
  };
  const decide = (a: Application, over: Partial<Application>): Reply => {
    Object.assign(a, {
      decided_at: "2026-12-23T10:00:00Z",
      decided_by: { id: "u-2", name: "Nadia B." },
      ...over,
    });
    if (lost > 0) {
      lost -= 1;
      return "abort";
    }
    return { status: 200, body: a };
  };

  const handler = (call: Call): Reply | undefined => {
    if (call.method === "GET" && call.path === "/v1/driver-applications") {
      const query = new URLSearchParams(call.search);
      if (options.list) return options.list(query);
      const status = query.get("status");
      return {
        status: 200,
        body: {
          items: applications.filter((a) => !status || a.status === status).map(itemOf),
          next_cursor: null,
        },
      };
    }
    const found = /^\/v1\/driver-applications\/([^/]+?)(\/accept|\/refuse)?$/.exec(call.path);
    if (!found) return undefined;
    const a = applications.find((x) => x.id === found[1]);
    if (call.method === "GET") return options.detail ?? (a ? { status: 200, body: a } : notFound);
    if (found[2] === "/accept") {
      state.accepts.push(call.body);
      const reply = accept.shift();
      if (reply) return reply;
      if (!a) return notFound;
      if (a.status !== "received") return alreadyDecided;
      const driver = {
        ...NEWBIE,
        driver_id: D_ACCEPTED,
        name: a.full_name,
        phone: (call.body as { phone?: string }).phone ?? a.phone,
      };
      options.drivers?.state.drivers.push(driver);
      return decide(a, { status: "accepted", driver_id: D_ACCEPTED, erase_at: null });
    }
    if (found[2] === "/refuse") {
      state.refusals.push(call.body);
      const reply = refuse.shift();
      if (reply) return reply;
      if (!a) return notFound;
      if (a.status !== "received") return alreadyDecided;
      return decide(a, {
        status: "refused",
        refusal_reason: (call.body as { reason: string }).reason,
        erase_at: "2027-01-22T10:00:00Z",
      });
    }
    return undefined;
  };

  /** The binary route, which `fakeApi` (JSON only) cannot answer. Call after `fakeApi`. */
  async function files(page: Page) {
    await page.route("**/v1/driver-applications/*/documents/*", async (route) => {
      const [, id, kind] = /driver-applications\/([^/]+)\/documents\/([^/?]+)/.exec(
        route.request().url(),
      )!;
      state.opened.push(kind!);
      const reply = options.piece;
      if (reply === "abort") return route.abort("connectionfailed");
      if (reply)
        return route.fulfill({
          status: reply.status,
          contentType: "application/json",
          body: JSON.stringify(reply.body ?? {}),
        });
      const doc = applications.find((a) => a.id === id)?.documents.find((d) => d.kind === kind);
      if (!doc) return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      return route.fulfill({
        contentType: doc.content_type,
        body: doc.content_type === "application/pdf" ? "%PDF-1.4 test" : (options.image ?? PNG),
      });
    });
  }

  return { handler, state, files };
}

export const alreadyDecided: Reply = {
  status: 409,
  body: {
    error: {
      code: "STATE_CONFLICT",
      message: "SERVER TEXT, never shown",
      fields: [{ name: "status", reason: "alreadyDecided" }],
      trace_id: "t",
    },
  },
};

/** A 1x1 png. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
