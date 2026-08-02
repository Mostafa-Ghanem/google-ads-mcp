import { describe, expect, it } from "vitest";
import { PMAX_LIMITS, listingCaseValue, validatePmaxAssets } from "../src/mcp/tools/pmax";
import { describeMutateOperations, validateRawMutateOperations } from "../src/mcp/tools/advanced";
import { buildCustomAudienceMembers } from "../src/mcp/tools/audiences";
import { MAX_IMAGE_BYTES, assertImageSize } from "../src/mcp/tools/assets";
import { EXTENSION_TEXT_LIMITS, SNIPPET_HEADERS } from "../src/mcp/tools/extensions";
import { ISSUE_MONTHS } from "../src/mcp/tools/billing";
import { extractMutateOperationResourceNames, tempResourceNamer } from "../src/google-ads/mutate";
import { GAQL_DOCS, searchDocs } from "../src/google-ads/api-docs";

/* -------------------------------------------------------------------------- */
/* Performance Max                                                             */
/* -------------------------------------------------------------------------- */

const validPmax = {
  headlines: ["One", "Two", "Three"],
  longHeadlines: ["A long headline that sells the offer"],
  descriptions: ["Short description", "A slightly longer description for the second slot"],
  businessName: "Grenada Studio",
  logoAssetIds: ["1"],
  marketingImageAssetIds: ["2"],
  squareMarketingImageAssetIds: ["3"],
};

describe("Performance Max asset validation", () => {
  it("accepts a complete asset set", () => {
    expect(() => validatePmaxAssets(validPmax)).not.toThrow();
  });

  it("enforces the headline counts and length", () => {
    expect(() => validatePmaxAssets({ ...validPmax, headlines: ["One", "Two"] })).toThrow(/between 3 and 15/);
    expect(() =>
      validatePmaxAssets({ ...validPmax, headlines: ["One", "Two", "x".repeat(PMAX_LIMITS.headlineChars + 1)] })
    ).toThrow(/30 characters/);
  });

  it("requires at least one short description", () => {
    const longOnly = ["x".repeat(70), "y".repeat(80)];
    expect(() => validatePmaxAssets({ ...validPmax, descriptions: longOnly })).toThrow(/60 characters or fewer/);
  });

  it("rejects a description over 90 characters", () => {
    expect(() =>
      validatePmaxAssets({ ...validPmax, descriptions: ["Short one", "z".repeat(91)] })
    ).toThrow(/90 characters/);
  });

  it("caps the business name at 25 characters", () => {
    expect(() => validatePmaxAssets({ ...validPmax, businessName: "x".repeat(26) })).toThrow(/25 characters/);
    expect(() => validatePmaxAssets({ ...validPmax, businessName: "" })).toThrow();
  });

  it("requires every mandatory image slot", () => {
    expect(() => validatePmaxAssets({ ...validPmax, logoAssetIds: [] })).toThrow(/logo/i);
    expect(() => validatePmaxAssets({ ...validPmax, marketingImageAssetIds: [] })).toThrow(/1\.91:1/);
    expect(() => validatePmaxAssets({ ...validPmax, squareMarketingImageAssetIds: [] })).toThrow(/square/i);
  });
});

