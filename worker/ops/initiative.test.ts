import { describe, expect, it } from "vitest";
import type { Model } from "./model";
import { planWrite } from "./write";

const model = (): Model => ({ initiatives: new Map(), tasks: new Map(), milestones: new Map(), lastMilestone: 0 });
const ctx = { actor: "sample", now: "2027-01-01T00:00:00Z", today: "2027-01-01" };

describe("取り組みの作成計画", () => {
  it("空のモデルから作成し、モデル自体を変更しない", () => {
    const m = model();
    const result = planWrite(
      "add_initiative",
      m,
      { id: "garden", title: "庭", summary: "野菜を育てる", environment: "自宅", target: "2027-04-01" },
      ctx,
    );
    expect(result.changes).toHaveLength(1);
    expect(result.result).toMatchObject({ id: "garden", status: "active", environment: "自宅", target: "2027-04-01" });
    expect(m.initiatives.size).toBe(0);
  });
  it.each([{ id: "日本語" }, { title: " " }, { target: "2027-02-30" }, { extra: true }])(
    "不正な値は計画を作らない（%#）",
    (change) => {
      expect(() =>
        planWrite("add_initiative", model(), { id: "garden", title: "庭", summary: "目的", ...change }, ctx),
      ).toThrow();
    },
  );
});
