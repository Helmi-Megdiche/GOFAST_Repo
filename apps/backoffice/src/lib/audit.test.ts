import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./api";
import {
  ACTION_KEYS,
  ENTITY_KEYS,
  keyOfCode,
  auditCsv,
  auditFileName,
  auditQuery,
  auditSearch,
  changeOf,
  collectAudit,
  defaultPeriod,
  elementRef,
  parseAuditFilters,
  periodProblem,
  valueOf,
  type AuditEvent,
} from "./audit";
import { brandText } from "@fastgo/i18n/brand";

const event = (over: Partial<AuditEvent> = {}): AuditEvent => ({
  id: "11111111-2222-3333-4444-555555555555",
  at: "2026-12-22T09:00:00Z",
  actor_id: "a1",
  actor_name: "Nadia B.",
  actor_role: "admin",
  action: "staffUser.updated",
  entity: "account",
  entity_id: "99999999-2222-3333-4444-555555555555",
  details: {},
  request_id: "tr-1",
  intact: true,
  ...over,
});

describe("R805 a zone outline", () => {
  it("is said by its number of points, not as JSON", () => {
    const outline = [
      { lat: 36.45, lng: 9.8 },
      { lat: 36.5, lng: 9.9 },
      { lat: 36.4, lng: 9.9 },
    ];
    expect(valueOf("outline", outline)).toEqual({ kind: "points", count: 3 });
  });
});

describe("labels", () => {
  const catalog = (locale: string) =>
    JSON.parse(
      brandText(
        readFileSync(
          path.resolve(
            import.meta.dirname,
            `../../../../packages/i18n/src/messages/${locale}.json`,
          ),
          "utf8",
        ),
      ),
    ).backoffice.audit;
  it("every code has a key, with no dot, in the three catalogs", () => {
    for (const locale of ["fr", "en", "ar"]) {
      const audit = catalog(locale);
      for (const key of Object.values(ACTION_KEYS)) {
        expect(key).not.toContain(".");
        expect(audit.actions[key], `${locale} ${key}`).toBeTruthy();
      }
      for (const key of Object.values(ENTITY_KEYS))
        expect(audit.entities[key], `${locale} ${key}`).toBeTruthy();
    }
  });
  it("BO-18: the steps of a campaign and the campaign have a name", () => {
    expect(ENTITY_KEYS.campaign).toBe("campaign");
    for (const action of ["campaignPrepared", "campaignApproved", "campaignStopped"])
      expect(ACTION_KEYS[action]).toBe(action);
  });
  it("FIN-11: the writes of a bank statement and of its lines have a name", () => {
    expect(ENTITY_KEYS.bankStatement).toBe("bankStatement");
    expect(ENTITY_KEYS.bankLine).toBe("bankLine");
    for (const action of [
      "bankStatementImported",
      "bankStatementRemoved",
      "bankLineMatched",
      "bankLineSetAside",
      "bankLineReopened",
    ])
      expect(ACTION_KEYS[action]).toBe(action);
  });
  it("BO-15 A07: the writes of a round have a name", () => {
    for (const action of ["roundCreated", "roundUpdated", "roundAssigned", "roundCanceled"]) {
      expect(ACTION_KEYS[action]).toBe(action);
      for (const locale of ["fr", "en", "ar"])
        expect(catalog(locale).actions[action], `${locale} ${action}`).toBeTruthy();
    }
  });
  it("GES-09: the writes of a recurring round and the capacity of a zone have a name", () => {
    expect(ENTITY_KEYS.recurringRound).toBe("recurringRound");
    for (const locale of ["fr", "en", "ar"]) {
      for (const action of ["Created", "Updated", "Stopped"])
        expect(catalog(locale).actions[`recurringRound${action}`], locale).toBeTruthy();
      expect(catalog(locale).fields.daily_capacity, locale).toBeTruthy();
    }
  });
  it("BO-15 XA6: an automatic offer and its setting have a name", () => {
    expect(ACTION_KEYS.autoDispatchOffered).toBe("autoDispatchOffered");
    for (const locale of ["fr", "en", "ar"])
      expect(catalog(locale).settings.auto_dispatch_lead_minutes, locale).toBeTruthy();
  });
  it("BO-15 ZA6: the pause and the resume of automatic dispatch have a name", () => {
    expect(ENTITY_KEYS.autoDispatchPause).toBe("autoDispatchPause");
    for (const code of ["autoDispatchPaused", "autoDispatchResumed"]) {
      expect(ACTION_KEYS[code]).toBe(code);
      for (const locale of ["fr", "en", "ar"]) {
        expect(catalog(locale).actions[code], locale).toBeTruthy();
        expect(catalog(locale).entities.autoDispatchPause, locale).toBeTruthy();
      }
    }
  });
});

