import { describe, expect, it } from "vitest";
import { TOOLS, getTool, toolListPayload } from "../src/mcp/tools";

describe("tool schemas", () => {
  it("every tool declares a well-formed JSON schema", () => {
    for (const tool of TOOLS) {
      expect(tool.name, "name").toMatch(/^[a-z0-9_]+$/);
      expect(tool.title.length, tool.name).toBeGreaterThan(3);
      expect(tool.description.length, tool.name).toBeGreaterThan(40);
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(typeof tool.inputSchema.properties, tool.name).toBe("object");
    }
  });

  it("never asks the user for an MCC or a login_customer_id", () => {
    // login_customer_id is resolved internally and must never be an input.
    const forbidden = ["login_customer_id", "mcc_id", "mcc"];

    // The single documented exception: inviting an account under a manager is
    // an operation *on* a manager account, so naming which one is the point.
    const managerIdAllowed = new Set(["send_google_ads_invitation"]);

    for (const tool of TOOLS) {
      const properties = Object.keys(tool.inputSchema.properties as Record<string, unknown>);
      for (const key of properties) {
        expect(forbidden, `${tool.name}.${key}`).not.toContain(key);
        if (key === "manager_customer_id") {
          expect(managerIdAllowed.has(tool.name), `${tool.name} must not ask for a manager id`).toBe(true);
        }
      }
    }
  });

  it("requires customer_id wherever it is accepted", () => {
    for (const tool of TOOLS) {
      const properties = tool.inputSchema.properties as Record<string, unknown>;
      if (!("customer_id" in properties)) continue;
      expect(tool.inputSchema.required, tool.name).toContain("customer_id");
    }
  });

  it("gives every HIGH-risk tool a confirmation_token input", () => {
    for (const tool of TOOLS.filter((t) => t.risk === "HIGH")) {
      const properties = tool.inputSchema.properties as Record<string, unknown>;
      expect(Object.keys(properties), tool.name).toContain("confirmation_token");
    }
  });

  it("never makes confirmation_token a required field", () => {
    for (const tool of TOOLS) {
      const required = (tool.inputSchema.required as string[] | undefined) ?? [];
      expect(required, tool.name).not.toContain("confirmation_token");
    }
  });

  it("describes every tool that creates a servable entity as paused", () => {
    // Only entities that can serve and spend carry a status; asset-library and
    // targeting-structure creators do not.
    const servableCreators = [
      "create_google_ads_campaign",
      "create_google_ads_pmax_campaign",
      "create_google_ads_ad_group",
      "create_google_ads_responsive_search_ad",
    ];

    for (const name of servableCreators) {
      const tool = getTool(name)!;
      expect(tool, name).toBeDefined();
      expect(tool.description.toUpperCase(), name).toContain("PAUSED");
    }
  });

  it("marks the keyword adder as paused too", () => {
    expect(getTool("add_google_ads_keywords")!.description.toUpperCase()).toContain("PAUSED");
  });

  it("serialises cleanly for tools/list", () => {
    const payload = toolListPayload();
    expect(payload.length).toBe(TOOLS.length);
    expect(() => JSON.stringify(payload)).not.toThrow();
    for (const tool of payload) {
      expect(tool.inputSchema).toBeDefined();
      expect(tool.annotations).toBeDefined();
    }
  });
});
