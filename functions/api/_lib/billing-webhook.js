const DEFAULT_TOLERANCE_SECONDS = 300;
const SIGNATURE_PATTERN = /^([a-f0-9]{64})$/i;

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function parseSignatureHeader(value) {
  if (typeof value !== "string" || value.length > 1024) return null;
  let timestamp = null;
  const signatures = [];
  for (const part of value.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    const item = part.slice(separator + 1).trim();
    if (key === "t") {
      if (timestamp !== null || !/^\d{1,12}$/.test(item)) return null;
      timestamp = Number(item);
    }
    if (key === "v1") {
      if (!SIGNATURE_PATTERN.test(item)) return null;
      signatures.push(item.toLowerCase());
    }
  }
  if (!Number.isSafeInteger(timestamp) || signatures.length === 0) return null;
  return { timestamp, signatures };
}

async function hmacSha256Hex(secret, message) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify a timestamped HMAC-SHA256 webhook signature.
 * The provider adapter must confirm that its provider uses the canonical
 * signing payload `<timestamp>.<rawBody>` and the t=/v1= header format
 * before calling this helper. Always pass the untouched request body.
 */
export async function verifyTimestampedHmacWebhook({
  rawBody,
  signatureHeader,
  secret,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
}) {
  if (typeof rawBody !== "string" || typeof secret !== "string" || secret.length < 16 ||
      !Number.isSafeInteger(nowSeconds) || !Number.isSafeInteger(toleranceSeconds) ||
      toleranceSeconds < 1 || toleranceSeconds > 3600) return false;
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed || Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) return false;
  const expected = await hmacSha256Hex(secret, `${parsed.timestamp}.${rawBody}`);
  return parsed.signatures.some(signature => constantTimeEqual(signature, expected));
}