describe("GES-07 the fleet in the log", () => {
  const catalog = (locale: string) =>
    JSON.parse(
      brandText(
        readFileSync(
          path.resolve(
            import.meta.dirname,
            `../../../../packages/i18n/src/messages/${locale}.json`,
          ),
          "utf8",
        ),
      ),
    ).backoffice.audit;

  it("GES-07: every recorded field of the fleet has a label in the three catalogs", () => {
    const fields = [
      ...["vehicle_id", "driver_id", "km", "read_on", "due_on", "due_km", "done_on", "done_km"],
      ...["condition", "category", "amount_millimes", "spent_on", "payment_method", "fuel_ml"],
      "mileage_km",
      "replaced_km",
    ];
    for (const locale of ["fr", "en", "ar"])
      for (const field of fields)
        expect(catalog(locale).fields[field], `${locale} ${field}`).toBeTruthy();
  });

  it("GES-03: a vehicle's change reads in words: labels, last days, kinds and the driver's name", () => {
    const driver = "5a0c0000-0000-4000-8000-000000000001";
    const after = {
      kind: "moto",
      driver_id: driver,
      insurance_until: "2027-02-01",
      inspection_until: "2027-03-01",
      retired_at: null,
    };
    for (const locale of ["fr", "en", "ar"]) {
      for (const key of Object.keys(after))
        expect(catalog(locale).fields[key], `${locale} ${key}`).toBeTruthy();
      for (const kind of ["scooter", "moto", "voiture", "utilitaire_leger"])
        expect(catalog(locale).words[`kind_${kind}`], `${locale} ${kind}`).toBeTruthy();
    }
    const change = (names?: Record<string, string>) =>
      Object.fromEntries(
        changeOf({ before: {}, after }, names)!.after.map((e) => [e.key, e.value]),
      );
    expect(change({ [driver]: "Sami Livreur" })).toMatchObject({
      kind: { kind: "word", key: "kind_moto" },
      driver_id: { kind: "text", text: "Sami Livreur" },
      insurance_until: { kind: "date", on: "2027-02-01" },
      inspection_until: { kind: "date", on: "2027-03-01" },
    });
    // An erased account has no name any more: its id stays.
    expect(change().driver_id).toEqual({ kind: "text", text: driver });
  });

  it("GES-07: its days are dates and its payment methods are words", () => {
    for (const key of ["spent_on", "read_on", "due_on", "done_on"])
      expect(valueOf(key, "2026-12-20"), key).toEqual({ kind: "date", on: "2026-12-20" });
    for (const method of ["cash", "transfer", "check"]) {
      const key = `payment_method_${method}`;
      expect(valueOf("payment_method", method)).toEqual({ kind: "word", key });
      for (const locale of ["fr", "en", "ar"])
        expect(catalog(locale).words[key], `${locale} ${key}`).toBeTruthy();
    }
  });
});

describe("GES-10 the supplier purchases in the log", () => {
  it("GES-10: has words for the actions and the entity, and its day is a date", () => {
    for (const action of ["created", "changed", "removed"])
      expect(ACTION_KEYS[`supplierPurchase.${action}`]).toBe(`supplierPurchase_${action}`);
    expect(ENTITY_KEYS.supplierPurchase).toBe("supplierPurchase");
    expect(valueOf("bought_on", "2026-12-20")).toEqual({ kind: "date", on: "2026-12-20" });
  });
});

