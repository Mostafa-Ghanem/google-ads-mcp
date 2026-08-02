import { describe, expect, it } from "vitest";
import { FORBIDDEN_LOG_KEYS, redact, summarize } from "../src/db/audit";
import { isAllowedRedirectUri, isValidRegisteredRedirectUri } from "../src/auth/mcp-oauth";

describe("audit redaction", () => {
  it("strips every credential-shaped key", () => {
    const input = {
      customer_id: "1234567890",
      access_token: "ya29.super-secret",
      nested: { refresh_token: "1//refresh", developer_token: "dev-token", keep: "visible" },
      list: [{ client_secret: "shh" }],
    };

    const output = JSON.stringify(redact(input));

    expect(output).not.toContain("ya29.super-secret");
    expect(output).not.toContain("1//refresh");
    expect(output).not.toContain("dev-token");
    expect(output).not.toContain("shh");
    expect(output).toContain("1234567890");
    expect(output).toContain("visible");
  });

  it("covers the keys the build spec forbids in logs", () => {
    for (const key of ["access_token", "refresh_token", "developer_token", "client_secret", "authorization_code"]) {
      expect(FORBIDDEN_LOG_KEYS).toContain(key);
    }
  });

  it("keeps the audit summary free of secrets and confirmation tokens", () => {
    const summary = summarize("enable_google_ads_campaign", {
      customer_id: "1234567890",
      campaign_id: "999",
      confirmation_token: "tok-abc",
      access_token: "ya29.leak",
    });

    expect(summary).toContain("enable_google_ads_campaign");
    expect(summary).toContain("1234567890");
    expect(summary).not.toContain("ya29.leak");
    expect(summary).not.toContain("tok-abc");
  });

  it("truncates very large payloads", () => {
    const summary = summarize("create_google_ads_campaign", { blob: "x".repeat(5000) });
    expect(summary.length).toBeLessThan(1000);
  });
});

describe("redirect URI allowlist", () => {
  const client = {
    client_id: "mcp_1",
    client_name: "Test client",
    redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://localhost:6274/oauth/callback"],
  };

  it("accepts exactly registered URIs", () => {
    expect(isAllowedRedirectUri(client, "https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirectUri(client, "http://localhost:6274/oauth/callback")).toBe(true);
  });

  it("rejects prefix and suffix tricks", () => {
    expect(isAllowedRedirectUri(client, "https://claude.ai/api/mcp/auth_callback/../evil")).toBe(false);
    expect(isAllowedRedirectUri(client, "https://claude.ai.evil.com/api/mcp/auth_callback")).toBe(false);
    expect(isAllowedRedirectUri(client, "https://claude.ai/api/mcp/auth_callbackX")).toBe(false);
    expect(isAllowedRedirectUri(client, "https://evil.example/callback")).toBe(false);
  });

  it("only permits HTTPS or loopback HTTP during registration", () => {
    expect(isValidRegisteredRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isValidRegisteredRedirectUri("http://localhost:6274/oauth/callback")).toBe(true);
    expect(isValidRegisteredRedirectUri("http://127.0.0.1:6274/oauth/callback")).toBe(true);
    expect(isValidRegisteredRedirectUri("http://evil.example/callback")).toBe(false);
    expect(isValidRegisteredRedirectUri("http://localhost.evil.example/callback")).toBe(false);
    expect(isValidRegisteredRedirectUri("https://claude.ai/callback#fragment")).toBe(false);
  });
});
