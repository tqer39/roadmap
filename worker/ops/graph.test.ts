// tests/test_roadmap.py の検証と派生した状態の観点を、操作の層の純粋な関数で確かめる。
import { describe, expect, it } from "vitest";
import type { Task } from "../../shared/types";
import { effectiveDeps, findCycle, type Index, isReady, progress, validateGraph } from "./graph";

function task(id: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    initiative: "a",
    title: id,
    status: "todo",
    blocked_reason: null,
    environment: null,
    phase: null,
    start: null,
    due: null,
    estimate: null,
    completed: null,
    parent: null,
    duplicate_of: null,
    depends_on: [],
    related: [],
    links: [],
    handoff: null,
    notes: null,
    version: 1,
    updated_by: null,
    updated_at: null,
    ...extra,
  };
}
const index = (...ts: Task[]): Index => new Map(ts.map((t) => [t.id, t]));

describe("findCycle", () => {
  it("循環の経路を返し、無ければ null", () => {
    expect(
      findCycle(
        new Map([
          ["a", ["b"]],
          ["b", ["c"]],
          ["c", ["a"]],
        ]),
      ),
    ).toEqual(["a", "b", "c", "a"]);
    expect(findCycle(new Map([["a", ["b"]]]))).toBeNull();
  });

  it("深い鎖でも止まらない（再帰を使わない）", () => {
    const n = 20000;
    const edges = new Map(Array.from({ length: n }, (_, i) => [`n${i}`, i + 1 < n ? [`n${i + 1}`] : []]));
    expect(findCycle(edges)).toBeNull();
  });
});

describe("validateGraph", () => {
  it("依存の循環と、存在しない参照を報告する", () => {
    expect(validateGraph(index(task("T-1", { depends_on: ["T-2"] }), task("T-2", { depends_on: ["T-1"] })))).toEqual([
      "depends_on が循環しています: T-1 -> T-2 -> T-1",
    ]);
    expect(validateGraph(index(task("T-1", { depends_on: ["T-9"] })))).toEqual([
      "T-1: depends_on の T-9 が存在しません",
    ]);
    expect(validateGraph(index(task("T-1", { parent: "T-1" })))).toEqual(["T-1: parent に自分自身を指定しています"]);
  });

  it("親の循環を報告する", () => {
    expect(validateGraph(index(task("T-1", { parent: "T-2" }), task("T-2", { parent: "T-1" })))).toEqual([
      "parent が循環しています: T-1 -> T-2 -> T-1",
    ]);
  });

  it("親子の間の依存を断る", () => {
    const errs = validateGraph(index(task("T-1"), task("T-2", { parent: "T-1", depends_on: ["T-1"] })));
    expect(errs).toEqual(["T-2: 親子の間で depends_on は張れません（T-1）"]);
  });

  it("依存と親子を合わせた循環を断る（子が親の依存を待つ）", () => {
    // T-3 は T-1 の子。T-1 は T-2 を待ち、T-2 は T-3 を待つ → 回る。
    const errs = validateGraph(
      index(task("T-1", { depends_on: ["T-2"] }), task("T-2", { depends_on: ["T-3"] }), task("T-3", { parent: "T-1" })),
    );
    expect(errs[0]).toMatch(/^depends_on と parent を合わせると循環しています/);
  });

  it("深い親の鎖でも止まらない", () => {
    const n = 1100;
    const ts = Array.from({ length: n }, (_, i) => task(`T-${i + 1}`, { parent: i ? `T-${i}` : null }));
    expect(validateGraph(index(...ts))).toEqual([]);
  });
});

describe("派生した状態", () => {
  it("次にできるのは、依存が全部 done で待ちの理由のない todo だけ", () => {
    const idx = index(
      task("T-1", { status: "done" }),
      task("T-2", { status: "in_progress" }),
      task("T-3", { depends_on: ["T-1"] }),
      task("T-4", { depends_on: ["T-1", "T-2"] }),
      task("T-5", { blocked_reason: "返事待ち" }),
    );
    expect([...idx.values()].filter((t) => isReady(t, idx)).map((t) => t.id)).toEqual(["T-3"]);
  });

  it("子は祖先の依存も待つ", () => {
    const idx = index(task("T-1"), task("T-2", { depends_on: ["T-1"] }), task("T-3", { parent: "T-2" }));
    expect(effectiveDeps(idx.get("T-3") as Task, idx)).toEqual(["T-1"]);
    expect(isReady(idx.get("T-3") as Task, idx)).toBe(false);
  });

  it("進み具合は末端だけを数え、中止を除く", () => {
    const idx = index(
      task("T-1"),
      task("T-2", { parent: "T-1", status: "done" }),
      task("T-3", { parent: "T-1" }),
      task("T-4", { parent: "T-1", status: "canceled" }),
      task("T-5", { status: "done" }),
    );
    expect(progress([...idx.values()], idx)).toEqual({ done: 2, total: 3 });
  });
});
