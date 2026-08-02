import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  decryptSecret,
  encryptSecret,
  hmacSign,
  hmacVerify,
  randomToken,
  sha256Base64Url,
  sha256Hex,
  timingSafeEqual,
} from "../src/crypto/aes-gcm";
import { payloadHash } from "../src/mcp/confirmations";

const KEY = "PLACEHOLDER_TOKEN_ENCRYPTION_KEY_CHANGE_ME";

describe("token encryption", () => {
  it("round-trips a refresh token", async () => {
    const secret = "1//0abcdefgh-refresh-token";
    const encrypted = await encryptSecret(secret, KEY);
    expect(encrypted).not.toContain(secret);
    expect(encrypted.startsWith("v1.")).toBe(true);
    expect(await decryptSecret(encrypted, KEY)).toBe(secret);
  });

  it("produces a different ciphertext each time (random IV)", async () => {
    const a = await encryptSecret("same", KEY);
    const b = await encryptSecret("same", KEY);
    expect(a).not.toBe(b);
  });

  it("fails with the wrong key", async () => {
    const encrypted = await encryptSecret("secret", KEY);
    await expect(decryptSecret(encrypted, "a-different-key")).rejects.toThrow();
  });

  it("rejects a malformed payload", async () => {
    await expect(decryptSecret("garbage", KEY)).rejects.toThrow(/MALFORMED/);
  });

  it("accepts a real 32-byte base64 key", async () => {
    const realKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    const encrypted = await encryptSecret("value", realKey);
    expect(await decryptSecret(encrypted, realKey)).toBe("value");
  });
});

describe("signing and hashing", () => {
  it("verifies its own HMAC signatures", async () => {
    const signature = await hmacSign("cookie-payload", KEY);
    expect(await hmacVerify("cookie-payload", signature, KEY)).toBe(true);
    expect(await hmacVerify("tampered-payload", signature, KEY)).toBe(false);
    expect(await hmacVerify("cookie-payload", signature, "other-key")).toBe(false);
  });

  it("hashes deterministically", async () => {
    expect(await sha256Hex("abc")).toBe(await sha256Hex("abc"));
    expect(await sha256Hex("abc")).not.toBe(await sha256Hex("abd"));
    expect((await sha256Hex("abc")).length).toBe(64);
  });

  it("produces the PKCE S256 challenge", async () => {
    // Well-known vector from RFC 7636 appendix B.
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(await sha256Base64Url(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("compares in constant time without false positives", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
  });

  it("generates url-safe tokens", () => {
    expect(randomToken(32)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(randomToken(32)).not.toBe(randomToken(32));
  });
});

describe("confirmation payload hashing", () => {
  it("ignores key order", async () => {
    const a = await payloadHash("enable_google_ads_campaign", { customer_id: "1", campaign_id: "2" });
    const b = await payloadHash("enable_google_ads_campaign", { campaign_id: "2", customer_id: "1" });
    expect(a).toBe(b);
  });

  it("ignores the confirmation token itself", async () => {
    const a = await payloadHash("enable_google_ads_campaign", { customer_id: "1" });
    const b = await payloadHash("enable_google_ads_campaign", { customer_id: "1", confirmation_token: "tok" });
    expect(a).toBe(b);
  });

  it("changes when an argument changes", async () => {
    const a = await payloadHash("enable_google_ads_campaign", { customer_id: "1", campaign_id: "2" });
    const b = await payloadHash("enable_google_ads_campaign", { customer_id: "1", campaign_id: "3" });
    expect(a).not.toBe(b);
  });

  it("changes when the tool changes", async () => {
    const a = await payloadHash("enable_google_ads_campaign", { customer_id: "1" });
    const b = await payloadHash("pause_google_ads_campaign", { customer_id: "1" });
    expect(a).not.toBe(b);
  });

  it("canonicalises nested structures", () => {
    expect(canonicalJson({ b: 1, a: [3, { d: 4, c: 5 }] })).toBe('{"a":[3,{"c":5,"d":4}],"b":1}');
  });
});
