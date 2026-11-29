import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import * as schema from "./schema";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

const globalForDb = globalThis as unknown as { pool?: Pool };

export function getPool(): Pool {
  if (!globalForDb.pool) {
    globalForDb.pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        max: 10,
        // A database that accepts TCP but stalls in startup/auth would otherwise
        // hold a pool slot forever; repeated health probes can then exhaust it.
        connectionTimeoutMillis: 5_000,
      });
    // Idle clients can emit errors (e.g. Postgres restarting). Without a
    // listener node-postgres rethrows as an unhandled 'error' event and the
    // process can crash, so log and let the pool evict the dead client.
    globalForDb.pool.on("error", (err) => {
      console.error("Idle Postgres client error", err);
    });
  }
  return globalForDb.pool;
}

export const pool = getPool();
export const pgDb = drizzle({ client: pool, schema });
export const db: Db = pgDb;
export { schema };
