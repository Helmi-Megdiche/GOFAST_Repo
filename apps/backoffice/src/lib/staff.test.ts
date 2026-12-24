import { describe, expect, it } from "vitest";
import {
  EMPTY_FILE,
  fileBody,
  fileChange,
  formFromFile,
  movedForm,
  hrSearch,
  leaveBody,
  leaveMoves,
  parseHrTab,
  parsePerson,
  readsHr,
  shiftBody,
  shiftEnd,
  staffRefusal,
  writesHr,
  type StaffFile,
} from "./staff";

// GES-06 DR36 (screen A26): the address, the forms and the refusals of HR.

const ID = "0b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01";
const FILE: StaffFile = {
  id: ID,
  full_name: "Sami Test",
  account: { id: "a1", name: "Sami T.", role: "driver" },
  job: null,
  status: "employee",
  hired_on: "2025-03-01",
  left_on: null,
  present: true,
};

describe("DR36 who reads and who writes", () => {
  it("Direction reads, RH reads and writes, admin and operations neither", () => {
    expect([readsHr("management"), writesHr("management")]).toEqual([true, false]);
    expect([readsHr("hr"), writesHr("hr")]).toEqual([true, true]);
    for (const role of ["admin", "operations", "accountant", "cashier"] as const)
      expect(readsHr(role), role).toBe(false);
  });
});

describe("GES-06 the address", () => {
  it("has the tab, and for the clockings the month and one person's id, never a name", () => {
    expect(parseHrTab(null)).toBe("employes");
    expect(parseHrTab("gains")).toBe("employes");
    expect(parsePerson("Sami")).toBeNull();
    expect(parsePerson(ID)).toBe(ID);
    expect(hrSearch("conges", "2026-12", ID)).toBe("onglet=conges");
    expect(hrSearch("pointage", "2026-12", ID)).toBe(`onglet=pointage&mois=2026-12&personne=${ID}`);
  });
});

describe("GES-06 the file form", () => {
  it("says what is missing, and an account typed but not chosen", () => {
    expect(fileBody({ ...EMPTY_FILE, accountText: "Sam" })).toEqual({
      errors: {
        full_name: "nameMissing",
        account_id: "accountUnchosen",
        status: "statusMissing",
        hired_on: "dateMissing",
      },
    });
  });
  it("sends the name with single spaces and no empty text", () => {
    expect(
      fileBody({
        ...EMPTY_FILE,
        name: "  Nour   Test ",
        status: "independent",
        hiredOn: "2026-01-05",
        job: " ",
      }),
    ).toEqual({
      body: {
        full_name: "Nour Test",
        account_id: null,
        job: null,
        status: "independent",
        hired_on: "2026-01-05",
      },
    });
  });
  it("a change sends only what differs, and nothing when nothing does", () => {
    const form = formFromFile(FILE);
    expect(fileChange(FILE, form)).toEqual({ body: null });
    expect(fileChange(FILE, { ...form, leftOn: "2026-12-31", job: "Coursier" })).toEqual({
      body: { job: "Coursier", left_on: "2026-12-31" },
    });
    expect(fileChange(FILE, { ...form, account: null, accountText: "" })).toEqual({
      body: { account_id: null },
    });
    expect(fileChange(FILE, { ...form, leftOn: "2025-02-28" })).toEqual({
      errors: { left_on: "leftBeforeHired" },
    });
  });
});

describe("GES-06 movedForm: the file moved under the form", () => {
  const seen = { ...FILE, job: "Agent", left_on: null };
  const form = formFromFile(seen);

  it("takes the new value of every field not touched, a chosen account included", () => {
    const next = {
      ...seen,
      full_name: "Autre Nom",
      left_on: "2027-01-31",
      status: "independent" as const,
      account: null,
    };
    expect(movedForm(form, form, seen, next)).toEqual(formFromFile(next));
  });

  it("keeps what was typed, and what the lost save held even when typed back", () => {
    const lost = { ...form, job: "Livreur" };
    const next = { ...seen, job: "Livreur", left_on: "2027-01-31" };
    const spaces = { ...form, name: `${form.name} `, job: "Agent " };
    expect(movedForm(spaces, spaces, seen, { ...next, full_name: "Autre Nom" })).toMatchObject({
      name: "Autre Nom",
      job: "Livreur",
    });
    const moved = movedForm({ ...form, name: "Nom Tapé" }, lost, seen, next);
    expect(fileChange(next, moved)).toEqual({ body: { full_name: "Nom Tapé", job: "Agent" } });
  });
});

