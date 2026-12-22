import type { components } from "@fastgo/contract";
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { type FileReader, FileStoreUnavailable } from "../files/file-store.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "./orders.repo.ts";

type Schemas = components["schemas"];

type ProofRow = {
  o_parcel: string;
  o_captured_at: string;
  o_code_verified: boolean;
  o_image: string | null;
  o_kind: "photo" | "signature" | null;
};

/**
 * SUI-05 (LIV-07): the sender's read of the proofs of delivery. The two definers of 0085 check the owner and keep to accepted proofs; any
 * other order or image, staff included, is "not found". The staff who handle a claim read the same rows through it (BO-12, 0091).
 */
export class OrderProofsService {
  constructor(private readonly d: { db: Db; files: FileReader }) {}

  list(actor: Actor, orderId: string): Promise<Schemas["OrderProofs"]> {
    return this.proofs(actor, sql`core.order_proofs(${orderId}::uuid)`);
  }

  listOfClaim(actor: Actor, ref: string): Promise<Schemas["OrderProofs"]> {
    return this.proofs(actor, sql`core.claim_proofs(${ref})`);
  }

  image(actor: Actor, id: string): Promise<{ bytes: Buffer; type: string }> {
    return this.file(actor, sql`core.proof_file(${id}::uuid)`);
  }

  imageOfClaim(actor: Actor, ref: string, id: string): Promise<{ bytes: Buffer; type: string }> {
    return this.file(actor, sql`core.claim_proof_file(${ref}, ${id}::uuid)`);
  }

  private async proofs(actor: Actor, from: SQL): Promise<Schemas["OrderProofs"]> {
    const rows = await this.rows<ProofRow>(
      actor,
      sql`select o_parcel, o_captured_at, o_code_verified, o_image, o_kind from ${from}`,
    );
    // One row per image, in the answer's order: the rows of a parcel follow each other.
    const items: Schemas["OrderProof"][] = [];
    for (const r of rows) {
      let item = items.at(-1);
      if (item?.parcel_id !== r.o_parcel) {
        item = {
          parcel_id: r.o_parcel,
          captured_at: new Date(r.o_captured_at).toISOString(),
          code_verified: r.o_code_verified,
          images: [],
        };
        items.push(item);
      }
      if (r.o_image && r.o_kind) item.images.push({ id: r.o_image, kind: r.o_kind });
    }
    return { items };
  }

  private async file(actor: Actor, from: SQL): Promise<{ bytes: Buffer; type: string }> {
    const [found] = await this.rows<{ o_key: string; o_mime: string }>(
      actor,
      sql`select o_key, o_mime from ${from}`,
    );
    try {
      return { bytes: await this.d.files.get(found!.o_key), type: found!.o_mime };
    } catch (error) {
      // The contract documents no 503 (only 500), as GET /v1/photos/{id}: a store outage is its standard server error.
      if (error instanceof FileStoreUnavailable) throw new ApiError("INTERNAL_ERROR");
      throw error;
    }
  }

  private async rows<T>(actor: Actor, query: SQL): Promise<T[]> {
    try {
      return (await this.d.db.withActor(actor, (tx) => tx.execute(query))).rows as T[];
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }
}
