import { describe, expect, it } from "vitest";
import { localDate } from "./hub";

describe("完了日の基準", () => {
  it.each(["2026-12-16T00:00:00+09:00", "2026-12-16T08:59:59+09:00"])("日本時間の %s を当日とする", (time) => {
    expect(localDate(new Date(time), "Asia/Tokyo")).toBe("2026-12-16");
  });

  it("時間帯の指定がなければ UTC を使う", () => {
    expect(localDate(new Date("2026-12-16T00:00:00+09:00"))).toBe("2026-12-15");
  });
});
