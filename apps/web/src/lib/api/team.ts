import type { components } from "@fastgo/contract";
import type { CompanyContract, CompanyProfile } from "../data/company";
import type { MerchantPort } from "../data/ports";
import { updateContract } from "../data/session";
import type { MerchantResult, PickupPoint, PickupPointInput, TeamMember } from "../data/team";
import type { createApiClient } from "./client";
import { AuthRequiredError, ServerError, asErrorBody, fieldNamesOf, traceIdOf } from "./errors";

type Client = ReturnType<typeof createApiClient>;
type ApiMember = components["schemas"]["TeamMember"];
type ApiPoint = components["schemas"]["PickupPoint"];
type ApiCompany = components["schemas"]["Company"];

/**
 * MER6: the merchant team and pickup points on the real API (/v1/me/team, /v1/me/pickup-points),
 * the company page (PRO-01: /v1/me/company, /v1/contracts) and the contract state any member reads
 * from /v1/me (R104, H5).
 * Personal data: the reads are `no-store`, nothing is kept here, and no mock row comes from this
 * file (RV-28).
 */
const NO_STORE = { cache: "no-store" } as const;

/** 401 throws; every other status the caller has no case for is a ServerError with the trace id only. */
function fail(status: number, error: unknown): never {
  if (status === 401) throw new AuthRequiredError();
  throw new ServerError(traceIdOf(error));
}

function refusal(status: number, error: unknown): MerchantResult<never> {
  const body = asErrorBody(error)?.error;
  const reasons = body?.fields?.map((field) => field.reason) ?? [];
  if (status === 400) return { status: "invalid", fields: fieldNamesOf(error) };
  if (status === 403) return { status: "forbidden" };
  if (status === 404) return { status: "notFound" };
  if (status === 409 && reasons.includes("closed")) return { status: "closed" };
  if (status === 409 && body?.code === "KEY_REUSED") return { status: "keyReused" };
  if (status === 409 && reasons.includes("lastAdmin")) return { status: "lastAdmin" };
  if (status === 429) return { status: "tooMany" };
  if (status === 422) {
    const fields = fieldNamesOf(error).filter(
      (name): name is "phone" | "email" => name === "phone" || name === "email",
    );
    if (reasons.some((reason) => reason === "phoneTaken" || reason === "emailTaken")) {
      return { status: "taken", fields };
    }
  }
  return fail(status, error);
}

const toMember = (member: ApiMember): TeamMember => ({
  accountId: member.account_id,
  name: member.name,
  phone: member.phone,
  email: member.email,
  role: member.role,
  passwordSet: member.password_set,
  joinedAt: member.joined_at,
});

const toCompany = (company: ApiCompany): CompanyProfile => ({
  legalName: company.legal_name,
  taxNumber: company.tax_number,
  billingAddress: company.billing_address,
  createdAt: company.created_at,
});

const toPoint = ({ id, label, text, landmark, pin, is_default }: ApiPoint): PickupPoint => ({
  id,
  label,
  text,
  landmark,
  pin,
  isDefault: is_default,
});

// An omitted pin stays omitted: the server then decides by the text (CMD-02).
const pointBody = ({ label, text, landmark, pin }: PickupPointInput) => ({
  label,
  text,
  landmark,
  ...(pin === undefined ? {} : { pin }),
});

