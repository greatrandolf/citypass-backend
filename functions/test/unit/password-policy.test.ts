import { describe, expect, it } from "vitest";
import { PASSWORD_MESSAGES, validatePassword } from "../../src/lib/password-policy.js";

const EMAIL = "qa.inspector@example.test";

describe("validatePassword", () => {
  it("accepts 10–128 characters with a letter and a digit", () => {
    expect(validatePassword("harbor-lamp-42", EMAIL)).toBeNull();
    expect(validatePassword(`a1${"x".repeat(126)}`, EMAIL)).toBeNull();
  });

  it("rejects the wrong length", () => {
    expect(validatePassword("short1", EMAIL)).toBe(PASSWORD_MESSAGES.length);
    expect(validatePassword(`a1${"x".repeat(127)}`, EMAIL)).toBe(PASSWORD_MESSAGES.length);
    expect(validatePassword(undefined, EMAIL)).toBe(PASSWORD_MESSAGES.length);
  });

  it("requires a letter and a digit", () => {
    expect(validatePassword("onlyletters", EMAIL)).toBe(PASSWORD_MESSAGES.mix);
    expect(validatePassword("1234567890", EMAIL)).toBe(PASSWORD_MESSAGES.mix);
  });

  it("rejects the email or its local part, case-insensitively", () => {
    const email = "inspector42@example.test";
    expect(validatePassword("Inspector42@Example.test", email)).toBe(PASSWORD_MESSAGES.email);
    expect(validatePassword("INSPECTOR42", email)).toBe(PASSWORD_MESSAGES.email);
    expect(validatePassword("inspector42!", email)).toBeNull();
  });
});
