import { describe, expect, it } from "vitest";
import type { Initiative } from "../../shared/types";
import { childrenMap } from "../../worker/ops/graph";
import { cardModel, phaseRow, sortInitiatives, stats } from "./card";
import { idxOf, must, task } from "./fixtures";
import { blockingCounts, clip, leafTasks, stateOf, taskUrl, topoOrder } from "./model";

const ini = (id: string): Initiative => ({
  id,
  title: id,
  summary: null,
  status: "active",
  environment: null,
  target: null,
  links: [],
  version: 1,
});

describe("stateOf", () => {
  const tasks = [
    task(1, "done"),
    task(2, "todo", { depends_on: ["T-3"] }),
    task(3, "in_progress"),
    task(4, "todo"),
    task(5, "backlog"),
    task(6, "in_review", { blocked_reason: "確認待ち" }),
    task(7, "canceled"),
  ];
  const idx = idxOf(tasks);
  it("閉じた・止まっている・動いている・次にできる・それ以外に分ける", () => {
    const s = (n: number) => stateOf(must(idx.get(`T-${n}`)), idx);
    expect([1, 2, 3, 4, 5, 6, 7].map(s)).toEqual(["closed", "stuck", "running", "ready", "idle", "stuck", "closed"]);
  });
  it("親の依存を子も待つので、子も止まる", () => {
    const i = idxOf([task(1, "todo"), task(2, "todo", { depends_on: ["T-1"] }), task(3, "todo", { parent: "T-2" })]);
    expect(stateOf(must(i.get("T-3")), i)).toBe("stuck");
  });
});

describe("cardModel のグルーピング", () => {
  const tasks = [
    task(1, "todo"), // 親: 子に止まっているものがある
    task(2, "in_progress", { parent: "T-1" }),
    task(3, "todo", { parent: "T-1", blocked_reason: "待ち" }),
    task(4, "todo"),
    task(5, "backlog"),
    task(6, "done"),
    task(7, "in_progress"),
  ];
  const idx = idxOf(tasks);
  const m = cardModel(ini("demo"), tasks, idx, ["調査"]);
  const ids = (k: keyof typeof m.groups) => m.groups[k].map((t) => t.id);

  it("親子のまとまりは最も急ぐ状態の欄に出す", () => {
    expect(ids("stuck")).toEqual(["T-1"]);
    expect(ids("running")).toEqual(["T-7"]);
    expect(ids("ready")).toEqual(["T-4"]);
    expect(ids("idle")).toEqual(["T-5"]);
  });
  it("開いている子は根に出さず、進み具合は末端だけを数える", () => {
    expect(m.shown.has("T-2")).toBe(true);
    expect(m.groups.running.some((t) => t.id === "T-2")).toBe(false);
    expect(m.openCount).toBe(6);
    expect([m.done, m.total, m.pct]).toEqual([1, 6, 17]);
  });
  it("親が閉じていれば、開いている子が根になる", () => {
    const ts = [task(1, "done"), task(2, "todo", { parent: "T-1" })];
    const c = cardModel(ini("demo"), ts, idxOf(ts), []);
    expect(c.groups.ready.map((t) => t.id)).toEqual(["T-2"]);
  });
  it("集計と並び", () => {
    expect(stats([ini("demo")], idx)).toEqual({ active: 1, running: 2, stuck: 1, ready: 2, open: 6 });
    const other = { ...task(8, "todo"), initiative: "zzz" };
    const all = idxOf([...tasks, other]);
    expect(sortInitiatives([ini("zzz"), ini("aaa"), ini("demo")], all).map((i) => i.id)).toEqual([
      "demo",
      "zzz",
      "aaa",
    ]);
  });
});

describe("phaseRow", () => {
  const order = ["調査", "設計", "実装"];
  it("最初のまだ終わっていない工程を「いま」にする", () => {
    const r = must(
      phaseRow([task(1, "done", { phase: "調査" }), task(2, "todo", { phase: "設計" }), task(3, "todo")], order),
    );
    expect(r.chips.map((c) => c.kind)).toEqual(["ok", "cur", "empty"]);
    expect(r.unset).toBe(1);
  });
  it("工程が 1 件もなければ未設定の表示、タスクがなければ出さない", () => {
    expect(phaseRow([task(1, "todo")], order)?.none).toBe("工程: 未設定（1 件）");
    expect(phaseRow([], order)).toBeNull();
  });
});

describe("store.py の補助", () => {
  it("leafTasks は中止を除いた末端を返す", () => {
    const idx = idxOf([
      task(1, "todo"),
      task(2, "done", { parent: "T-1" }),
      task(3, "todo", { parent: "T-1" }),
      task(4, "canceled", { parent: "T-1" }),
      task(5, "todo", { parent: "T-3" }),
    ]);
    expect(leafTasks("T-1", idx, childrenMap(idx)).map((t) => t.id)).toEqual(["T-2", "T-5"]);
    expect(leafTasks("T-2", idx, childrenMap(idx)).map((t) => t.id)).toEqual(["T-2"]);
  });
  it("blockingCounts は終わっていない依存先ごとに、閉じていないタスクの数を数える", () => {
    const idx = idxOf([
      task(1, "todo"),
      task(2, "todo", { depends_on: ["T-1"] }),
      task(3, "todo", { depends_on: ["T-1"] }),
      task(4, "done", { depends_on: ["T-1"] }),
    ]);
    expect(blockingCounts(idx).get("T-1")).toBe(2);
  });
  it("topoOrder は依存先を先に並べる", () => {
    const o = topoOrder(
      new Map([
        ["a", ["b"]],
        ["b", ["c"]],
        ["c", []],
      ]),
    );
    expect(o).toEqual(["c", "b", "a"]);
  });
  it("taskUrl は http(s) の最初のリンクだけ", () => {
    expect(taskUrl(task(1, "todo", { links: ["javascript:alert(1)", "https://example.com/x"] }))).toBe(
      "https://example.com/x",
    );
    expect(taskUrl(task(1, "todo", { links: ["javascript:alert(1)"] }))).toBeNull();
  });
  it("clip は全角を 1 文字分、半角を 6 割で数えて切る", () => {
    expect(clip("あいうえお", 25, 12)).toBe("あい…");
    expect(clip("abc", 100, 12)).toBe("abc");
  });
});
