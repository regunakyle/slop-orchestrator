import { describe, expect, test } from "bun:test";
import { computeSignature, verifySignature } from "../src/signature";

const SECRET = "secret-for-tests";
const BODY = new TextEncoder().encode('{"hello":"world"}');

describe("verifySignature", () => {
  test("accepts a correct signature", () => {
    expect(verifySignature(BODY, computeSignature(BODY, SECRET), SECRET)).toBe(true);
  });

  test("accepts upper-case hex", () => {
    const header = computeSignature(BODY, SECRET).toUpperCase().replace("SHA256=", "sha256=");
    expect(verifySignature(BODY, header, SECRET)).toBe(true);
  });

  test("rejects a wrong secret", () => {
    expect(verifySignature(BODY, computeSignature(BODY, "other-secret"), SECRET)).toBe(false);
  });

  test("rejects a changed body", () => {
    const signature = computeSignature(BODY, SECRET);
    const changed = new TextEncoder().encode('{"hello":"there"}');
    expect(verifySignature(changed, signature, SECRET)).toBe(false);
  });

  test("rejects a missing header", () => {
    expect(verifySignature(BODY, null, SECRET)).toBe(false);
    expect(verifySignature(BODY, undefined, SECRET)).toBe(false);
  });

  test("rejects a missing prefix, bad hex, and wrong length", () => {
    const hex = computeSignature(BODY, SECRET).slice("sha256=".length);
    expect(verifySignature(BODY, hex, SECRET)).toBe(false);
    expect(verifySignature(BODY, "sha256=zzzz", SECRET)).toBe(false);
    expect(verifySignature(BODY, `sha256=${hex.slice(0, 40)}`, SECRET)).toBe(false);
    expect(verifySignature(BODY, "sha1=abc", SECRET)).toBe(false);
  });
});
