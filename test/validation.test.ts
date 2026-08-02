import { describe, expect, it } from "vitest";
import {
  MIN_DAILY_BUDGET_MICROS,
  SEARCH_NETWORK_DEFAULTS,
  biddingStrategyPayload,
  validateDailyBudgetMicros,
} from "../src/mcp/tools/campaigns";
import { RSA_LIMITS, validatePath, validateRsaAssets } from "../src/mcp/tools/ads";
import { parseKeywordList, validateKeywordText } from "../src/mcp/tools/keywords";
import { money } from "../src/types/tool-results";

describe("daily budget validation", () => {
  it("requires an explicit budget — there is no silent default", () => {
    expect(() => validateDailyBudgetMicros(undefined)).toThrow(/required/i);
    expect(() => validateDailyBudgetMicros(null)).toThrow(/required/i);
  });

  it("rejects non-integer or sub-minimum values", () => {
    expect(() => validateDailyBudgetMicros(10.5)).toThrow(/whole number of micros/i);
    expect(() => validateDailyBudgetMicros(10)).toThrow(new RegExp(String(MIN_DAILY_BUDGET_MICROS)));
    expect(() => validateDailyBudgetMicros("abc")).toThrow();
  });

  it("accepts a valid micro amount", () => {
    expect(validateDailyBudgetMicros(10_000_000)).toBe(10_000_000);
  });
});

describe("bidding strategies", () => {
  it("maps friendly names onto Google campaign fields", () => {
    expect(biddingStrategyPayload("MAXIMIZE_CLICKS", {})).toEqual({ targetSpend: {} });
    expect(biddingStrategyPayload("MANUAL_CPC", {})).toEqual({ manualCpc: { enhancedCpcEnabled: false } });
    expect(biddingStrategyPayload("MAXIMIZE_CONVERSIONS", {})).toEqual({ maximizeConversions: {} });
    expect(biddingStrategyPayload("TARGET_CPA", { target_cpa_micros: 5_000_000 })).toEqual({
      targetCpa: { targetCpaMicros: "5000000" },
    });
    expect(biddingStrategyPayload("TARGET_ROAS", { target_roas: 4 })).toEqual({ targetRoas: { targetRoas: 4 } });
  });

  it("requires the target for target-based strategies", () => {
    expect(() => biddingStrategyPayload("TARGET_CPA", {})).toThrow(/target_cpa_micros/);
    expect(() => biddingStrategyPayload("TARGET_ROAS", {})).toThrow(/target_roas/);
  });
});

describe("search network defaults", () => {
  it("targets Google Search only", () => {
    expect(SEARCH_NETWORK_DEFAULTS).toEqual({
      targetGoogleSearch: true,
      targetSearchNetwork: false,
      targetContentNetwork: false,
      targetPartnerSearchNetwork: false,
    });
  });
});

describe("responsive search ad limits", () => {
  const headlines = Array.from({ length: 3 }, (_, i) => `Headline ${i + 1}`);
  const descriptions = ["First description", "Second description"];

  it("accepts a valid asset set", () => {
    expect(() => validateRsaAssets(headlines, descriptions)).not.toThrow();
  });

  it("enforces the asset counts", () => {
    expect(() => validateRsaAssets(headlines.slice(0, 2), descriptions)).toThrow(/between 3 and 15/);
    expect(() => validateRsaAssets(headlines, descriptions.slice(0, 1))).toThrow(/between 2 and 4/);
    expect(() => validateRsaAssets(Array.from({ length: 16 }, (_, i) => `H${i}`), descriptions)).toThrow(
      /between 3 and 15/
    );
  });

  it("enforces the character limits", () => {
    const long = "x".repeat(RSA_LIMITS.headlineChars + 1);
    expect(() => validateRsaAssets([...headlines.slice(1), long], descriptions)).toThrow(/30 characters/);

    const longDescription = "y".repeat(RSA_LIMITS.descriptionChars + 1);
    expect(() => validateRsaAssets(headlines, [descriptions[0], longDescription])).toThrow(/90 characters/);
  });

  it("rejects duplicates", () => {
    expect(() => validateRsaAssets(["A", "A", "B"], descriptions)).toThrow(/unique/i);
  });

  it("validates display paths", () => {
    expect(validatePath("shoes", "path1")).toBe("shoes");
    expect(() => validatePath("x".repeat(16), "path1")).toThrow(/15 characters/);
    expect(() => validatePath("two words", "path1")).toThrow(/spaces or slashes/);
  });
});

describe("keyword parsing", () => {
  it("accepts plain strings with a default match type", () => {
    expect(parseKeywordList(["running shoes"], "PHRASE", "keywords")).toEqual([
      { text: "running shoes", matchType: "PHRASE" },
    ]);
  });

  it("accepts per-keyword match types", () => {
    expect(parseKeywordList([{ text: "shoes", match_type: "exact" }], "PHRASE", "keywords")).toEqual([
      { text: "shoes", matchType: "EXACT" },
    ]);
  });

  it("rejects an unknown match type", () => {
    expect(() => parseKeywordList([{ text: "shoes", match_type: "FUZZY" }], "PHRASE", "keywords")).toThrow(
      /match_type/
    );
  });

  it("enforces Google's keyword limits", () => {
    expect(() => validateKeywordText("")).toThrow();
    expect(() => validateKeywordText("x".repeat(81))).toThrow(/80 character/);
    expect(() => validateKeywordText("a b c d e f g h i j k")).toThrow(/10 word/);
  });

  it("rejects an empty list", () => {
    expect(() => parseKeywordList([], "PHRASE", "keywords")).toThrow(/non-empty/);
  });
});

describe("money formatting", () => {
  it("returns micros, currency and a human value", () => {
    expect(money(10_000_000, "SAR")).toEqual({
      micros: 10_000_000,
      currency_code: "SAR",
      formatted: "SAR 10.00",
    });
  });

  it("handles the string micros Google returns", () => {
    expect(money("1500000", "EGP").formatted).toBe("EGP 1.50");
  });

  it("handles a missing value", () => {
    expect(money(undefined, null).micros).toBe(0);
  });
});
