import { describe, expect, it } from "vitest";
import {
  assertNoMetricsOnManager,
  buildDateCondition,
  numericId,
  queryRequestsMetrics,
  sanitizeReadOnlyGaql,
} from "../src/google-ads/gaql";

describe("sanitizeReadOnlyGaql", () => {
  it("appends a default LIMIT when the query has none", () => {
    expect(sanitizeReadOnlyGaql("SELECT campaign.id FROM campaign", { defaultLimit: 500 })).toBe(
      "SELECT campaign.id FROM campaign LIMIT 500"
    );
  });

  it("keeps a limit that is within the cap", () => {
    expect(sanitizeReadOnlyGaql("SELECT campaign.id FROM campaign LIMIT 25")).toBe(
      "SELECT campaign.id FROM campaign LIMIT 25"
    );
  });

  it("caps an oversized limit", () => {
    expect(sanitizeReadOnlyGaql("SELECT campaign.id FROM campaign LIMIT 999999", { maxLimit: 10000 })).toBe(
      "SELECT campaign.id FROM campaign LIMIT 10000"
    );
  });

  it("rejects anything that is not a SELECT", () => {
    expect(() => sanitizeReadOnlyGaql("UPDATE campaign SET x = 1")).toThrow(/SELECT/i);
    expect(() => sanitizeReadOnlyGaql("   ")).toThrow();
  });

  it("rejects stacked statements", () => {
    expect(() => sanitizeReadOnlyGaql("SELECT campaign.id FROM campaign; DROP TABLE x")).toThrow(/single statement/i);
  });

  it("rejects write keywords hidden behind comments", () => {
    expect(() =>
      sanitizeReadOnlyGaql("SELECT campaign.id FROM campaign /* */ WHERE delete campaign")
    ).toThrow(/not permitted/i);
    expect(() => sanitizeReadOnlyGaql("SELECT campaign.id FROM campaign -- \n WHERE mutate")).toThrow(
      /not permitted/i
    );
  });

  it("does not mistake field names containing a verb for a write", () => {
    const query = "SELECT campaign.id, change_event.change_date_time FROM change_event WHERE campaign.id = 1";
    expect(() => sanitizeReadOnlyGaql(query)).not.toThrow();
  });

  it("requires a FROM clause", () => {
    expect(() => sanitizeReadOnlyGaql("SELECT 1")).toThrow(/FROM/i);
  });
});

describe("metrics guard", () => {
  it("detects metrics selections", () => {
    expect(queryRequestsMetrics("SELECT metrics.clicks FROM campaign")).toBe(true);
    expect(queryRequestsMetrics("SELECT campaign.id FROM campaign")).toBe(false);
  });

  it("blocks metrics on a manager account", () => {
    expect(() => assertNoMetricsOnManager("SELECT metrics.clicks FROM campaign", false)).toThrow(
      /manager/i
    );
    expect(() => assertNoMetricsOnManager("SELECT metrics.clicks FROM campaign", true)).not.toThrow();
    expect(() => assertNoMetricsOnManager("SELECT customer.id FROM customer", false)).not.toThrow();
  });
});

describe("buildDateCondition", () => {
  it("defaults to the last 30 days", () => {
    expect(buildDateCondition({})).toBe("segments.date DURING LAST_30_DAYS");
  });

  it("accepts a predefined range", () => {
    expect(buildDateCondition({ date_range: "last_7_days" })).toBe("segments.date DURING LAST_7_DAYS");
  });

  it("rejects an unknown range", () => {
    expect(() => buildDateCondition({ date_range: "SINCE_FOREVER" })).toThrow();
  });

  it("builds an explicit range", () => {
    expect(buildDateCondition({ start_date: "2026-01-01", end_date: "2026-01-31" })).toBe(
      "segments.date BETWEEN '2026-01-01' AND '2026-01-31'"
    );
  });

  it("requires both ends and a sane order", () => {
    expect(() => buildDateCondition({ start_date: "2026-01-01" })).toThrow(/together/i);
    expect(() => buildDateCondition({ start_date: "01/01/2026", end_date: "2026-01-31" })).toThrow(/YYYY-MM-DD/);
    expect(() => buildDateCondition({ start_date: "2026-02-01", end_date: "2026-01-31" })).toThrow(/after/i);
  });
});

describe("numericId", () => {
  it("keeps digits only", () => {
    expect(numericId("123-456", "campaign_id")).toBe("123456");
  });

  it("rejects an injection attempt", () => {
    expect(() => numericId("1 OR 1=1", "campaign_id")).not.toThrow(); // digits survive
    expect(numericId("1 OR 1=1", "campaign_id")).toBe("111");
    expect(() => numericId("'; DROP", "campaign_id")).toThrow();
  });
});
