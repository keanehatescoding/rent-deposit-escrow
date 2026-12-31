import { beforeEach, describe, expect, it, vi } from "vitest";

const query = vi.fn();
const release = vi.fn();
const connect = vi.fn(async () => ({ query, release }));

vi.mock("@/db", () => ({ pool: { connect } }));

const { GET } = await import("../src/app/api/health/route");

function sqlStatements(): string[] {
  return query.mock.calls.map((c) =>
    String(c[0]).replace(/\s+/g, " ").trim().toLowerCase(),
  );
}

beforeEach(() => {
  query.mockReset();
  release.mockReset();
  connect.mockClear();
});

describe("GET /api/health", () => {
  it("bounds the probe with a transaction-local timeout and returns a clean session", async () => {
    query.mockResolvedValue({ rows: [] });

    const res = await GET();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const sqls = sqlStatements();

    // wrapped in a transaction so SET LOCAL is reverted on COMMIT/ROLLBACK
    expect(sqls).toContain("begin");
    expect(sqls).toContain("commit");
    expect(sqls).toContain("select 1");

    // transaction-local timeout, NOT session-level SET that persists on pool
    expect(sqls.some((s) => s.includes("set local statement_timeout"))).toBe(
      true,
    );
    expect(sqls.some((s) => /\bset\s+statement_timeout\b/.test(s))).toBe(false);

    // success path returns the client to the pool, not destroyed
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(false);
  });

  it("returns 503 without touching a client when the pool cannot connect", async () => {
    // The most common production failure: Postgres is unreachable, so
    // pool.connect() rejects before any client is handed back.
    connect.mockRejectedValueOnce(new Error("connection refused"));

    const res = await GET();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });

    // No client was acquired, so there is nothing to release and no query
    // (BEGIN/ROLLBACK) should have been attempted.
    expect(query).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it("returns 503 and discards a late client when pool.connect() hangs", async () => {
    let resolveLate:
      | ((v: { query: typeof query; release: typeof release }) => void)
      | undefined;
    connect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );

    vi.useFakeTimers();
    try {
      const pending = GET();
      await vi.advanceTimersByTimeAsync(6_000);
      const res = await pending;

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false });
      expect(query).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();

      // The client arrives after the deadline: discard it instead of leaking it.
      resolveLate?.({ query, release });
      await Promise.resolve();
      await Promise.resolve();
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("destroys the client on failure and rolls back", async () => {
    query.mockImplementation(async (sql: unknown) => {
      if (/select 1/i.test(String(sql))) throw new Error("boom");
      return { rows: [] };
    });

    const res = await GET();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });

    expect(sqlStatements()).toContain("rollback");

    // possibly-stalled/poisoned session is discarded, not returned to pool
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(true);
  });

  it("bounds a pending rollback so 503 + release(true) still happen", async () => {
    query.mockImplementation(async (sql: unknown) => {
      if (/select 1/i.test(String(sql))) throw new Error("boom");
      // rollback never receives a response
      if (/rollback/i.test(String(sql))) return new Promise(() => {});
      return { rows: [] };
    });

    // must not hang on ROLLBACK
    const res = await GET();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });

    expect(sqlStatements()).toContain("rollback");

    // session is discarded; request isn't pinned holding the pool slot
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(true);
  });

  it("returns 503 and discards the client when COMMIT fails", async () => {
    query.mockImplementation(async (sql: unknown) => {
      if (/^commit$/i.test(String(sql).trim())) throw new Error("commit failed");
      return { rows: [] };
    });

    const res = await GET();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });

    const sqls = sqlStatements();
    // The probe ran inside a transaction before the commit failed.
    expect(sqls).toContain("begin");
    expect(sqls).toContain("select 1");
    expect(sqls).toContain("rollback");

    // A failed commit can leave the session in a bad state; discard it.
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(true);
  });
});
