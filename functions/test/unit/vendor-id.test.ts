import { describe, expect, it } from "vitest";
import {
  allocateIds,
  counterDocId,
  formatVendorId,
  isVendorId,
  parseVendorId,
  peekId,
} from "../../src/lib/vendor-id.js";

describe("vendor IDs", () => {
  it("formats and parses CEB-VND-YYYY-NNNN", () => {
    expect(formatVendorId(2026, 422)).toBe("CEB-VND-2026-0422");
    expect(parseVendorId("CEB-VND-2026-0422")).toEqual({ year: 2026, sequence: 422 });
    expect(parseVendorId("CEB-VND-2026-0000")).toBeNull();
    expect(isVendorId("CEB-VND-26-1")).toBe(false);
    expect(() => formatVendorId(2026, 10000)).toThrow(RangeError);
    expect(counterDocId(2026)).toBe("vendor-2026");
  });

  it("allocates sequential IDs after the counter", () => {
    expect(allocateIds(2026, 421, 3)).toEqual(["CEB-VND-2026-0422", "CEB-VND-2026-0423", "CEB-VND-2026-0424"]);
    expect(allocateIds(2027, 0, 1)).toEqual(["CEB-VND-2027-0001"]);
  });

  it("stops at 9999 (sequence exhausted)", () => {
    expect(allocateIds(2026, 9998, 3)).toEqual(["CEB-VND-2026-9999"]);
    expect(allocateIds(2026, 9999, 1)).toEqual([]);
    expect(peekId(2026, 9998)).toBe("CEB-VND-2026-9999");
    expect(peekId(2026, 9999)).toBeNull();
  });
});