describe("CMD-10 the promo codes in the log", () => {
  it("has words for the actions, the entity, the kind and the state, and names the entry by its code", () => {
    for (const action of ["promoCodePrepared", "promoCodeApproved", "promoCodeStopped"])
      expect(ACTION_KEYS[action]).toBe(action);
    expect(ENTITY_KEYS.promoCode).toBe("promoCode");
    expect(valueOf("kind", "percent")).toEqual({ kind: "word", key: "kind_percent" });
    expect(valueOf("status", "stopped")).toEqual({ kind: "word", key: "status_stopped" });
    expect(valueOf("status", "active")).toEqual({ kind: "status", status: "active" });
    expect(
      elementRef({
        entity: "promoCode",
        entity_id: "99999999-2222-3333-4444-555555555555",
        details: { before: null, after: { code: "BIENVENUE" } },
      }),
    ).toBe("BIENVENUE");
  });
});

describe("period and address", () => {
  const today = "2026-12-22";
  it("the last 7 days, today included", () => {
    expect(defaultPeriod(today)).toEqual({ from: "2026-12-16", to: today });
  });
  it("reads the address, with the default days", () => {
    expect(parseAuditFilters(new URLSearchParams(), today)).toEqual({
      from: "2026-12-16",
      to: today,
      actor: "",
      action: "",
    });
    const f = parseAuditFilters(new URLSearchParams("du=&utilisateur=u1&type=zone.create"), today);
    expect(f).toEqual({ from: "", to: today, actor: "u1", action: "zone.create" });
    expect(auditSearch(f, today)).toBe("du=&utilisateur=u1&type=zone.create");
    expect(auditSearch({ ...defaultPeriod(today), actor: "", action: "" }, today)).toBe("");
  });
  it("refuses a missing, inverted or too long period", () => {
    expect(periodProblem("", today)).toEqual({ field: "from", problem: "badDate" });
    expect(periodProblem(today, "2026-02-30")).toEqual({ field: "to", problem: "badDate" });
    expect(periodProblem(today, "2026-12-01")).toEqual({ field: "to", problem: "order" });
    expect(periodProblem("2026-01-01", "2027-01-01")).toBeNull();
    expect(periodProblem("2026-01-01", "2027-01-02")).toEqual({ field: "to", problem: "tooLong" });
  });
  it("sends only the chosen values", () => {
    expect(auditQuery({ from: "a", to: "b", actor: "", action: "x" })).toEqual({
      from: "a",
      to: "b",
      action: "x",
    });
  });
});

describe("element", () => {
  it("takes the best reference of the details", () => {
    expect(elementRef({ details: { setting: "driver_ceiling", before: 1 }, entity_id: null })).toBe(
      "driver_ceiling",
    );
    expect(elementRef(event({ details: { name: "N", tracking_number: "FG-1" } }))).toBe("FG-1");
    expect(elementRef(event({ details: { reference: "CH-004512" } }))).toBe("CH-004512");
    expect(elementRef(event({ details: { before: null, after: { name: "Omar L." } } }))).toBe(
      "Omar L.",
    );
  });
  it("else the first 8 characters of an id, a short reference whole, nothing without an id", () => {
    expect(elementRef(event())).toBe("99999999");
    expect(elementRef(event({ entity_id: "REC-2026-000012" }))).toBe("REC-2026-000012");
    expect(elementRef(event({ entity_id: null }))).toBeNull();
  });
});

