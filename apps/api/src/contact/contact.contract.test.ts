import {
  CLAIM_MESSAGE_MAX_CHARS,
  CONTACT_EMAIL_MAX_CHARS,
  CONTACT_NAME_MAX_CHARS,
} from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import { loadOperations } from "../http/spec.ts";

// GH-27: packages/contract does not depend on packages/domain, so the caps the contract repeats are compared here with the guard's own
// validator (RV-07, one value). The database CHECKs (0032) are compared in src/int/contact-db.int.test.ts.
describe("GH-27: the contact form's contract repeats the domain's caps", () => {
  const op = loadOperations().get("createContactRequest")!;
  const base = {
    type: "question",
    name: "A",
    phone: "+21620111222",
    email: "a@b.tn",
    message: "m",
    altcha: "x",
  };
  const ok = (over: Record<string, string>) => op.body!({ ...base, ...over });

  it("is multipart, with `file` as the one file part", () => {
    expect(op.multipart?.fileFields).toEqual(new Set(["file"]));
    expect([...(op.multipart?.textFields ?? [])].sort()).toEqual(
      ["altcha", "email", "locale", "message", "name", "phone", "tracking_code", "type"].sort(),
    );
  });

  it("name: CONTACT_NAME_MAX_CHARS code points pass, one more is refused", () => {
    expect([
      ok({ name: "😀".repeat(CONTACT_NAME_MAX_CHARS) }),
      ok({ name: "😀".repeat(CONTACT_NAME_MAX_CHARS + 1) }),
    ]).toEqual([true, false]);
  });

  it("message: CLAIM_MESSAGE_MAX_CHARS code points pass, one more is refused", () => {
    expect([
      ok({ message: "😀".repeat(CLAIM_MESSAGE_MAX_CHARS) }),
      ok({ message: "😀".repeat(CLAIM_MESSAGE_MAX_CHARS + 1) }),
    ]).toEqual([true, false]);
  });

  it("email: CONTACT_EMAIL_MAX_CHARS characters pass, one more is refused", () => {
    const at = (n: number) =>
      `${"a".repeat(60)}@${`${"b".repeat(60)}.`.repeat(3)}${"c".repeat(n - 60 - 1 - 183)}`;
    expect(at(CONTACT_EMAIL_MAX_CHARS)).toHaveLength(CONTACT_EMAIL_MAX_CHARS);
    expect([
      ok({ email: at(CONTACT_EMAIL_MAX_CHARS) }),
      ok({ email: at(CONTACT_EMAIL_MAX_CHARS + 1) }),
    ]).toEqual([true, false]);
  });

  it("a tracking code of any form passes the guard (the domain validator answers 422 later)", () => {
    expect(ok({ tracking_code: "not a code" })).toBe(true);
    expect(ok({ tracking_code: "" })).toBe(true);
  });
});
