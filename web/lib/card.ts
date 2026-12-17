// 取り組みのカードの組み立て（render.py の card / phase_row / render の集計の移植）。
import type { Initiative, Task } from "../../shared/types";
import { childrenMap, progress } from "../../worker/ops/graph";
import { CLOSED, type Index, type State, stateOf } from "./model";

export const MAX_NEST = 6; // カードでこれより深い段は字下げを増やさない
export const URGENCY = ["stuck", "running", "ready", "idle"] as const; // 親子のまとまりを、どの欄に出すかの優先順
export type Urgency = (typeof URGENCY)[number];

export type Chip = { phase: string; index: number; done: number; count: number; kind: "empty" | "cur" | "ok" | "" };
export type PhaseRow = { none: string | null; chips: Chip[]; unset: number };

/** 工程ごとの「done/件数」。最初のまだ終わっていない工程を「いま」として目立たせる。 */
export function phaseRow(tasks: Task[], order: string[]): PhaseRow | null {
  const live = tasks.filter((t) => t.status !== "canceled");
  const unset = live.filter((t) => !t.phase).length;
  if (unset === live.length) return live.length ? { none: `工程: 未設定（${unset} 件）`, chips: [], unset } : null;
  const current = order.find((p) => live.some((t) => t.phase === p && t.status !== "done")) ?? null;
  const chips = order.map((p, index): Chip => {
    const mine = live.filter((t) => t.phase === p);
    if (!mine.length) return { phase: p, index, done: 0, count: 0, kind: "empty" };
    const done = mine.filter((t) => t.status === "done").length;
    return {
      phase: p,
      index,
      done,
      count: mine.length,
      kind: p === current ? "cur" : done === mine.length ? "ok" : "",
    };
  });
  return { none: null, chips, unset };
}

export type CardModel = {
  initiative: Initiative;
  tasks: Task[];
  openCount: number;
  done: number;
  total: number;
  pct: number;
  /** 同じカードで開いているタスクの id（子を入れ子で出すかの判定に使う） */
  shown: Set<string>;
  groups: Record<Urgency, Task[]>;
  phases: PhaseRow | null;
};

export function cardModel(ini: Initiative, tasks: Task[], idx: Index, order: string[]): CardModel {
  const kids = childrenMap(idx);
  const open = tasks.filter((t) => !CLOSED.has(t.status));
  const { done, total } = progress(tasks, idx);
  const pct = total ? Math.round((done * 100) / total) : 0;
  // 子は親の下に入れ子で出す。欄（いま動いている など）は、まとまりの中で最も急ぐ状態で決める。
  const shown = new Set(open.map((t) => t.id));
  const roots = open.filter((t) => !(t.parent && shown.has(t.parent)));

  const urgency = (t: Task): Urgency => {
    const states = new Set<State>();
    const stack = [t.id];
    while (stack.length) {
      const n = stack.pop() as string;
      states.add(stateOf(idx.get(n) as Task, idx));
      stack.push(...(kids.get(n) ?? []).filter((k) => shown.has(k)));
    }
    return URGENCY.find((k) => states.has(k)) as Urgency;
  };
  const groups = { stuck: [], running: [], ready: [], idle: [] } as Record<Urgency, Task[]>;
  for (const t of roots) groups[urgency(t)].push(t);
  return {
    initiative: ini,
    tasks,
    openCount: open.length,
    done,
    total,
    pct,
    shown,
    groups,
    phases: phaseRow(tasks, order),
  };
}

/** 取り組みの並び: 動く・止まる・次にできるタスクの多い順、同数なら id 順。 */
export function sortInitiatives(inis: Initiative[], idx: Index): Initiative[] {
  const hot = new Map<string, number>();
  for (const t of idx.values()) {
    if (["running", "stuck", "ready"].includes(stateOf(t, idx)))
      hot.set(t.initiative, (hot.get(t.initiative) ?? 0) + 1);
  }
  return [...inis].sort(
    (a, b) => (hot.get(b.id) ?? 0) - (hot.get(a.id) ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export const isActive = (i: Initiative): boolean => i.status === "active" || i.status === "paused";

export function stats(inis: Initiative[], idx: Index) {
  const open = [...idx.values()].filter((t) => !CLOSED.has(t.status));
  const count = (k: State) => open.filter((t) => stateOf(t, idx) === k).length;
  return {
    active: inis.filter(isActive).length,
    running: count("running"),
    stuck: count("stuck"),
    ready: count("ready"),
    open: open.length,
  };
}
