import { Pool, type PoolClient } from "pg";

import { openCredential } from "../../../control/cohorts/credentials.mjs";
import { publicApiBase } from "./gateway";
import { credentialKey } from "./cohort-session";
import type { Claim } from "./cohort-pilot";

let pool: Pool | undefined;

function database() {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.TABEHODAI_COHORT_DATABASE_URL,
      application_name: "tabehodai-cohort-portal",
      max: 5,
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
      query_timeout: 6000,
      idle_in_transaction_session_timeout: 5000,
    });
    // Idle connections can drop during a database restart.
    pool.on("error", () => {});
  }
  return pool;
}

export async function cohortQuery<T>(call: string, values: unknown[] = [], client?: PoolClient): Promise<T> {
  const result = await (client ?? database()).query<{ value: T }>("SELECT tabehodai_cohort." + call + " AS value", values);
  return result.rows[0].value;
}

export async function memberStatus<T>(receipt: string) {
  const { rows } = await database().query<{ value: T; checkedAt: Date }>(
    'SELECT tabehodai_cohort.member_status($1::text) AS value, statement_timestamp() AS "checkedAt"',
    [receipt],
  );
  return rows[0];
}

export async function redeemClaim(claimHash: string): Promise<Claim | null> {
  const apiBase = publicApiBase();
  const wrappingKey = credentialKey();
  const client = await database().connect();

  let discard = false;
  try {
    await client.query("BEGIN");
    const envelope = await cohortQuery<{
      cohortId: string;
      memberId: string;
      credential: string;
      model: string;
    } | null>("redeem_claim($1::text)", [claimHash], client);
    const result = envelope && { apiBase, model: envelope.model, key: openCredential(wrappingKey, envelope) };
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