describe("before and after", () => {
  it("values", () => {
    expect(valueOf("credit_limit_millimes", 500)).toEqual({ kind: "money", millimes: 500 });
    expect(valueOf("role", "admin")).toEqual({ kind: "role", role: "admin" });
    expect(valueOf("pending_role", null)).toEqual({ kind: "none" });
    expect(valueOf("status", "disabled")).toEqual({ kind: "status", status: "disabled" });
    expect(valueOf("status", "weird")).toEqual({ kind: "text", text: "weird" });
    expect(valueOf("active", false)).toEqual({ kind: "bool", value: false });
    expect(valueOf("points", [1])).toEqual({ kind: "json", text: "[1]" });
  });
  it("objects show only the keys that differ", () => {
    const change = changeOf({
      before: { name: "A", role: "agent" },
      after: { name: "A", role: "admin" },
    });
    expect(change).toEqual({
      before: [{ key: "role", value: { kind: "role", role: "agent" } }],
      after: [{ key: "role", value: { kind: "role", role: "admin" } }],
    });
  });
  it("a creation has nothing before", () => {
    const change = changeOf({ before: null, after: { role: "agent" } });
    expect(change?.before).toEqual([{ key: null, value: { kind: "none" } }]);
    expect(change?.after).toHaveLength(1);
  });
  it("a setting's scalar is money when the setting is", () => {
    expect(changeOf({ setting: "cash_ceiling_millimes", before: 1, after: 2 })?.after).toEqual([
      { key: null, value: { kind: "money", millimes: 2 } },
    ]);
  });
  it("the older actions record previous_x beside x", () => {
    expect(
      changeOf({ changed: ["service"], previous_total_millimes: 8000, total_millimes: 9500 }),
    ).toEqual({
      before: [{ key: "total_millimes", value: { kind: "money", millimes: 8000 } }],
      after: [{ key: "total_millimes", value: { kind: "money", millimes: 9500 } }],
    });
    expect(changeOf({ previous_closed_at: null })).toBeNull();
  });
  it("the same values on both sides are no change", () => {
    expect(changeOf({ before: { role: "agent" }, after: { role: "agent" } })).toBeNull();
  });
  it("the coded values of a claim have a word, and an instant is a time", () => {
    expect(valueOf("state", "open")).toEqual({ kind: "word", key: "state_open" });
    expect(valueOf("priority", "high")).toEqual({ kind: "word", key: "priority_high" });
    expect(valueOf("category", "new-one")).toEqual({ kind: "text", text: "new-one" });
    expect(valueOf("closed_at", "2026-12-20T09:00:00+00:00").kind).toBe("time");
  });
  it("no before nor after: nothing", () => {
    expect(changeOf({ via: "operator" })).toBeNull();
  });
});

describe("export", () => {
  it("walks the pages at 100 and cuts at 50 pages", async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({ items: [event()], next_cursor: "c" }),
    );
    const answer = await collectAudit(createApiClient({ fetch, baseUrl: "http://x" }), {
      from: "2026-12-16",
    });
    expect(fetch).toHaveBeenCalledTimes(50);
    expect(fetch.mock.calls[0]![0].url).toContain("limit=100");
    expect(answer).toMatchObject({ status: "ok", truncated: true });
  });
  it("a failed page gives no rows", async () => {
    let n = 0;
    const fetch = async () =>
      n++ ? new Response("", { status: 500 }) : Response.json({ items: [], next_cursor: "c" });
    expect(await collectAudit(createApiClient({ fetch, baseUrl: "http://x" }), {})).toEqual({
      status: "unavailable",
    });
  });
  it("writes a BOM, CRLF, guarded and quoted cells", () => {
    const csv = auditCsv([event({ actor_name: "=1", details: { a: 1 } })], {
      headers: ["date", "user", "role", "a", "b", "c", "d", "e", "f", "g", "h", "i"],
      user: (e) => e.actor_name ?? "",
      role: (r) => r,
      action: () => "Action",
      entity: () => "Compte",
      change: () => ["x,y", ""],
      intact: (v) => (v ? "oui" : "non"),
    });
    expect(csv.startsWith("\uFEFFdate;user")).toBe(true);
    expect(csv.endsWith(",tr-1\r\n".slice(1))).toBe(true);
    expect(csv.split("\r\n")[1]).toBe(
      `2026-12-22 10:00;'=1;admin;Action;staffUser.updated;Compte;99999999-2222-3333-4444-555555555555;x,y;;"{""a"":1}";oui;tr-1`,
    );
  });
  it("names the file after the period", () => {
    expect(auditFileName("2026-12-16", "2026-12-22")).toBe(
      "apex-delivery-journal-2026-12-16-2026-12-22.csv",
    );
  });
});