describe("GES-06 the leave form and its states", () => {
  const form = {
    person: ID,
    kind: "paid" as const,
    firstDay: "2026-12-28",
    lastDay: "2026-12-30",
    note: " ",
  };
  it("sends the days, and refuses a period backwards or longer than 366 days", () => {
    expect(leaveBody(form)).toEqual({
      body: {
        staff_file_id: ID,
        kind: "paid",
        first_day: "2026-12-28",
        last_day: "2026-12-30",
        note: null,
      },
    });
    expect(leaveBody({ ...form, lastDay: "2026-12-27" })).toEqual({
      errors: { last_day: "leaveBackwards" },
    });
    expect(leaveBody({ ...form, firstDay: "2026-01-01", lastDay: "2027-01-02" })).toEqual({
      errors: { last_day: "leaveTooLong" },
    });
  });
  it("offers three moves on a request, one on an accepted leave, none on a final one", () => {
    expect(leaveMoves("requested")).toEqual(["approved", "refused", "canceled"]);
    expect(leaveMoves("approved")).toEqual(["canceled"]);
    expect(leaveMoves("refused")).toEqual([]);
    expect(leaveMoves("canceled")).toEqual([]);
  });
});

describe("GES-06 the clocking forms: Tunis time, sent in UTC", () => {
  const form = { person: ID, day: "2026-12-23", start: "22:00", endDay: "", end: "" };
  it("is still at work without an end, and a night shift ends the next day", () => {
    expect(shiftBody(form)).toEqual({
      body: { staff_file_id: ID, started_at: "2026-12-23T21:00:00Z", ended_at: null },
    });
    expect(shiftBody({ ...form, endDay: "2026-12-24", end: "06:00" })).toEqual({
      body: {
        staff_file_id: ID,
        started_at: "2026-12-23T21:00:00Z",
        ended_at: "2026-12-24T05:00:00Z",
      },
    });
  });
  it("refuses an end not after the start, and an end day without a time", () => {
    expect(shiftBody({ ...form, end: "06:00" })).toEqual({ errors: { ended_at: "endNotAfter" } });
    expect(shiftBody({ ...form, endDay: "2026-12-24" })).toEqual({
      errors: { ended_at: "timeMissing" },
    });
    expect(shiftEnd("2026-12-23T21:00:00Z", "", "06:00")).toEqual({
      errors: { end_day: "dateMissing" },
    });
  });
});

describe("GES-06 the refusals of the contract, under their fields", () => {
  const refused = (status: number, name: string, reason: string) =>
    staffRefusal(status, { error: { fields: [{ name, reason }] } });
  it.each([
    [409, "full_name", "sameFile", "sameFile"],
    [422, "account_id", "accountNotFound", "accountNotFound"],
    [409, "account_id", "accountHasFile", "accountHasFile"],
    [409, "hired_on", "entriesOutside", "entriesOutside"],
    [409, "left_on", "entriesOutside", "entriesOutside"],
    [422, "staff_file_id", "staffNotFound", "staffNotFound"],
    [422, "first_day", "outsideEmployment", "beforeHired"],
    [422, "last_day", "outsideEmployment", "afterLeft"],
    [409, "first_day", "leaveOverlap", "leaveOverlap"],
    [409, "status", "alreadyDecided", "alreadyDecided"],
    [422, "started_at", "future", "future"],
    [422, "ended_at", "future", "future"],
    [422, "started_at", "outsideEmployment", "shiftOutside"],
    [422, "ended_at", "tooLong", "shiftTooLong"],
    [409, "started_at", "shiftOverlap", "shiftOverlap"],
    [409, "ended_at", "shiftOverlap", "shiftOverlap"],
    [409, "ended_at", "alreadyEnded", "alreadyEnded"],
    [400, "last_day", "invalid", "leaveBackwards"],
    [400, "left_on", "invalid", "leftBeforeHired"],
    [400, "ended_at", "invalid", "endNotAfter"],
  ])("%i %s %s", (status, name, reason, error) => {
    expect(refused(status, name, reason)).toEqual({
      status: "refused",
      errors: { [name]: error },
      form: false,
    });
  });
  it("says the whole form for what it does not know, and tells busy, gone and unsure apart", () => {
    expect(refused(422, "other", "x")).toEqual({ status: "refused", errors: {}, form: true });
    expect(refused(409, "request", "busy")).toEqual({ status: "busy" });
    expect(staffRefusal(404, {})).toEqual({ status: "notFound" });
    expect(staffRefusal(504, {})).toEqual({ status: "unsure" });
    expect(staffRefusal(403, {})).toEqual({ status: "forbidden" });
  });
});
