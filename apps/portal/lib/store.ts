import { Pool } from "pg";

import type { MemberSnapshot } from "./pilot";

export type RosterEntry = { member: string; active_key: boolean };

let connection: Pool | undefined;

function pool() {
  if (!connection) {
    const connectionString = process.env.TABEHODAI_DATABASE_URL;
    if (!connectionString) throw new Error("Missing portal database configuration");

    connection = new Pool({
      connectionString,
      application_name: "tabehodai-portal",
      max: 4,
      connectionTimeoutMillis: 2500,
      statement_timeout: 2500,
      query_timeout: 3000,
    });
    // Idle connections can drop during a database restart.
    connection.on("error", () => {});
  }
  return connection;
}

export async function memberSnapshot(keyHash: string) {
  const { rows } = await pool().query<{ snapshot: MemberSnapshot | null }>(
    "SELECT tabehodai_portal.member_snapshot($1::text) AS snapshot",
    [keyHash],
  );
  return rows[0]?.snapshot ?? null;
}

export async function pilotRoster() {
  const { rows } = await pool().query<RosterEntry>(
    "SELECT member, active_key FROM tabehodai_portal.pilot_roster()",
  );
  return rows;
}