describe("DR13 the details of a customer change", () => {
  it("keeps the changed field names as a list, to be shown in words", () => {
    expect(valueOf("fields", ["phone", "email"])).toEqual({
      kind: "fields",
      names: ["phone", "email"],
    });
    expect(valueOf("fields", [1])).toEqual({ kind: "json", text: "[1]" });
  });
  it("knows the two codes and the company", () => {
    expect(ACTION_KEYS["customer.created"]).toBe("customer_created");
    expect(ACTION_KEYS.parcelWeighed).toBe("parcelWeighed"); // BOR6 R208
    expect(ACTION_KEYS.deliveryValidated).toBe("deliveryValidated"); // LIV-07 T15
    expect(ENTITY_KEYS.parcel).toBe("parcel");
    expect(ACTION_KEYS["customer.updated"]).toBe("customer_updated");
    expect(ACTION_KEYS["customer.suspended"]).toBe("customer_suspended"); // BOR8 R805
    expect(ACTION_KEYS["customer.reopened"]).toBe("customer_reopened");
    expect(ACTION_KEYS["customer.member_account_closed"]).toBe("customer_member_account_closed"); // QH2
    expect(ENTITY_KEYS.company).toBe("company");
  });
});

it("CMD-10 the days of a promo code are calendar dates", () => {
  expect(valueOf("starts_on", "2026-12-24")).toEqual({ kind: "date", on: "2026-12-24" });
  expect(valueOf("ends_on", "2027-01-31")).toEqual({ kind: "date", on: "2027-01-31" });
  expect(valueOf("code", "2026-12-24")).toEqual({ kind: "text", text: "2026-12-24" });
});

describe("LIV-11 the weekly hours in the log", () => {
  const shift = { weekday: 1, start_time: "08:00", end_time: "17:00", zone_ids: ["z1", "z2"] };

  it("AL20: the number drivers call reads as a number; the PIN change has a name", () => {
    expect(changeOf({ setting: "driver_manager_phone", before: null, after: 21671234567 })).toEqual(
      {
        before: [{ key: null, value: { kind: "none" } }],
        after: [{ key: null, value: { kind: "phone", phone: "+21671234567" } }],
      },
    );
    expect(ACTION_KEYS["driver.pin.changed"]).toBe("driver_pin_changed");
  });

  it("LIV-11: the action has a name", () => {
    expect(ACTION_KEYS["driver.hours.updated"]).toBe("driver_hours_updated");
  });

  it("LIV-11: a week is read day by day, an empty one is none", () => {
    expect(changeOf({ before: [], after: [shift] })).toEqual({
      before: [{ key: null, value: { kind: "none" } }],
      after: [
        {
          key: null,
          value: {
            kind: "shifts",
            shifts: [{ weekday: 1, start: "08:00", end: "17:00", zones: 2 }],
          },
        },
      ],
    });
  });
});

