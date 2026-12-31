import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import type { PgTable } from "drizzle-orm/pg-core";
import {
  deposits,
  depositFundings,
  depositStatusEnum,
  disputes,
  disputeStatusEnum,
  partyEnum,
  payouts,
  releaseRequests,
  tenancies,
  tenancyStatusEnum,
  transferStatusEnum,
  users,
} from "../src/db/schema";

// The schema is the source of truth for the data model (see README). These
// tests lock in the invariants that matter most for a product holding other
// people's money, so an accidental schema edit that drops one of them fails
// CI rather than silently corrupting data in production.

describe("database schema invariants", () => {
  it("exposes the documented enum values", () => {
    expect(tenancyStatusEnum.enumValues).toEqual([
      "pending_deposit",
      "active",
      "notice_given",
      "ended",
    ]);
    expect(depositStatusEnum.enumValues).toEqual([
      "awaiting_funds",
      "held",
      "release_pending",
      "released",
      "disputed",
      "forfeited",
    ]);
    expect(partyEnum.enumValues).toEqual(["tenant", "landlord"]);
    expect(disputeStatusEnum.enumValues).toEqual([
      "opened",
      "evidence_requested",
      "under_review",
      "resolved",
      "withdrawn",
    ]);
    expect(transferStatusEnum.enumValues).toEqual([
      "pending",
      "succeeded",
      "failed",
    ]);
  });

  it("allows only one deposit per tenancy via a unique index", () => {
    const { indexes } = getTableConfig(deposits);
    const tenancyIdx = indexes.find(
      (i) => i.config.name === "deposits_tenancy_idx",
    );

    expect(tenancyIdx).toBeDefined();
    expect(tenancyIdx?.config.unique).toBe(true);
    expect(tenancyIdx?.config.columns).toHaveLength(1);
    expect((tenancyIdx?.config.columns[0] as { name?: string }).name).toBe(
      "tenancy_id",
    );
  });

  it("enforces case-insensitive unique emails with an expression index", () => {
    const { indexes } = getTableConfig(users);
    const emailIdx = indexes.find(
      (i) => i.config.name === "users_email_lower_idx",
    );

    expect(emailIdx).toBeDefined();
    expect(emailIdx?.config.unique).toBe(true);
    // An expression index on lower(email) has no plain column name; a plain
    // unique index on email would let two users differ only by case. Assert the
    // expression actually applies lower() to users.email so that swapping it for
    // a bare-email expression (which would reintroduce case-sensitive
    // duplicates) fails CI.
    const expression = emailIdx?.config.columns[0] as {
      queryChunks?: Array<{ value?: unknown; name?: string; table?: unknown }>;
    };
    const chunks = expression.queryChunks ?? [];
    const rendered = chunks
      .map((c) =>
        Array.isArray(c.value)
          ? c.value.join("")
          : typeof c.name === "string"
            ? c.name
            : "",
      )
      .join("");
    expect(rendered).toContain("lower(email)");
    // The column wrapped by lower() must be users.email, not some other column.
    expect(chunks.some((c) => c.name === "email" && c.table === users)).toBe(
      true,
    );
  });

  it("cascades a tenancy delete to its deposit but restricts deleting a paid-out deposit", () => {
    const depositTenancyFk = getTableConfig(deposits).foreignKeys.find((fk) =>
      fk.reference().columns.some((c) => c.name === "tenancy_id"),
    );
    expect(depositTenancyFk?.onDelete).toBe("cascade");

    const payoutDepositFk = getTableConfig(payouts).foreignKeys.find((fk) =>
      fk.reference().columns.some((c) => c.name === "deposit_id"),
    );
    expect(payoutDepositFk?.onDelete).toBe("restrict");
  });

  it("restricts deleting a property or tenant that still has tenancies", () => {
    const fks = getTableConfig(tenancies).foreignKeys;
    const propertyFk = fks.find((fk) =>
      fk.reference().columns.some((c) => c.name === "property_id"),
    );
    const tenantFk = fks.find((fk) =>
      fk.reference().columns.some((c) => c.name === "tenant_id"),
    );

    expect(propertyFk?.onDelete).toBe("restrict");
    expect(tenantFk?.onDelete).toBe("restrict");
  });

  // There is no app layer validating rows yet, so these CHECK constraints are
  // the only thing stopping a negative deposit, payout or rent figure (or a
  // tenancy that ends before it starts) from being stored. Assert each named
  // check exists AND renders as `column >= 0`, so swapping it for a weaker
  // expression (or dropping it) fails CI.
  const dialect = new PgDialect();
  function renderedCheck(table: PgTable, name: string): string {
    const found = getTableConfig(table).checks.find((c) => c.name === name);
    expect(found, `missing check ${name}`).toBeDefined();
    const { sql, params } = dialect.sqlToQuery(found!.value);
    return `${sql} ${JSON.stringify(params)}`;
  }

  it("rejects negative money amounts on every money column", () => {
    const expectations: Array<[PgTable, string, string]> = [
      [tenancies, "tenancies_monthly_rent_kes_nonnegative", "monthly_rent_kes"],
      [tenancies, "tenancies_deposit_kes_nonnegative", "deposit_kes"],
      [deposits, "deposits_amount_kes_nonnegative", "amount_kes"],
      [deposits, "deposits_accrued_interest_kes_nonnegative", "accrued_interest_kes"],
      [depositFundings, "deposit_fundings_amount_kes_nonnegative", "amount_kes"],
      [releaseRequests, "release_requests_to_tenant_kes_nonnegative", "to_tenant_kes"],
      [releaseRequests, "release_requests_to_landlord_kes_nonnegative", "to_landlord_kes"],
      [disputes, "disputes_final_to_tenant_kes_nonnegative", "final_to_tenant_kes"],
      [disputes, "disputes_final_to_landlord_kes_nonnegative", "final_to_landlord_kes"],
      [payouts, "payouts_amount_kes_nonnegative", "amount_kes"],
    ];

    for (const [table, checkName, column] of expectations) {
      const rendered = renderedCheck(table, checkName);
      expect(rendered, checkName).toContain(`"${column}"`);
      expect(rendered, checkName).toContain(">=");
      expect(rendered, checkName).toMatch(/0/);
    }
  });

  it("rejects a negative notice period and a tenancy ending before it starts", () => {
    const notice = renderedCheck(tenancies, "tenancies_notice_days_nonnegative");
    expect(notice).toContain('"notice_days"');
    expect(notice).toContain(">=");

    const dates = renderedCheck(tenancies, "tenancies_ends_on_not_before_starts_on");
    expect(dates).toContain('"ends_on"');
    expect(dates).toContain('"starts_on"');
    expect(dates).toContain(">=");
  });

  function indexNamed(table: PgTable, name: string) {
    const found = getTableConfig(table).indexes.find((i) => i.config.name === name);
    expect(found, `missing index ${name}`).toBeDefined();
    return found!.config;
  }
  function columnNames(config: { columns: unknown[] }): Array<string | undefined> {
    return config.columns.map((c) => (c as { name?: string }).name);
  }

  // Payment providers retry callbacks. A replayed M-Pesa/bank confirmation
  // must not record the same transfer twice (double-credit in, double-pay out).
  it("makes a provider transfer reference unique per channel for fundings and payouts", () => {
    for (const [table, name] of [
      [depositFundings, "deposit_fundings_channel_external_ref_idx"],
      [payouts, "payouts_channel_external_ref_idx"],
    ] as const) {
      const idx = indexNamed(table, name);
      expect(idx.unique, name).toBe(true);
      expect(columnNames(idx), name).toEqual(["channel", "external_ref"]);
      // Unconditional: a partial index here would let some duplicates through.
      expect(idx.where, name).toBeUndefined();
    }
  });

  it("allows at most one executed release per deposit", () => {
    const idx = indexNamed(releaseRequests, "release_requests_one_executed_per_deposit_idx");
    expect(idx.unique).toBe(true);
    expect(columnNames(idx)).toEqual(["deposit_id"]);
    expect(idx.where).toBeDefined();
    const where = dialect.sqlToQuery(idx.where!).sql;
    const expected = dialect.sqlToQuery(sql`${releaseRequests.executedAt} is not null`).sql;
    expect(where).toBe(expected);
  });

  it("requires a resolved dispute to carry the final split and resolution time", () => {
    const rendered = renderedCheck(disputes, "disputes_resolved_has_final_split");
    const expected = dialect.sqlToQuery(
      sql`${disputes.status} <> 'resolved' or (${disputes.finalToTenantKes} is not null and ${disputes.finalToLandlordKes} is not null and ${disputes.resolvedAt} is not null)`,
    ).sql;
    expect(rendered).toBe(`${expected} []`);
  });
});
