import { describe, expect, it } from "vitest";
import { isoToDay } from "./dates";
import { components, layoutGraph } from "./dep-graph";
import { idxOf, must, task } from "./fixtures";
import { BAR_H, compactGeometry, type Group, ganttViews, LABEL_W, layoutGantt, tree, visibleTasks } from "./gantt";
import { schedule } from "./schedule";

const BASE = isoToDay("2026-12-12");

describe("visibleTasks", () => {
  const tasks = [
    task(1, "done", { completed: "2026-10-01" }), // 古い完了: 出さない
    task(2, "todo", { depends_on: ["T-1"] }), // 開いている: 出す。依存先の T-1 も出す
    task(3, "done", { completed: "2026-12-05" }), // 最近の完了: 出す
    task(4, "done", { completed: "2026-10-02" }), // 古い親: 開いた子がいるので出す
    task(5, "todo", { parent: "T-4" }),
    task(6, "canceled"),
    { ...task(7, "todo"), initiative: "other" },
  ];
  const idx = idxOf(tasks);
  const slots = schedule(idx, BASE);

  it("開いているもの・最近の完了・依存先・親を、日程の順に出す", () => {
    const v = visibleTasks("demo", idx, slots, BASE);
    expect(new Set(v)).toEqual(new Set(["T-1", "T-2", "T-3", "T-4", "T-5"]));
    // 開始の早い順（T-1 は 10 月、T-4 は 10 月、T-3 は 12-05、T-2・T-5 は今日）
    expect(v.indexOf("T-1")).toBeLessThan(v.indexOf("T-3"));
    expect(v.indexOf("T-3")).toBeLessThan(v.indexOf("T-2"));
  });

  it("他の取り組みの依存先は、その取り組みの表の「依存先」の組に足す", () => {
    const ts = [task(1, "todo", { depends_on: ["T-2"] }), { ...task(2, "todo"), initiative: "other" }];
    const i = idxOf(ts);
    const s = schedule(i, BASE);
    const inis = [
      { id: "demo", title: "デモ", summary: null, status: "active", environment: null, target: null, links: [] },
      { id: "other", title: "他", summary: null, status: "active", environment: null, target: null, links: [] },
    ];
    const views = ganttViews(inis.slice(0, 1), i, s, BASE, (x) => (x === "other" ? "他" : x));
    expect(views.map((v) => v.key)).toEqual(["all", "demo"]);
    expect(views[1].groups.map((g) => g[0])).toEqual(["デモ", "他（依存先）"]);
    expect(views[1].groups[1][1]).toEqual(["T-2"]);
  });
});

describe("tree", () => {
  const idx = idxOf([
    task(1, "todo", { start: "2026-12-20" }),
    task(2, "todo", { parent: "T-1", start: "2026-12-22" }),
    task(3, "todo", { parent: "T-2", start: "2026-12-23" }),
    task(4, "todo", { parent: "T-1", start: "2026-12-21" }),
    task(5, "todo", { start: "2026-12-13" }),
    task(6, "todo", { parent: "T-9" }), // 行にない親: 根にする
  ]);
  const slots = schedule(idx, BASE);

  it("親の下に子を、開始の順に並べ、祖先を近い順に持つ", () => {
    const rows = tree(["T-1", "T-2", "T-3", "T-4", "T-5"], idx, slots);
    expect(rows).toEqual([
      ["T-5", []],
      ["T-1", []],
      ["T-4", ["T-1"]],
      ["T-2", ["T-1"]],
      ["T-3", ["T-2", "T-1"]],
    ]);
  });
  it("親が行にないものは根にする", () => {
    expect(tree(["T-6"], idx, slots)).toEqual([["T-6", []]]);
  });
  it("深い入れ子でも止まる", () => {
    const n = 5000;
    const ts = Array.from({ length: n }, (_, i) => task(i + 1, "todo", { parent: i ? `T-${i}` : null }));
    const i = idxOf(ts);
    const rows = tree(
      ts.map((t) => t.id),
      i,
      schedule(i, BASE),
    );
    expect(rows).toHaveLength(n);
    expect(rows[n - 1][1]).toHaveLength(n - 1);
  });
});

