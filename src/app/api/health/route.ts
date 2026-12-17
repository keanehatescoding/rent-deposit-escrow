import type { PoolClient } from "pg";
import { pool } from "@/db";

// The platform's health check (`.railway/railway.ts` -> healthcheck) calls this.
// It asks Postgres as well, so a bad or unreachable DATABASE_URL fails the
// deploy rather than going live and then 500ing on every request.
export const dynamic = "force-dynamic";

const DEADLINE_MS = 5_000;

// statement_timeout bounds server-side execution, but the client can still
// wait forever for response packets. Bound each await independently.
function withDeadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("health probe timed out")), DEADLINE_MS);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function GET() {
  let client: PoolClient | undefined;
  // Only destroy the client when something went wrong (or timed out); on the
  // success path it is safe to return it to the pool for reuse.
  let destroyClient = false;
  try {
    const pendingConnect = pool.connect();
    client = await withDeadline(pendingConnect).catch((err) => {
      // Bound the wait for a pool slot / TCP setup too. If the deadline wins,
      // discard the client if it arrives late so we don't leak a pool slot.
      void pendingConnect.then((late) => late.release(true)).catch(() => {});
      throw err;
    });
    // connectionTimeoutMillis covers connection setup, but the pool-slot wait
    // is bounded above by withDeadline. Bound server-side execution for THIS
    // probe only: SET LOCAL applies to the current transaction and is reverted
    // automatically on COMMIT/ROLLBACK, so the session returns to the shared
    // pool with its original statement_timeout instead of a 5s limit persisting
    // for the next caller.
    await withDeadline(client.query("BEGIN"));
    await withDeadline(client.query("SET LOCAL statement_timeout = 5000"));
    await withDeadline(client.query("select 1"));
    await withDeadline(client.query("COMMIT"));
    return Response.json({ ok: true });
  } catch (err) {
    destroyClient = true;
    // Leave no open transaction; destroyClient=true also drops this session
    // rather than returning a possibly-poisoned session to the pool.
    try {
      // Bound the rollback too: if ROLLBACK gets no response, don't let
      // this await pin the request and the pool slot. withDeadline
      // rejects after DEADLINE_MS; cleanup catch + finally still run.
      if (client) {
        await withDeadline(client.query("ROLLBACK"));
      }
    } catch {
      // ignore: client is being discarded anyway
    }
    // Log the cause but keep the response minimal: the platform only needs to
    // know whether the database answered.
    console.error("Health check failed: the database didn't answer", err);
    return Response.json({ ok: false }, { status: 503 });
  } finally {
    // A timed-out query may still be in flight on the server. Discard this
    // client rather than returning a possibly-stalled session to the pool.
    client?.release(destroyClient);
  }
}