describe("GES-06 DR36 HR in the log", () => {
  const catalog = (locale: string) =>
    JSON.parse(
      brandText(
        readFileSync(
          path.resolve(
            import.meta.dirname,
            `../../../../packages/i18n/src/messages/${locale}.json`,
          ),
          "utf8",
        ),
      ),
    ).backoffice.audit;
  it("GES-06: its actions, entity, fields and setting have a name", () => {
    const actions = [
      "staffFile.read",
      "staffFile.created",
      "staffFile.changed",
      "staffFiles.read",
      "staffLeaves.read",
      "staffLeave.added",
      "staffLeave.decided",
      "staffShifts.read",
      "staffHours.read",
      "staffShift.added",
      "staffShift.ended",
      "staffShift.removed",
    ];
    for (const action of actions) expect(ACTION_KEYS[action]).toBe(action.replace(".", "_"));
    expect(ENTITY_KEYS.staffFile).toBe("staffFile");
    const fields = ["full_name", "account_id", "job", "status", "hired_on", "left_on"].concat([
      "staff_file_id",
      "from",
      "to",
      "leave_id",
      "shift_id",
    ]);
    for (const locale of ["fr", "en", "ar"]) {
      for (const field of fields)
        expect(catalog(locale).fields[field], `${locale} ${field}`).toBeTruthy();
      expect(catalog(locale).settings.document_staff_months, locale).toBeTruthy();
    }
    expect(valueOf("from", "2026-12-01")).toEqual({ kind: "date", on: "2026-12-01" });
  });
});

describe("FE-02 FE-03 a change of the offer and parcel settings", () => {
  const after = (setting: string, before: unknown, next: unknown) =>
    changeOf({ setting, before, after: next })?.after.map((e) => e.value);

  it("reads a cut-off time, a weight and a side with their units", () => {
    expect(after("cutoff_express_time", null, 1050)).toEqual([{ kind: "clock", hhmm: "17:30" }]);
    expect(after("parcel_small_max_weight_g", 1000, 2500)).toEqual([
      { kind: "weight", grams: 2500 },
    ]);
    expect(after("parcel_small_max_side_cm", null, 40)).toEqual([{ kind: "length", cm: 40 }]);
  });

  it("FE-03: shows the forbidden objects one language a line, only those that changed", () => {
    const before = { fr: "Armes", ar: "أسلحة", en: "Weapons" };
    const change = changeOf({
      setting: "forbidden_objects",
      before,
      after: { ...before, ar: "أسلحة نارية" },
    });
    expect(change?.after).toEqual([
      { key: "texts.ar", value: { kind: "text", text: "أسلحة نارية", lang: "ar" } },
    ]);
    const first = changeOf({ setting: "forbidden_objects", before: null, after: before });
    expect(first?.before).toEqual([{ key: null, value: { kind: "none" } }]);
    expect(first?.after.map((e) => e.key)).toEqual(["texts.fr", "texts.ar", "texts.en"]);
  });
});

describe("FE-12: the head office in the log", () => {
  const before = { fr: "Rue A", ar: "نهج أ", en: "A Street", lat: 36.8065, lng: 10.1815 };
  it("FE-12: the address one language a line, then the point, only what changed", () => {
    const moved = changeOf({
      setting: "head_office",
      before,
      after: { ...before, ar: "نهج ب", lat: 36.81 },
    });
    expect(moved?.after).toEqual([
      { key: "place.ar", value: { kind: "text", text: "نهج ب", lang: "ar" } },
      { key: "place.lat", value: { kind: "text", text: "36.81" } },
    ]);
    const first = changeOf({ setting: "head_office", before: null, after: before });
    expect(first?.before).toEqual([{ key: null, value: { kind: "none" } }]);
    expect(first?.after.map((e) => e.key)).toEqual([
      "place.fr",
      "place.ar",
      "place.en",
      "place.lat",
      "place.lng",
    ]);
  });
});

describe("GES-10: the audit names of the merchant quotes", () => {
  it("GES-10: the steps of a quote and the quote have a name", () => {
    expect(ENTITY_KEYS.merchantQuote).toBe("merchantQuote");
    for (const step of ["Prepared", "Approved", "Closed", "Contracted"])
      expect(ACTION_KEYS[`merchantQuote${step}`]).toBe(`merchantQuote${step}`);
  });
});

