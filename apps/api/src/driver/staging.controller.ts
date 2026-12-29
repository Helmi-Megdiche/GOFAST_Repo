import { Controller, Get, HttpCode, Inject } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { Operation } from "../http/operation.ts";

/**
 * GH-205 S1 (Helmi, 15 Dec): the API tells its own staging switch, `fastgo.staging_enrol`, so a staging tool (driver:sim) can refuse
 * a non-staging API before it sends a PIN. The same catalog read as the enrolment definers (0022): the database level
 * (`setrole = 0`) of this database, never a session or per-role setting, so a `SET` cannot turn it on. Any login may read the catalog.
 */
export class StagingService {
  constructor(private readonly db: Db) {}

  async enrolOn(): Promise<boolean> {
    const row = await this.db.withNoActor(
      async (tx) =>
        (
          await tx.execute(
            sql`select exists (select 1 from pg_catalog.pg_db_role_setting s join pg_catalog.pg_database d on d.oid = s.setdatabase
                                where d.datname = current_database() and s.setrole = 0 and 'fastgo.staging_enrol=on' = any (s.setconfig)) as on`,
          )
        ).rows[0] as { on?: unknown } | undefined,
    );
    return row?.on === true;
  }
}

/**
 * GH-736: the switch belongs to staging only, so a production API does not start on a database that has it on. A database that cannot
 * be read stops the start too (compose starts the api again).
 */
export async function refuseStagingSwitch(
  nodeEnv: "development" | "test" | "production",
  staging: Pick<StagingService, "enrolOn">,
): Promise<void> {
  if (nodeEnv !== "production") return;
  if (await staging.enrolOn()) {
    throw new Error(
      "Refused to start: the database setting fastgo.staging_enrol is on, which belongs to staging only (GH-205)",
    );
  }
}

@Controller("v1")
export class StagingController {
  constructor(@Inject(StagingService) private readonly staging: StagingService) {}

  @Get("staging")
  @HttpCode(200)
  @Operation("getStaging")
  async get(): Promise<{ staging_enrol: boolean }> {
    return { staging_enrol: await this.staging.enrolOn() };
  }
}
