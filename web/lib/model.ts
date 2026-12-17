// 画面の共通の部品（render.py と store.py の派生した状態のうち、worker/ops/graph.ts にないもの）。
import type { Task } from "../../shared/types";
import { type Index, isReady, isStuck, unmetDeps } from "../../worker/ops/graph";

export type { Index };

export const STATUS_LABEL: Record<string, string> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "進行中",
  in_review: "レビュー中",
  done: "完了",
  canceled: "中止",
};

export const CLOSED = new Set(["done", "canceled"]);
export const RUNNING = new Set(["in_progress", "in_review"]);

export type State = "closed" | "stuck" | "running" | "ready" | "idle";

export const taskNum = (id: string): number => Number(id.slice(2));

/** 親子の並びと表示が安定するよう、番号順に並べて索引にする（サーバーの返す順に頼らない）。 */
export function buildIndex(tasks: Task[]): Index {
  const sorted = [...tasks].sort((a, b) => taskNum(a.id) - taskNum(b.id));
  return new Map(sorted.map((t) => [t.id, t]));
}

/** 表示上の状態。色分けと絞り込みに使う。 */
export function stateOf(t: Task, idx: Index): State {
  if (CLOSED.has(t.status)) return "closed";
  if (isStuck(t, idx)) return "stuck";
  if (RUNNING.has(t.status)) return "running";
  if (isReady(t, idx)) return "ready";
  return "idle";
}

/** tid の下の末端のタスク（中止を除く）。子のないタスクはそれ自身。 */
export function leafTasks(tid: string, idx: Index, kids: Map<string, string[]>): Task[] {
  const out: Task[] = [];
  const stack = [tid];
  while (stack.length) {
    const n = stack.pop() as string;
    const live = (kids.get(n) ?? []).filter((k) => idx.get(k)?.status !== "canceled");
    if (live.length) stack.push(...[...live].reverse());
    else out.push(idx.get(n) as Task);
  }
  return out;
}

/** topo_order: 先に済ませるもの（edges の先）が前に来る順。循環しない前提（サーバーが検証済み）。 */
export function topoOrder(edges: Map<string, string[]>): string[] {
  const done = new Set<string>();
  const order: string[] = [];
  for (const root of edges.keys()) {
    if (done.has(root)) continue;
    done.add(root);
    const stack: [string, Iterator<string>][] = [[root, (edges.get(root) ?? [])[Symbol.iterator]()]];
    while (stack.length) {
      const [n, it] = stack[stack.length - 1];
      const m = it.next();
      if (m.done) {
        order.push(n);
        stack.pop();
      } else if (!done.has(m.value)) {
        done.add(m.value);
        stack.push([m.value, (edges.get(m.value) ?? [])[Symbol.iterator]()]);
      }
    }
  }
  return order;
}

/** 閉じていないタスクを何件止めているか（終わっていない依存先ごと）。 */
export function blockingCounts(idx: Index): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of idx.values()) {
    if (CLOSED.has(t.status)) continue;
    for (const d of unmetDeps(t, idx)) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return counts;
}

/** リンクにできる URL か。javascript: などを href に出さないため http(s) だけを通す。 */
export const isHttpUrl = (u: string): boolean => /^https?:\/\//i.test(u);

/** 画面でリンクにする URL（links の最初の http(s)）。 */
export function taskUrl(t: Task): string | null {
  return t.links.find(isHttpUrl) ?? null;
}

/** SVG の text は折り返さないので、全角は 1 文字 size、半角はその 6 割と見積もって切り詰める。 */
export function clip(text: string, maxPx: number, size = 12): string {
  let width = 0;
  let i = 0;
  const chars = Array.from(text);
  for (const ch of chars) {
    width += (ch.codePointAt(0) as number) < 0x2e80 ? size * 0.6 : size;
    if (width > maxPx) return `${chars.slice(0, i).join("")}…`;
    i++;
  }
  return text;
}

export const textWidth = (text: string, size = 12): number =>
  Array.from(text).reduce((w, c) => w + ((c.codePointAt(0) as number) < 0x2e80 ? size * 0.6 : size), 0);
