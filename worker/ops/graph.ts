// 依存と親子の検証、派生した状態（src/roadmap/store.py から移したもの）。
// 深い鎖でも止まらないよう再帰を使わない。
import type { Task } from "../../shared/types";

export type Index = Map<string, Task>;
type Edges = Map<string, string[]>;

/** グラフから循環を 1 つ探して、その経路を返す。 */
export function findCycle(edges: Edges): string[] | null {
  const state = new Map<string, 1 | 2>(); // 1: 探索中, 2: 済み
  for (const root of edges.keys()) {
    if (state.has(root)) continue;
    const path = [root];
    const todo = [(edges.get(root) ?? [])[Symbol.iterator]()];
    state.set(root, 1);
    while (todo.length) {
      const next = todo[todo.length - 1].next();
      if (next.done) {
        state.set(path.pop() as string, 2);
        todo.pop();
        continue;
      }
      const m = next.value;
      if (state.get(m) === 1) return [...path.slice(path.indexOf(m)), m];
      if (!state.has(m)) {
        state.set(m, 1);
        path.push(m);
        todo.push((edges.get(m) ?? [])[Symbol.iterator]());
      }
    }
  }
  return null;
}

/** 祖先（近い順）。循環していても止まる（循環は validate で別に報告する）。 */
export function ancestors(id: string, idx: Index): string[] {
  const out: string[] = [];
  const seen = new Set([id]);
  let p = idx.get(id)?.parent;
  while (p && idx.has(p) && !seen.has(p)) {
    out.push(p);
    seen.add(p);
    p = idx.get(p)?.parent;
  }
  return out;
}

export function childrenMap(idx: Index): Map<string, string[]> {
  const kids = new Map<string, string[]>();
  for (const t of idx.values()) {
    if (t.parent && idx.has(t.parent)) kids.set(t.parent, [...(kids.get(t.parent) ?? []), t.id]);
  }
  return kids;
}

/** 参照と循環の検証。エラーの文のリストを返す（空なら通る）。 */
export function validateGraph(idx: Index): string[] {
  const errors: string[] = [];
  for (const t of idx.values()) {
    const refs: [string, string][] = [
      ...t.depends_on.map((r): [string, string] => ["depends_on", r]),
      ...t.related.map((r): [string, string] => ["related", r]),
    ];
    if (t.parent) refs.push(["parent", t.parent]);
    if (t.duplicate_of) refs.push(["duplicate_of", t.duplicate_of]);
    for (const [key, ref] of refs) {
      if (ref === t.id) errors.push(`${t.id}: ${key} に自分自身を指定しています`);
      else if (!idx.has(ref)) errors.push(`${t.id}: ${key} の ${ref} が存在しません`);
    }
  }
  if (errors.length) return errors;

  const deps: Edges = new Map([...idx.values()].map((t) => [t.id, t.depends_on]));
  let cycle = findCycle(deps);
  if (cycle) errors.push(`depends_on が循環しています: ${cycle.join(" -> ")}`);
  const parents: Edges = new Map([...idx.values()].filter((t) => t.parent).map((t) => [t.id, [t.parent as string]]));
  cycle = findCycle(parents);
  if (cycle) {
    errors.push(`parent が循環しています: ${cycle.join(" -> ")}`);
    return errors;
  }

  // 親子と依存を合わせても循環しないこと。子は親の依存を待ち、親は子が全部終わるまで
  // 終わらないので、これが回ると日程が決まらない。
  const anc = new Map([...idx.keys()].map((id) => [id, ancestors(id, idx)]));
  for (const t of idx.values()) {
    for (const d of t.depends_on) {
      if (anc.get(t.id)?.includes(d) || anc.get(d)?.includes(t.id)) {
        errors.push(`${t.id}: 親子の間で depends_on は張れません（${d}）`);
      }
    }
  }
  if (errors.length) return errors;
  const kids = childrenMap(idx);
  const combined: Edges = new Map();
  for (const id of idx.keys()) {
    const own = [id, ...(anc.get(id) ?? [])].flatMap((a) => deps.get(a) ?? []);
    combined.set(id, [...own, ...(kids.get(id) ?? [])]);
  }
  cycle = findCycle(combined);
  if (cycle) errors.push(`depends_on と parent を合わせると循環しています: ${cycle.join(" -> ")}`);
  return errors;
}

/** 待つ依存: 自分の depends_on と、祖先の depends_on（子は親が待つものも待つ）。 */
export function effectiveDeps(t: Task, idx: Index): string[] {
  const out: string[] = [];
  for (const a of [t, ...ancestors(t.id, idx).map((id) => idx.get(id) as Task)]) {
    for (const d of a.depends_on) if (idx.has(d) && !out.includes(d)) out.push(d);
  }
  return out;
}

export function unmetDeps(t: Task, idx: Index): string[] {
  return effectiveDeps(t, idx).filter((d) => idx.get(d)?.status !== "done");
}

const isClosed = (t: Task) => t.status === "done" || t.status === "canceled";

/** 止まっている: 閉じておらず、人・外部待ちの理由があるか、依存が終わっていない。 */
export function isStuck(t: Task, idx: Index): boolean {
  return !isClosed(t) && (Boolean(t.blocked_reason) || unmetDeps(t, idx).length > 0);
}

/** 次にできる: todo で、依存が全部 done、待ちの理由もない。 */
export function isReady(t: Task, idx: Index): boolean {
  return t.status === "todo" && !t.blocked_reason && unmetDeps(t, idx).length === 0;
}

/** 進み具合（done の件数, 全件）。親と子を二重に数えないよう末端だけを数える。 */
export function progress(tasks: Task[], idx: Index): { done: number; total: number } {
  const kids = childrenMap(idx);
  const ends = tasks.filter(
    (t) => t.status !== "canceled" && !(kids.get(t.id) ?? []).some((k) => idx.get(k)?.status !== "canceled"),
  );
  return { done: ends.filter((t) => t.status === "done").length, total: ends.length };
}

/** id の子孫（深さ優先、自分を含まない）。 */
export function descendants(id: string, idx: Index): string[] {
  const kids = childrenMap(idx);
  const out: string[] = [];
  const stack = [...(kids.get(id) ?? [])].reverse();
  while (stack.length) {
    const n = stack.pop() as string;
    out.push(n);
    stack.push(...[...(kids.get(n) ?? [])].reverse());
  }
  return out;
}

export const taskNumber = (id: string) => Number(id.slice(2));