describe("layoutGantt", () => {
  const tasks = [
    task(1, "todo", { start: "2026-12-14", due: "2026-12-16" }),
    task(2, "todo", { parent: "T-1" }),
    task(3, "todo", { depends_on: ["T-2"], due: "2030-01-01" }),
  ];
  const idx = idxOf(tasks);
  const slots = schedule(idx, BASE);
  const groups: [string, string[]][] = [["デモ", ["T-1", "T-2", "T-3"]]];

  it("行を積み、たたむと子孫の行が詰まって矢印は親の行へつなぎ直される", () => {
    const open = layoutGantt(groups, idx, slots, BASE, []);
    const folded = layoutGantt(groups, idx, slots, BASE, [], new Set(["T-1"]));
    if (open.empty || folded.empty) throw new Error("empty");
    expect(open.rows.map((r) => r.id)).toEqual(["T-1", "T-2", "T-3"]);
    expect(folded.rows.map((r) => r.id)).toEqual(["T-1", "T-3"]);
    expect(folded.height).toBeLessThan(open.height);
    expect(open.deps).toHaveLength(1);
    // T-2 は T-1 の行にたたまれるので、T-2 → T-3 の矢印は T-1 の行から出る
    expect(folded.deps).toHaveLength(1);
    const t1 = must(folded.rows.find((r) => r.id === "T-1"));
    expect(folded.deps[0].path.startsWith(`M${t1.srcX},${t1.cy} `)).toBe(true);
  });
  it("遠い期限は軸の右端に日付つきで出す", () => {
    const l = layoutGantt(groups, idx, slots, BASE, []);
    if (l.empty) throw new Error("empty");
    expect(l.rows.find((r) => r.id === "T-3")?.dueOut.right).toBe("期限 2030-01-01 →");
  });
  it.each([null, "2026-12-11", "2026-12-20"])("後続の開始が %s でも、やじりは先行バーから後続バーへ向く", (start) => {
    const i = idxOf([task(1, "todo", { estimate: 2 }), task(2, "todo", { depends_on: ["T-1"], start })]);
    const l = layoutGantt([["デモ", ["T-1", "T-2"]]], i, schedule(i, BASE), BASE, []);
    if (l.empty) throw new Error("empty");
    const from = must(l.rows.find((r) => r.id === "T-1"));
    const to = must(l.rows.find((r) => r.id === "T-2"));
    if (from.bar.kind !== "rect" || to.bar.kind !== "rect") throw new Error("通常バーが必要です");
    const dep = must(l.deps.find((d) => d.from === from.id && d.to === to.id));
    // 座標の入力値同士でなく、実際に描くバーの右端・左端と照合する。
    expect(dep.path.startsWith(`M${from.bar.x + from.bar.width + 1},${from.bar.y + from.bar.height / 2} `)).toBe(true);
    const xs = [...dep.path.matchAll(/H([\d.-]+)/g)].map((m) => Number(m[1]));
    expect(xs.at(-1)).toBe(to.bar.x - 2);
    expect(xs.at(-1)).toBeGreaterThan(xs.at(-2) as number);
    expect(dep.path).toContain(`V${to.bar.y + to.bar.height / 2} H${xs.at(-1)}`);
  });
  it("表示するタスクがなければ空", () => {
    expect(layoutGantt([["x", []]], idx, slots, BASE, []).empty).toBe(true);
  });
  it.each([null, "2026-12-13"])("左端に切られた後続（期限 %s）への線はラベル欄を通らず上下から入る", (due) => {
    for (const start of [null, "2030-01-01"]) {
      const i = idxOf([task(1, "todo", { start }), task(2, "todo", { depends_on: ["T-1"], start: "2026-01-01", due })]);
      const l = layoutGantt([["デモ", ["T-1", "T-2"]]], i, schedule(i, BASE), BASE, []);
      if (l.empty) throw new Error("empty");
      const dep = must(l.deps[0]);
      const to = must(l.rows.find((r) => r.id === "T-2"));
      const xs = [...dep.path.matchAll(/[MH]([\d.-]+)/g)].map((m) => Number(m[1]));
      expect(xs.every((x) => x >= LABEL_W)).toBe(true);
      expect(dep.path.endsWith(`H${LABEL_W + 6} V${to.cy + BAR_H / 2 + 1}`)).toBe(true);
    }
  });
});

describe("依存の図", () => {
  const idx = idxOf([
    task(1, "done"),
    task(2, "todo", { depends_on: ["T-1"] }),
    task(3, "todo", { depends_on: ["T-2", "T-1"] }),
    task(9, "todo"),
  ]);
  it("depends_on でつながったまとまりだけを返す", () => {
    const c = components(idx);
    expect(c).toHaveLength(1);
    expect(new Set(c[0])).toEqual(new Set(["T-1", "T-2", "T-3"]));
  });
  it("依存の鎖の長さで列を決める", () => {
    const l = layoutGraph(["T-1", "T-2", "T-3"], idx);
    expect(must(l.pos.get("T-1"))[0]).toBeLessThan(must(l.pos.get("T-2"))[0]);
    expect(must(l.pos.get("T-2"))[0]).toBeLessThan(must(l.pos.get("T-3"))[0]);
    expect(l.edges).toHaveLength(3);
  });
  it("深い鎖でも止まる", () => {
    const n = 5000;
    const ts = Array.from({ length: n }, (_, i) => task(i + 1, "todo", { depends_on: i ? [`T-${i}`] : [] }));
    const i = idxOf(ts);
    const comp = components(i)[0];
    expect(layoutGraph(comp, i).pos.size).toBe(n);
  });
});

describe("スマホの配置", () => {
  const groups: Group[] = [["demo", ["T-1", "T-2"]]];
  const idx = idxOf([task(1, "in_progress"), task(2, "todo", { depends_on: ["T-1"] })]);
  const slots = schedule(idx, BASE);

  it("題名の欄を取らず、依存の線は題名の行を横切らずに棒の間の隙間で折り返す", () => {
    const g = layoutGantt(groups, idx, slots, BASE, [], undefined, compactGeometry(12));
    if (g.empty) throw new Error("空です");
    // 今日の前に 16 日（190px 分）の余白があるだけで、題名の欄はない
    expect(g.todayX).toBe(16 * 12);
    const [a, b] = g.rows;
    const bend = Number(g.deps[0].path.match(/ V([\d.]+)/)?.[1]);
    expect(bend).toBeGreaterThan(a.cy + 7);
    expect(bend).toBeLessThanOrEqual(b.y);
  });

  it("出すタスクがなくても、取り組みの見出しは残す", () => {
    const g = layoutGantt([["demo", []]], idx, slots, BASE, [], undefined, compactGeometry(4));
    expect(g.empty).toBe(false);
    if (!g.empty) expect(g.width - g.todayX).toBeGreaterThanOrEqual(700);
    expect(layoutGantt([["demo", []]], idx, slots, BASE, []).empty).toBe(true);
  });
});