describe("FIN-01 the billing address of a company in the log", () => {
  const catalog = (locale: string) =>
    JSON.parse(
      brandText(
        readFileSync(
          path.resolve(
            import.meta.dirname,
            `../../../../packages/i18n/src/messages/${locale}.json`,
          ),
          "utf8",
        ),
      ),
    ).backoffice.audit;

  it("names every field customer.updated may carry, and the merchant who wrote it", () => {
    for (const locale of ["fr", "en", "ar"]) {
      for (const field of [
        "name",
        "contact_name",
        "phone",
        "email",
        "tax_number",
        "billing_address",
      ])
        expect(catalog(locale).fields[field], `${locale} ${field}`).toBeTruthy();
      expect(catalog(locale).roles.merchant, locale).toBeTruthy();
    }
  });
});

/** The arguments of a call or of a list, from just after its opening bracket: split at the top commas. */
const argumentsAt = (source: string, from: number): string[] => {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = "";
  for (const c of source.slice(from)) {
    if (quoted) quoted = c !== "'";
    else if (c === "'") quoted = true;
    else if ("([{".includes(c)) depth += 1;
    else if (")]}".includes(c)) {
      if (depth === 0) break;
      depth -= 1;
    } else if (c === "," && depth === 0) {
      out.push(current.trim());
      current = "";
      continue;
    } else if (c === ";" && depth === 0) break;
    current += c;
  }
  return [...out, current.trim()];
};

/** The codes an expression can give: the results of a `case`, else its literals. */
const literals = (expression: string): string[] =>
  [
    // A value compared with is not a value written.
    ...expression
      .replace(/[!=]==?\s*["'][^"']*["']/g, "")
      .matchAll(
        /\bcase\b/i.test(expression) ? /(?:then|else)\s+'([^']+)'/gi : /['"]([A-Za-z][\w.]*)['"]/g,
      ),
  ].map((m) => m[1]!);

/** Every action the API's migrations and sources can write in the audit log. */
function writtenActions(): Set<string> {
  const api = path.resolve(import.meta.dirname, "../../../api");
  const sources = ["migrations", "src"].flatMap((folder) =>
    readdirSync(path.join(api, folder), { recursive: true, encoding: "utf8" })
      .filter((f) => /\.(sql|ts)$/.test(f) && !/\.test\.ts$|(^|\/)int\//.test(f))
      .map((f) => readFileSync(path.join(api, folder, f), "utf8")),
  );
  const found = new Set<string>();
  for (const source of sources) {
    // The rows written directly: the value at the place of the `action` column.
    for (const insert of source.matchAll(/insert\s+into\s+gestion\.audit_events\s*\(/g)) {
      const start = insert.index + insert[0].length;
      const column = argumentsAt(source, start).indexOf("action");
      const rest = source.slice(source.indexOf(")", start) + 1);
      const values = /^\s*(values\s*\(|select\s+)/.exec(rest);
      if (column < 0 || !values) continue;
      for (const code of literals(argumentsAt(rest, values[0].length)[column] ?? ""))
        found.add(code);
    }
    // The rows written through a helper (`core.round_audit('roundCreated', ...)`, `this.audit(tx, actor, "team.role_set", ...)`),
    // or through a variable that holds the code.
    for (const call of source.matchAll(/(?<!function )(?:\b\w+_audit|this\.audit)\(/g)) {
      const code = argumentsAt(source, call.index + call[0].length)
        .slice(0, 3)
        .map(literals)
        .find((codes) => codes.length > 0);
      for (const each of code ?? []) found.add(each);
    }
    for (const set of source.matchAll(/\bv_action\s*:=\s*([^;]+);/g))
      for (const code of literals(set[1]!)) found.add(code);
  }
  return found;
}

describe("R805 the journal has a word for every action", () => {
  it("no code the API can write is shown as it is", () => {
    const written = writtenActions();
    expect(written.size).toBeGreaterThan(100);
    for (const code of ["weightPriceAsked", "roundCreated", "team.role_set", "password.reset"])
      expect(written, code).toContain(code);
    const unnamed = [...written].filter((code) => keyOfCode(ACTION_KEYS, code) === null);
    expect(unnamed.sort()).toEqual([]);
  });
});
