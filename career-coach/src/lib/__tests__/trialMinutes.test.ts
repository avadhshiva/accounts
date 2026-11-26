import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTrialMinutes, TRIAL_MINUTES_MAX } from "@/lib/access";

const SEVEN_DAYS = 60 * 24 * 7;

afterEach(() => vi.restoreAllMocks());

describe("resolveTrialMinutes defaults (unchanged behaviour)", () => {
  it("uses 7 days in pilot mode and 30 minutes otherwise when unset", () => {
    expect(resolveTrialMinutes({}, true)).toBe(SEVEN_DAYS);
    expect(resolveTrialMinutes({}, false)).toBe(30);
  });

  it("treats empty and whitespace-only values as unset", () => {
    expect(resolveTrialMinutes({ TRIAL_MINUTES: "" }, true)).toBe(SEVEN_DAYS);
    expect(resolveTrialMinutes({ TRIAL_MINUTES: "   " }, false)).toBe(30);
  });

  it("the committed render.yaml value (10080) resolves to 7 days", () => {
    expect(resolveTrialMinutes({ TRIAL_MINUTES: "10080", NODE_ENV: "production" }, true)).toBe(SEVEN_DAYS);
  });
});

describe("resolveTrialMinutes valid values", () => {
  it.each([
    ["1", 1],
    ["30", 30],
    [" 120 ", 120],
    [String(TRIAL_MINUTES_MAX), TRIAL_MINUTES_MAX],
  ])("accepts %j", (raw, expected) => {
    expect(resolveTrialMinutes({ TRIAL_MINUTES: raw, NODE_ENV: "production" }, true)).toBe(expected);
  });
});

describe("resolveTrialMinutes invalid values", () => {
  const invalid = ["abc", "0", "-5", "10d", "1e3", "12.5", "NaN", "Infinity", "0x10", "1,000", String(TRIAL_MINUTES_MAX + 1), "99999999999999999999"];

  it.each(invalid)("throws in production for %j", (raw) => {
    expect(() => resolveTrialMinutes({ TRIAL_MINUTES: raw, NODE_ENV: "production" }, true)).toThrow(
      /TRIAL_MINUTES/,
    );
  });

  it.each(invalid)("warns and uses the default outside production for %j", (raw) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(resolveTrialMinutes({ TRIAL_MINUTES: raw, NODE_ENV: "development" }, true)).toBe(SEVEN_DAYS);
    expect(resolveTrialMinutes({ TRIAL_MINUTES: raw }, false)).toBe(30);
    expect(warn).toHaveBeenCalled();
  });

  it("does not throw during `next build`, even in production", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(
      resolveTrialMinutes(
        { TRIAL_MINUTES: "abc", NODE_ENV: "production", NEXT_PHASE: "phase-production-build" },
        true,
      ),
    ).toBe(SEVEN_DAYS);
  });
});
