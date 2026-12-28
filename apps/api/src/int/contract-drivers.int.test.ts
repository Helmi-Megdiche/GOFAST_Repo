import { describe, expect, it } from "vitest";
import {
  c,
  driverSessionStatus,
  ORIGIN,
  schemathesis,
  startContractApi,
} from "./contract-harness.ts";

startContractApi();

// A run with the seeded driver, who must still be signed in after it: a run that ends this session leaves every later one with 401 only,
// and Schemathesis passes on those, because 401 is in the contract. The Origin is for the session cookies Schemathesis makes up beside the
// bearer: without it the cross-site guard answers 403 to most writes, before the route is reached.
async function asDriver(ids: string[]): Promise<void> {
  await schemathesis(
    ids,
    ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
    [`Authorization: Bearer ${c.driverBearer}`, `Origin: ${ORIGIN}`],
  );
  expect(await driverSessionStatus(c.driverBearer)).toBe(200);
}

describe("Schemathesis against the contract: drivers, their phones, missions and applications", () => {
  // GH-205 DA1: the two public driver routes answer 404 to a schema-valid body or id that is not an enrolled phone (and 429 after the
  // limits), which Schemathesis reads as "rejected" (`positive_data_acceptance`); both are in the contract. The success paths, the lock
  // and the rights are in driver-signin.int.test.ts.
  it("finds no difference on the driver sign-in and the device hint (public)", async () => {
    await schemathesis(
      ["getDriverDevice", "createDriverSession"],
      ["unsupported_method", "positive_data_acceptance"],
      // the cookie sign-in needs an allowed Origin (login CSRF, supervisor on #205); without it every call is 403
      [`Origin: ${ORIGIN}`],
    );
  });

  // GH-205: the signed-in driver routes with `Authorization: Bearer` (the Android app), then the phones as Logistique with the cookie.
  // A deleteDevice id made by Schemathesis is 404 (documented); the fixed header means no request lacks the session, so
  // `negative_data_rejection` is off like for the order routes. `ignored_auth` is off on the bearer run only: these routes list the
  // cookie OR the bearer, and Schemathesis checks the cookie by sending a broken one beside the fixed (valid) bearer, which wins by
  // design. The opposite (a broken bearer beside a valid cookie is 401) runs in the Logistique run below and in driver-signin.int.test.ts.
  // With a driver of its own: listDevices gives deleteDevice the real id of the phone, and removing it ends the session.
  it("finds no difference on the driver session and the phones, signed in with the bearer", async () => {
    await schemathesis(
      ["getDriverSession", "listDevices", "deleteDevice"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${c.phoneBearer}`],
    );
  });
  // GH-205 DA2: the availability routes with the bearer. Every body Schemathesis sends is a valid boolean or a refused one (400); a driver
  // with no mission never meets the 409 (that answer is in the contract and in driver-duty.int.test.ts). `ignored_auth` is off for the
  // reason given above.
  it("finds no difference on the driver duty routes, signed in with the bearer", async () => {
    await asDriver(["getDriverDuty", "setDriverDuty"]);
  });
  // LIV-01: the change of the PIN, with a driver of its own. A body Schemathesis makes is a wrong PIN (422), then 429 after five, both
  // documented, so `positive_data_acceptance` is off; the 204 is in driver-pin.int.test.ts. `ignored_auth` as above.
  it("finds no difference on the change of a driver's PIN, signed in with the bearer", async () => {
    await schemathesis(
      ["changeDriverPin"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${c.pinBearer}`],
    );
  });
  // LIV-11: the driver's own history and planning. A month or a day made by Schemathesis is out of range (400 or 422, documented), so
  // `positive_data_acceptance` is off; the 200 answers with rows are in driver-activity.int.test.ts.
  it("LIV-11 finds no difference on the driver's history and planning, signed in with the bearer", async () => {
    await asDriver([
      "getDriverHistory",
      "getDriverHistoryDay",
      "getDriverPlanning",
      "getDriverOwnVehicle",
      "setDriverUnavailableDays",
    ]);
  });
  // GH-205 DA3: the mission routes with the bearer. A mission id made by Schemathesis is 404 (documented, as another driver's); the
  // seeded driver has a live offer and an accepted leg, so the list answers 200 with rows. Accept, refuse and event answer the
  // documented 409/422 on state the generator cannot know, so `positive_data_acceptance` is off; `ignored_auth` as above.
  it("finds no difference on the driver mission routes, signed in with the bearer", async () => {
    await asDriver([
      "listMissions",
      "acceptMission",
      "refuseMission",
      "createMissionEvent",
      "createParcelProof",
    ]);
  });
  // ESP-07: first on a delivery under way (200, 201, 204, then 429 after 20 sends, all documented), then with made-up ids (404). The limit
  // is forgotten between the two, so the 429 of the first hides nothing of the second. A new driver, so
  // that the mission runs above have not moved the delivery.
  let chatBearer = "";
  const chatRun = (pathId?: string) =>
    schemathesis(
      ["getMissionChat", "readMissionChat", "sendMissionChatMessage"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${chatBearer}`],
      pathId,
    );
  it("ESP-07 finds no difference on the chat of the driver's delivery under way, signed in with the bearer", async () => {
    const { mission, bearer } = await c.seedChat();
    chatBearer = bearer;
    await chatRun(mission);
    const n = await c.testDb.superClient.query(
      "select count(*)::int as n from core.delivery_messages where mission_id = $1 and sender = 'driver'",
      [mission],
    );
    expect(n.rows[0].n).toBeGreaterThan(1);
  });
  it("ESP-07 finds no difference on the chat of made-up missions, signed in with the bearer", async () => {
    await c.resetChatLimits();
    await chatRun();
  });
  // SUI-08: first on a delivery under way (201, then 429 and callLimit), then a made-up mission (404).
  const callRun = (bearer: string, pathId?: string) =>
    schemathesis(
      ["createMissionCall"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection", "ignored_auth"],
      [`Authorization: Bearer ${bearer}`],
      pathId,
    );
  it("SUI-08 finds no difference on the masked call of a delivery under way, with the bearer", async () => {
    const { mission, bearer } = await c.seedChat();
    chatBearer = bearer;
    await callRun(bearer, mission);
    const n = await c.testDb.superClient.query(
      "select count(*)::int as n from core.masked_calls where mission_id = $1 and state = 'started'",
      [mission],
    );
    expect(n.rows[0].n).toBeGreaterThan(0);
  });
  it("SUI-08 finds no difference on the masked call of made-up missions, with the bearer", async () => {
    await c.resetChatLimits();
    await callRun(chatBearer);
  });
  // GH-230 (LIV-10, R502): the failure photo with the bearer. A mission id made by Schemathesis is 404 (documented, as another driver's)
  // and a file it makes is almost never a jpeg or a png (400 `invalidType`, documented), so `positive_data_acceptance` is off; the 201,
  // the 200 `stored: false`, the 409, the 422 and the 503 are in driver-photos.int.test.ts. `ignored_auth` as above.
  it("finds no difference on the failure photo upload, signed in with the bearer", async () => {
    await asDriver(["createMissionPhoto"]);
  });
  // GH-230: the staff read of a photo, as Logistique. A photo id made by Schemathesis is 404 (documented); the 200 is in driver-photos.int.test.ts.
  it("finds no difference on the failure photo read, signed in as Logistique", async () => {
    await schemathesis(
      ["getPhoto"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.logisticsCookie}`, `Origin: ${ORIGIN}`],
    );
  });
  it("finds no difference on the phones, signed in as Logistique", async () => {
    await schemathesis(
      ["listDevices", "deleteDevice"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.logisticsCookie}`, `Origin: ${ORIGIN}`],
    );
  });

  // BO-11, LIV-01 (#189): the first launch (public). A schema-valid code or registration answers 422 (no code was sent) and 429 after the
  // limits, both documented, so `positive_data_acceptance` is off. The flows are in driver-registration.int.test.ts.
  it("finds no difference on the driver's first launch (public)", async () => {
    await schemathesis(
      ["sendDriverRegistrationCode", "registerDriverPhone"],
      ["unsupported_method", "positive_data_acceptance"],
    );
  });
  // BO-11 DR19: the drivers as Logistique. A made-up id is 404, a taken phone 422 and the hourly cap 429, all documented;
  // `negative_data_rejection` is off (the Cookie header is fixed).
  // Two tests: the fourteen routes in one took 40 to 50 s on a usual CI machine and more than the 120 s allowed on a slow one.
  it.each([
    [
      "reads",
      [
        "listDrivers",
        "getDriver",
        "getDriverPerformance",
        "getDriverRatings",
        // LIV-11: the planning of a driver (A13)
        "getDriverPlanningForStaff",
        "getDriverCash",
      ],
    ],
    [
      "writes",
      [
        // LIV-11: the hours of a driver (A13)
        "setDriverWeeklyHours",
        "createDriver",
        "openDriverPhoneRegistration",
        "cancelDriverPhoneRegistration",
        "updateDriver",
        "closeDriverAccess",
        "closeUnreachableDriver",
        "reopenDriverAccess",
      ],
    ],
  ])(
    "finds no difference on the drivers routes (%s), signed in as Logistique",
    async (_kind, routes) => {
      await schemathesis(
        routes,
        ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
        [`Cookie: session=${c.logisticsCookie}`, `Origin: ${ORIGIN}`],
      );
    },
  );

  // GH-62 (BO-11, FE-05): the public side answers 422 (no solved captcha, no live token) and 429 after the limits, both documented; a
  // made-up upload_token or file passes the schema, so `positive_data_acceptance` is off. Flows in driver-applications.int.test.ts.
  it("finds no difference on the driver application (public)", async () => {
    await schemathesis(
      ["startDriverApplication", "addDriverApplicationDocument", "createDriverApplication"],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
    );
  });
  it("finds no difference on the driver applications of staff, signed in as Logistique", async () => {
    await schemathesis(
      [
        "listDriverApplications",
        "getDriverApplication",
        "getDriverApplicationDocument",
        "acceptDriverApplication",
        "refuseDriverApplication",
      ],
      ["unsupported_method", "positive_data_acceptance", "negative_data_rejection"],
      [`Cookie: session=${c.logisticsCookie}`, `Origin: ${ORIGIN}`],
    );
  });
});