export function createApiMerchant(client: Client): MerchantPort {
  const done = (ok: boolean, status: number, error: unknown): MerchantResult<null> =>
    ok ? { status: "ok", value: null } : refusal(status, error);

  /** The newest contract of the company in one state: the API lists newest first. */
  async function newest(status: "approved" | "draft") {
    const { data, error, response } = await client.GET("/v1/contracts", {
      ...NO_STORE,
      params: { query: { status: [status], limit: 1 } },
    });
    if (!response.ok || !data) fail(response.status, error);
    return data.items[0];
  }

  return {
    kind: "api",

    async getCompany() {
      const { data, error, response } = await client.GET("/v1/me/company", NO_STORE);
      if (!response.ok || !data) fail(response.status, error);
      return toCompany(data);
    },

    async updateCompany(_session, { taxNumber, billingAddress }) {
      const { data, error, response } = await client.PATCH("/v1/me/company", {
        ...NO_STORE,
        body: {
          ...(taxNumber === undefined ? {} : { tax_number: taxNumber }),
          ...(billingAddress === undefined ? {} : { billing_address: billingAddress }),
        },
      });
      if (response.ok && data) return { status: "ok", value: toCompany(data) };
      return refusal(response.status, error);
    },

    async getContract(): Promise<CompanyContract> {
      const approved = await newest("approved");
      if (approved) {
        return {
          state: "approved",
          creditLimitMillimes: approved.credit_limit_millimes,
          paymentTermsDays: approved.payment_terms_days,
          approvedAt: approved.approved_at,
        };
      }
      return { state: (await newest("draft")) ? "pending" : "none" };
    },

    // The session's copy may be older than an approval, and /v1/contracts is the admins' (H5).
    async accountAllowed() {
      const { data, error, response } = await client.GET("/v1/me", NO_STORE);
      if (!response.ok || !data) fail(response.status, error);
      updateContract({ userId: data.user_id, accountId: data.account_id }, data.contract);
      return data.contract === "validated";
    },

    async listMembers() {
      const { data, error, response } = await client.GET("/v1/me/team", NO_STORE);
      if (!response.ok || !data) fail(response.status, error);
      return data.map(toMember);
    },

    async inviteMember(_session, input, key) {
      const { data, error, response } = await client.POST("/v1/me/team", {
        ...NO_STORE,
        params: { header: { "Idempotency-Key": key } },
        body: { name: input.name, phone: input.phone, email: input.email, role: input.role },
      });
      if (response.ok && data) return { status: "ok", value: toMember(data) };
      return refusal(response.status, error);
    },

    async changeRole(_session, id, role) {
      const { data, error, response } = await client.PATCH("/v1/me/team/{account_id}", {
        ...NO_STORE,
        params: { path: { account_id: id } },
        body: { role },
      });
      if (response.ok && data) return { status: "ok", value: toMember(data) };
      return refusal(response.status, error);
    },

    async removeMember(_session, id) {
      const { error, response } = await client.DELETE("/v1/me/team/{account_id}", {
        ...NO_STORE,
        params: { path: { account_id: id } },
      });
      return done(response.ok, response.status, error);
    },

    async listPoints() {
      const { data, error, response } = await client.GET("/v1/me/pickup-points", NO_STORE);
      if (!response.ok || !data) fail(response.status, error);
      return data.map(toPoint);
    },

    async createPoint(_session, input) {
      const { data, error, response } = await client.POST("/v1/me/pickup-points", {
        ...NO_STORE,
        body: pointBody(input),
      });
      if (response.ok && data) return { status: "ok", value: toPoint(data) };
      return refusal(response.status, error);
    },

    async updatePoint(_session, id, input) {
      const { data, error, response } = await client.PATCH("/v1/me/pickup-points/{id}", {
        ...NO_STORE,
        params: { path: { id } },
        body: pointBody(input),
      });
      if (response.ok && data) return { status: "ok", value: toPoint(data) };
      return refusal(response.status, error);
    },

    async deletePoint(_session, id) {
      const { error, response } = await client.DELETE("/v1/me/pickup-points/{id}", {
        ...NO_STORE,
        params: { path: { id } },
      });
      return done(response.ok, response.status, error);
    },

    async setDefaultPoint(_session, id) {
      const { error, response } = await client.POST("/v1/me/pickup-points/{id}/default", {
        ...NO_STORE,
        params: { path: { id } },
      });
      return done(response.ok, response.status, error);
    },
  };
}
