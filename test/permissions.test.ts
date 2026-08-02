import { describe, expect, it } from "vitest";
import { RATE_LIMITS, TOOL_RISK, alwaysRequiresConfirmation, rateLimitBucketFor, riskFor } from "../src/mcp/permissions";
import { TOOLS, assertRiskConsistency, getTool, toolListPayload } from "../src/mcp/tools";

describe("risk classification", () => {
  it("keeps every registered tool consistent with the canonical map", () => {
    expect(() => assertRiskConsistency()).not.toThrow();
  });

  it("fails closed for an unknown tool", () => {
    expect(riskFor("some_tool_that_does_not_exist")).toBe("HIGH");
  });

  it("classifies spend-affecting operations as HIGH", () => {
    for (const name of [
      "enable_google_ads_campaign",
      "enable_google_ads_ad",
      "enable_google_ads_keyword",
      "execute_google_ads_mutate",
      "remove_google_ads_keywords",
      "remove_google_ads_extension",
      "send_google_ads_invitation",
    ]) {
      expect(TOOL_RISK[name], name).toBe("HIGH");
      expect(alwaysRequiresConfirmation(name), name).toBe(true);
    }
  });

  it("classifies pure reads as LOW", () => {
    for (const name of [
      "list_google_ads_customers",
      "get_google_ads_campaigns",
      "get_google_ads_campaign_metrics",
      "get_google_ads_search_terms_report",
      "execute_google_ads_gaql_query",
    ]) {
      expect(TOOL_RISK[name], name).toBe("LOW");
      expect(alwaysRequiresConfirmation(name), name).toBe(false);
    }
  });
});

describe("rate limit buckets", () => {
  it("matches the quotas from the build spec", () => {
    expect(RATE_LIMITS.read).toEqual({ limit: 60, windowSeconds: 60 });
    expect(RATE_LIMITS.write).toEqual({ limit: 10, windowSeconds: 60 });
    expect(RATE_LIMITS.raw_gaql).toEqual({ limit: 20, windowSeconds: 60 });
    expect(RATE_LIMITS.raw_mutate).toEqual({ limit: 2, windowSeconds: 60 });
    expect(RATE_LIMITS.account_refresh).toEqual({ limit: 3, windowSeconds: 900 });
  });

  it("routes tools into the right bucket", () => {
    expect(rateLimitBucketFor("get_google_ads_campaigns")).toBe("read");
    expect(rateLimitBucketFor("create_google_ads_campaign")).toBe("write");
    expect(rateLimitBucketFor("enable_google_ads_campaign")).toBe("write");
    expect(rateLimitBucketFor("execute_google_ads_gaql_query")).toBe("raw_gaql");
    expect(rateLimitBucketFor("execute_google_ads_mutate")).toBe("raw_mutate");
    expect(rateLimitBucketFor("refresh_google_ads_accounts")).toBe("account_refresh");
  });
});

describe("phase 1 registry", () => {
  const phaseOne = [
    "list_google_ads_customers",
    "get_google_ads_account_info",
    "get_google_ads_campaigns",
    "get_google_ads_campaign_metrics",
    "get_google_ads_ad_groups",
    "get_google_ads_ads",
    "get_google_ads_keywords",
    "get_google_ads_search_terms_report",
    "execute_google_ads_gaql_query",
    "create_google_ads_campaign",
    "create_google_ads_ad_group",
    "add_google_ads_keywords",
    "add_google_ads_negative_keywords",
    "create_google_ads_responsive_search_ad",
    "pause_google_ads_campaign",
    "enable_google_ads_campaign",
    "update_google_ads_campaign",
    "set_google_ads_geo_targeting",
    "set_google_ads_language_targeting",
  ];

  it("registers every phase 1 tool", () => {
    for (const name of phaseOne) {
      expect(getTool(name), name).toBeDefined();
    }
  });

  it("exposes read-only annotations that match the risk level", () => {
    for (const tool of toolListPayload()) {
      const definition = getTool(tool.name)!;
      expect(tool.annotations.readOnlyHint).toBe(definition.risk === "LOW");
      expect(tool.annotations.destructiveHint).toBe(definition.risk === "HIGH");
    }
  });

  it("has no duplicate tool names", () => {
    expect(new Set(TOOLS.map((t) => t.name)).size).toBe(TOOLS.length);
  });
});
