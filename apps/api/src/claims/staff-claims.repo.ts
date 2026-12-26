import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import { attachmentErrorOf, type TicketAttachment } from "./attachments.service.ts";
import { judged, uuids } from "./claims.repo.ts";
import { isDbFault } from "./db-fault.ts";
import type { Report } from "./finding.ts";
import type {
  QueueRow,
  StaffClaimsPort,
  StaffViewRow,
  TicketAssignee,
  TicketQueuePage,
  TicketTemplate,
  TicketTemplateCreate,
  TicketTemplateUpdate,
  TicketUpdate,
} from "./staff-claims.service.ts";

/** The refusals of 0088 and 0199 by their hint: the code, the field and the reason of the contract. */
const REFUSALS: Record<string, [ApiError["code"], string, string?]> = {
  archived: ["STATE_CONFLICT", "status"],
  assigneeInvalid: ["RULE_REFUSED", "assignee_id"],
  contactCategory: ["RULE_REFUSED", "category"],
  titleTaken: ["RULE_REFUSED", "title"],
  foundAlreadyStated: ["RULE_REFUSED", "found_on", "alreadyStated"],
  foundOnRequired: ["VALIDATION_FAILED", "found_on", "required"],
};

export const staffClaimErrorOf = (error: unknown): ApiError | undefined => {
  const hint = pgHint(error);
  const refusal = pgCode(error) === "55000" && hint ? REFUSALS[hint] : undefined;
  if (refusal) return new ApiError(refusal[0], [{ name: refusal[1], reason: refusal[2] ?? hint! }]);
  return attachmentErrorOf(error) ?? (isDbFault(error) ? undefined : definerErrorOf(error));
};

/** BO-12: every read and write is a definer of 0088, which checks the STORED role of the caller (RV-19). */
export class StaffClaimsRepo implements StaffClaimsPort {
  constructor(private readonly db: Db) {}

  private async row(actor: Actor, query: SQL): Promise<Record<string, unknown>> {
    try {
      return await this.db.withActor(actor, async (tx) => (await tx.execute(query)).rows[0]!);
    } catch (error) {
      throw staffClaimErrorOf(error) ?? error;
    }
  }

  private async out<T>(actor: Actor, query: SQL): Promise<T> {
    return (await this.row(actor, query)).out as T;
  }

  queue(actor: Actor, q: Parameters<StaffClaimsPort["queue"]>[1], at: Date) {
    // A NUL cannot be a text parameter; no category holds one, so it is the unknown category (an empty page).
    const category = q.category?.includes("\0") ? "" : (q.category ?? null);
    return this.out<{ items: QueueRow[]; counts: TicketQueuePage["counts"] }>(
      actor,
      sql`select core.claim_queue(${q.view}, ${category}, ${q.priority ?? null}, ${q.dueBefore.toISOString()}::timestamptz,
                                  ${q.after && JSON.stringify(q.after)}::jsonb, ${q.limit}, ${at.toISOString()}::timestamptz,
                                  ${q.customer_record_id ?? null}::uuid) as out`,
    );
  }

  view(actor: Actor, ref: string, at: Date) {
    return this.out<StaffViewRow>(
      actor,
      sql`select core.claim_staff_view(${ref}, ${at.toISOString()}::timestamptz)
                 || jsonb_build_object('credit', gestion.claim_credit(${ref})) as out`,
    );
  }

  assignees(actor: Actor) {
    return this.out<TicketAssignee[]>(actor, sql`select core.claim_assignees() as out`);
  }

  async create(
    actor: Actor,
    v: { orderCode: string; category: string; body: string; files: string[] },
    at: Date,
    report?: Report,
  ) {
    try {
      const ref = await this.db.withActor(actor, async (tx) => {
        const stated = await judged(tx, v.orderCode, report);
        const { rows } = await tx.execute(
          sql`select core.create_claim_staff(${v.orderCode}, ${v.category}, ${v.body}, ${at.toISOString()}::timestamptz,
                                             ${uuids(v.files)}, ${stated.foundOn}::date, ${stated.foundTime}::time,
                                             ${stated.lateReason}) as ref`,
        );
        return (rows[0] as { ref: string }).ref;
      });
      return { outcome: "created" as const, ref };
    } catch (error) {
      const known = staffClaimErrorOf(error);
      if (known?.code === "NOT_FOUND") return { outcome: "orderNotFound" as const };
      throw known ?? error;
    }
  }