describe("shopping listing groups", () => {
  it("builds a value branch per dimension", () => {
    expect(listingCaseValue("PRODUCT_BRAND", "Nike")).toEqual({ productBrand: { value: "Nike" } });
    expect(listingCaseValue("PRODUCT_TYPE_L1", "Shoes")).toEqual({ productType: { level: "LEVEL1", value: "Shoes" } });
    expect(listingCaseValue("PRODUCT_ITEM_ID", "SKU-1")).toEqual({ productItemId: { value: "SKU-1" } });
    expect(listingCaseValue("PRODUCT_CONDITION", "new")).toEqual({ productCondition: { condition: "NEW" } });
    expect(listingCaseValue("PRODUCT_CUSTOM_ATTRIBUTE_0", "gold")).toEqual({
      productCustomAttribute: { index: "INDEX0", value: "gold" },
    });
  });

  it("builds the catch-all branch with no value", () => {
    expect(listingCaseValue("PRODUCT_BRAND", null)).toEqual({ productBrand: {} });
    expect(listingCaseValue("PRODUCT_TYPE_L1", null)).toEqual({ productType: { level: "LEVEL1" } });
    expect(listingCaseValue("PRODUCT_CUSTOM_ATTRIBUTE_0", null)).toEqual({
      productCustomAttribute: { index: "INDEX0" },
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Raw mutate                                                                  */
/* -------------------------------------------------------------------------- */

describe("raw mutate validation", () => {
  const pause = {
    campaignOperation: {
      update: { resourceName: "customers/1/campaigns/2", status: "PAUSED" },
      updateMask: "status",
    },
  };

  it("accepts a well-formed operation", () => {
    expect(validateRawMutateOperations([pause])).toHaveLength(1);
  });

  it("rejects an empty or non-array payload", () => {
    expect(() => validateRawMutateOperations([])).toThrow(/non-empty/);
    expect(() => validateRawMutateOperations({} as unknown)).toThrow(/non-empty/);
  });

  it("caps the batch size", () => {
    expect(() => validateRawMutateOperations(Array.from({ length: 51 }, () => pause))).toThrow(/at most 50/i);
  });

  it("requires exactly one <resource>Operation key", () => {
    expect(() => validateRawMutateOperations([{}])).toThrow(/exactly one/);
    expect(() => validateRawMutateOperations([{ campaignOperation: {}, adOperation: {} }])).toThrow(/exactly one/);
    expect(() => validateRawMutateOperations([{ campaign: { create: {} } }])).toThrow(/not a valid mutate/);
    expect(() => validateRawMutateOperations([{ CampaignOperation: { create: {} } }])).toThrow(/not a valid mutate/);
  });

  it("accepts operation names it has never seen, so new API resources keep working", () => {
    // The shape is validated, not an allowlist: Google rejects a genuinely
    // unknown resource, and a hardcoded list would go stale every release.
    expect(() =>
      validateRawMutateOperations([{ someFutureResourceOperation: { create: { name: "x" } } }])
    ).not.toThrow();
  });

  it("requires create, update or remove", () => {
    expect(() => validateRawMutateOperations([{ campaignOperation: { rename: {} } }])).toThrow(/create, update or remove/);
  });

  it("requires an updateMask on updates", () => {
    expect(() =>
      validateRawMutateOperations([{ campaignOperation: { update: { resourceName: "customers/1/campaigns/2" } } }])
    ).toThrow(/updateMask/);
  });

  it("summarises operations without dumping the payload", () => {
    const described = describeMutateOperations([
      pause,
      { adGroupCriterionOperation: { remove: "customers/1/adGroupCriteria/2~3" } },
      { campaignBudgetOperation: { create: { name: "New budget" } } },
    ]);

    expect(described).toEqual([
      { kind: "campaign", action: "update", target: "customers/1/campaigns/2" },
      { kind: "adGroupCriterion", action: "remove", target: "customers/1/adGroupCriteria/2~3" },
      { kind: "campaignBudget", action: "create", target: "(new resource)" },
    ]);
  });
});

describe("mutate helpers", () => {
  it("extracts resource names from every per-service result key", () => {
    const payload = {
      mutateOperationResponses: [
        { campaignBudgetResult: { resourceName: "customers/1/campaignBudgets/10" } },
        { campaignResult: { resourceName: "customers/1/campaigns/20" } },
        { assetGroupAssetResult: { resourceName: "customers/1/assetGroupAssets/30~40~HEADLINE" } },
        {},
      ],
    };

    expect(extractMutateOperationResourceNames(payload)).toEqual([
      "customers/1/campaignBudgets/10",
      "customers/1/campaigns/20",
      "customers/1/assetGroupAssets/30~40~HEADLINE",
    ]);
  });

  it("hands out decreasing negative temporary ids", () => {
    const temp = tempResourceNamer("123");
    expect(temp("campaignBudgets")).toBe("customers/123/campaignBudgets/-1");
    expect(temp("campaigns")).toBe("customers/123/campaigns/-2");
    expect(temp("assetGroups")).toBe("customers/123/assetGroups/-3");
  });
});

/* -------------------------------------------------------------------------- */
/* Audiences, assets, extensions, billing                                      */
/* -------------------------------------------------------------------------- */

describe("custom audience members", () => {
  it("maps each signal kind onto its member type", () => {
    const members = buildCustomAudienceMembers({
      keywords: ["running shoes"],
      urls: ["https://example.com"],
      app_ids: ["com.example.app"],
    });

    expect(members).toEqual([
      { memberType: "KEYWORD", keyword: "running shoes" },
      { memberType: "URL", url: "https://example.com" },
      { memberType: "APP", app: "com.example.app" },
    ]);
  });

  it("requires at least one signal", () => {
    expect(() => buildCustomAudienceMembers({})).toThrow(/at least one signal/i);
  });

  it("rejects a non-http url", () => {
    expect(() => buildCustomAudienceMembers({ urls: ["ftp://example.com"] })).toThrow(/http/);
  });
});

describe("image asset limits", () => {
  it("rejects empty and oversized files", () => {
    expect(() => assertImageSize(0, "https://example.com/a.png")).toThrow(/empty/);
    expect(() => assertImageSize(MAX_IMAGE_BYTES + 1, "https://example.com/a.png")).toThrow(/under 5 MB/);
    expect(() => assertImageSize(1024, "https://example.com/a.png")).not.toThrow();
  });
});

describe("extension vocabulary", () => {
  it("keeps Google's published character limits", () => {
    expect(EXTENSION_TEXT_LIMITS).toEqual({
      sitelinkLinkText: 25,
      sitelinkDescription: 35,
      calloutText: 25,
      snippetValue: 25,
    });
  });

  it("only allows Google's structured snippet headers", () => {
    expect(SNIPPET_HEADERS).toContain("Brands");
    expect(SNIPPET_HEADERS).toContain("Service catalog");
    expect(SNIPPET_HEADERS).not.toContain("Anything");
  });
});

describe("invoice months", () => {
  it("covers all twelve months in Google's enum form", () => {
    expect(ISSUE_MONTHS).toHaveLength(12);
    expect(ISSUE_MONTHS[0]).toBe("JANUARY");
    expect(ISSUE_MONTHS[11]).toBe("DECEMBER");
  });
});

/* -------------------------------------------------------------------------- */
/* GAQL reference                                                              */
/* -------------------------------------------------------------------------- */

describe("GAQL documentation lookup", () => {
  it("finds the right resource for a plain-language question", () => {
    expect(searchDocs("which search queries wasted money")[0].resource).toBe("search_term_view");
    expect(searchDocs("who changed the budget last week")[0].resource).toBe("change_event");
    expect(searchDocs("how big are my remarketing audiences")[0].resource).toBe("user_list");
    expect(searchDocs("performance by city")[0].resource).toBe("geographic_view");
  });

  it("returns something useful for an unmatched question", () => {
    expect(searchDocs("completely unrelated question", 3).length).toBeGreaterThan(0);
  });

  it("keeps every entry internally consistent", () => {
    for (const doc of GAQL_DOCS) {
      expect(doc.resource, doc.resource).toMatch(/^[a-z_]+$/);
      expect(doc.keyFields.length, doc.resource).toBeGreaterThan(0);
      expect(doc.example.toUpperCase(), doc.resource).toContain("SELECT");
      expect(doc.example.toLowerCase(), doc.resource).toContain(`from ${doc.resource}`);
      expect(doc.keywords.length, doc.resource).toBeGreaterThan(0);
    }
  });

  it("marks structural-only resources as not supporting metrics", () => {
    const structural = ["customer_client", "ad_group_criterion", "campaign_criterion", "user_list", "asset"];
    for (const name of structural) {
      const doc = GAQL_DOCS.find((d) => d.resource === name)!;
      expect(doc.supportsMetrics, name).toBe(false);
    }
  });
});
