import { createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "sha256=";
const HEX_DIGEST = /^[0-9a-f]{64}$/i;

export function computeSignature(body: Uint8Array, secret: string): string {
  return PREFIX + createHmac("sha256", secret).update(body).digest("hex");
}

export function verifySignature(
  body: Uint8Array,
  header: string | null | undefined,
  secret: string,
): boolean {
  if (typeof header !== "string" || !header.startsWith(PREFIX)) {
    return false;
  }
  const digestHex = header.slice(PREFIX.length);
  if (!HEX_DIGEST.test(digestHex)) {
    return false;
  }
  const expected = createHmac("sha256", secret).update(body).digest();
  const provided = Buffer.from(digestHex, "hex");
  if (provided.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(expected, provided);
}