  async reply(
    actor: Actor,
    ref: string,
    v: { body: string; internal: boolean; awaitsClient: boolean; files: string[] },
    at: Date,
  ) {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = (
          await tx.execute(
            sql`select o_outcome, o_message, o_created_at
                  from core.reply_claim_staff(${ref}, ${v.body}, ${v.internal}, ${v.awaitsClient},
                                              ${at.toISOString()}::timestamptz, ${uuids(v.files)})`,
          )
        ).rows[0] as Record<string, unknown>;
        if (r.o_outcome !== "replied")
          return { outcome: r.o_outcome as "resolved" | "archived" | "noClientChannel" };
        // The names and sizes as the claim's view gives them, in the same transaction.
        let attachments: TicketAttachment[] = [];
        if (v.files.length) {
          const view = (
            await tx.execute(
              sql`select core.claim_staff_view(${ref}, ${at.toISOString()}::timestamptz) as out`,
            )
          ).rows[0] as { out: StaffViewRow };
          attachments = view.out.messages.find((m) => m.id === r.o_message)!.attachments;
        }
        return {
          outcome: "replied" as const,
          id: r.o_message as string,
          createdAt: new Date(r.o_created_at as string),
          attachments,
        };
      });
    } catch (error) {
      throw staffClaimErrorOf(error) ?? error;
    }
  }

  async update(
    actor: Actor,
    ref: string,
    changes: TicketUpdate,
    at: Date,
    report?: (reportedAt: Date) => Report,
  ) {
    try {
      return await this.db.withActor(actor, async (tx) => {
        let sent = changes;
        let refusal: ApiError | undefined;
        if (report) {
          const { out: claim } = (
            await tx.execute(
              sql`select core.claim_staff_view(${ref}, ${at.toISOString()}::timestamptz) as out`,
            )
          ).rows[0] as { out: StaffViewRow };
          // The definer refuses a contact request, and any other finding than the stored one.
          if (claim.category !== "contact" && claim.found_on === null) {
            try {
              const stated = await judged(
                tx,
                claim.order!.code,
                report(new Date(claim.created_at)),
              );
              sent = { ...changes, late_reason: stated.lateReason ?? undefined };
            } catch (error) {
              // Who may not act hears that first, from the definer.
              if (claim.can_act || !(error instanceof ApiError)) throw error;
              refusal = error;
            }
          }
        }
        const { rows } = await tx.execute(
          sql`select core.update_claim_staff(${ref}, ${JSON.stringify(sent)}::jsonb, ${at.toISOString()}::timestamptz)
                     || jsonb_build_object('credit', gestion.claim_credit(${ref})) as out`,
        );
        if (refusal) throw refusal;
        return (rows[0] as { out: StaffViewRow }).out;
      });
    } catch (error) {
      throw staffClaimErrorOf(error) ?? error;
    }
  }

  templates(actor: Actor) {
    return this.out<TicketTemplate[]>(actor, sql`select core.ticket_templates() as out`);
  }

  createTemplate(actor: Actor, v: TicketTemplateCreate, at: Date) {
    return this.out<TicketTemplate>(
      actor,
      sql`select core.create_ticket_template(${v.title}, ${v.body_fr}, ${v.body_ar ?? null}, ${v.body_en ?? null},
                                             ${at.toISOString()}::timestamptz) as out`,
    );
  }

  updateTemplate(actor: Actor, id: string, changes: TicketTemplateUpdate, at: Date) {
    return this.out<TicketTemplate>(
      actor,
      sql`select core.update_ticket_template(${id}::uuid, ${JSON.stringify(changes)}::jsonb, ${at.toISOString()}::timestamptz) as out`,
    );
  }
}
