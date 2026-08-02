/**
 * Small crypto helpers built on the WebCrypto API available in Workers.
 *
 * Refresh tokens are stored AES-GCM encrypted; cookies and opaque tokens are
 * HMAC-signed / SHA-256 hashed. No secret material is ever returned to callers.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Standard (padded) base64 — what Google expects for binary asset payloads. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000; // avoid blowing the argument limit on large images
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Turn arbitrary key material into exactly 32 bytes.
 * A real 32-byte base64 key is used verbatim; anything else (including the
 * placeholder values shipped in .dev.vars.example) is stretched with SHA-256
 * so the app still boots during development.
 */
async function keyBytes(keyMaterial: string): Promise<Uint8Array> {
  if (/^[A-Za-z0-9+/\-_]+={0,2}$/.test(keyMaterial)) {
    try {
      const decoded = base64UrlToBytes(keyMaterial);
      if (decoded.length === 32) return decoded;
    } catch {
      /* fall through to hashing */
    }
  }
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(keyMaterial));
  return new Uint8Array(digest);
}

async function importAesKey(keyMaterial: string): Promise<CryptoKey> {
  const raw = await keyBytes(keyMaterial);
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function importHmacKey(keyMaterial: string): Promise<CryptoKey> {
  const raw = await keyBytes(keyMaterial);
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** Encrypt a secret. Output format: `v1.<iv-b64url>.<ciphertext-b64url>`. */
export async function encryptSecret(plaintext: string, keyMaterial: string): Promise<string> {
  const key = await importAesKey(keyMaterial);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plaintext));
  return `v1.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`;
}

/** Decrypt a value produced by {@link encryptSecret}. */
export async function decryptSecret(payload: string, keyMaterial: string): Promise<string> {
  const parts = payload.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") {
    throw new Error("MALFORMED_ENCRYPTED_PAYLOAD");
  }
  const key = await importAesKey(keyMaterial);
  const iv = base64UrlToBytes(parts[1]);
  const data = base64UrlToBytes(parts[2]);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return decoder.decode(plaintext);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToBase64Url(new Uint8Array(digest));
}

export async function hmacSign(message: string, keyMaterial: string): Promise<string> {
  const key = await importHmacKey(keyMaterial);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return bytesToBase64Url(new Uint8Array(signature));
}

export async function hmacVerify(message: string, signature: string, keyMaterial: string): Promise<boolean> {
  const expected = await hmacSign(message, keyMaterial);
  return timingSafeEqual(expected, signature);
}

/** Length-independent constant-time-ish comparison. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomToken(byteLength = 32): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export function randomId(): string {
  return crypto.randomUUID();
}

/**
 * Stable JSON stringification so that a confirmation payload hash does not
 * change just because the client reordered object keys.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
