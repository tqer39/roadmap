import { describe, expect, it } from "vitest";
import { dayToIso, isoToDay } from "./dates";
import { idxOf, must, task } from "./fixtures";
import { schedule } from "./schedule";

const BASE = isoToDay("2026-12-12");
const span = (s: { start: number; end: number }) => `${dayToIso(s.start)}..${dayToIso(s.end)}`;

// 期待値は src/roadmap/schedule.py に同じタスクを入れて ROADMAP_TODAY=2026-12-12 で出した値
const tasks = [
  task(1, "done", { completed: "2026-12-01", estimate: 3 }),
  task(2, "todo", { depends_on: ["T-1"] }),
  task(3, "todo", { depends_on: ["T-2"], estimate: 2 }),
  task(4, "todo", { start: "2026-12-14", due: "2026-12-15" }),
  task(5, "todo"),
  task(6, "todo", { parent: "T-5", start: "2026-12-20", due: "2026-12-22" }),
  task(7, "todo", { parent: "T-5", depends_on: ["T-3"] }),
  task(8, "todo", { due: "2026-12-12", depends_on: ["T-3"], estimate: 2 }),
  task(9, "canceled"),
  task(10, "done", { start: "2026-12-20", completed: "2026-12-05" }),
  task(11, "done"),
  task(12, "in_progress", { blocked_reason: "待ち" }),
];
const slots = schedule(idxOf(tasks), BASE);

describe("schedule", () => {
  it("中止は日程に出ない", () => {
    expect(slots.has("T-9")).toBe(false);
  });

  it("終わったものは完了日を最終日として過去に置き、開始は自動", () => {
    expect(span(must(slots.get("T-1")))).toBe("2026-11-29..2026-12-02");
    expect(slots.get("T-1")).toMatchObject({ startAuto: true, endAuto: false });
  });

  it("予定の開始より前に終わったら、開始を前へずらして自動にする", () => {
    expect(span(must(slots.get("T-10")))).toBe("2026-12-05..2026-12-06");
    expect(slots.get("T-10")?.startAuto).toBe(true);
  });

  it("完了日も期限もない完了は今日の前日に置き、終わりは自動", () => {
    expect(span(must(slots.get("T-11")))).toBe("2026-12-11..2026-12-12");
    expect(slots.get("T-11")?.endAuto).toBe(true);
  });

  it("終わった依存は開始を遅らせず、未完了の依存の後ろに詰める", () => {
    expect(span(must(slots.get("T-2")))).toBe("2026-12-12..2026-12-13");
    expect(span(must(slots.get("T-3")))).toBe("2026-12-13..2026-12-15");
  });

  it("人が決めた開始と期限を優先する", () => {
    expect(span(must(slots.get("T-4")))).toBe("2026-12-14..2026-12-16");
    expect(slots.get("T-4")).toMatchObject({ startAuto: false, endAuto: false, overdue: false });
  });

  it("親は子の期間をまとめたバーになる", () => {
    expect(span(must(slots.get("T-5")))).toBe("2026-12-15..2026-12-23");
    expect(slots.get("T-5")).toMatchObject({ summary: true, startAuto: true, endAuto: true });
    expect(span(must(slots.get("T-7")))).toBe("2026-12-15..2026-12-16");
  });

  it("前に詰めても期限に間に合わないものは overdue", () => {
    expect(span(must(slots.get("T-8")))).toBe("2026-12-15..2026-12-17");
    expect(slots.get("T-8")?.overdue).toBe(true);
  });

  it("深い依存の鎖でも止まらない", () => {
    const n = 5000;
    const chain = Array.from({ length: n }, (_, i) => task(i + 1, "todo", { depends_on: i ? [`T-${i}`] : [] }));
    expect(schedule(idxOf(chain), BASE).get(`T-${n}`)?.end).toBe(BASE + n);
  });

  it.each([
    ["T-1", "T-2"],
    ["T-2", "T-1"],
  ])("未完了の先行が %s, %s の順でも一番遅い終了から後続を置く", (a, b) => {
    const i = idxOf([
      task(3, "todo", { depends_on: [a, b], estimate: 2 }),
      task(1, "todo", { estimate: 3 }),
      task(2, "todo"),
    ]);
    const s = schedule(i, BASE);
    expect(span(must(s.get("T-1")))).toBe("2026-12-12..2026-12-15");
    expect(span(must(s.get("T-2")))).toBe("2026-12-12..2026-12-13");
    expect(span(must(s.get("T-3")))).toBe("2026-12-15..2026-12-17");
  });
});
