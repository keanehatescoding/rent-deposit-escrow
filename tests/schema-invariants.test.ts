import { describe, expect, it } from "vitest";
import { getTableConfig } from "drizzle-orm/pg-core";
import {
  deposits,
  depositStatusEnum,
  disputeStatusEnum,
  partyEnum,
  payouts,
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
});
