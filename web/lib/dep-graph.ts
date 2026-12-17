// 依存関係の図の配置（render.py の components / graph_svg の移植）。DOM を使わない。
import { type Index, taskNum } from "./model";

export const NODE_W = 300;
export const NODE_H = 54;
export const COL_GAP = 70;
export const ROW_GAP = 10;
export const PAD = 8;

/** depends_on でつながったタスクのまとまり（弱連結成分）。 */
export function components(idx: Index): string[][] {
  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (!adj.has(a)) adj.set(a, new Set());
    (adj.get(a) as Set<string>).add(b);
  };
  for (const t of idx.values()) {
    for (const d of t.depends_on) {
      if (!idx.has(d)) continue;
      link(t.id, d);
      link(d, t.id);
    }
  }
  const seen = new Set<string>();
  const comps: string[][] = [];
  for (const start of [...adj.keys()].sort((a, b) => taskNum(a) - taskNum(b))) {
    if (seen.has(start)) continue;
    const comp: string[] = [];
    const stack = [start];
    seen.add(start);
    while (stack.length) {
      const n = stack.pop() as string;
      comp.push(n);
      for (const m of adj.get(n) ?? []) {
        if (!seen.has(m)) {
          seen.add(m);
          stack.push(m);
        }
      }
    }
    comps.push(comp);
  }
  return comps;
}

export type GraphEdge = { from: string; to: string; x1: number; y1: number; x2: number; y2: number };
export type GraphLayout = {
  width: number;
  height: number;
  pos: Map<string, [number, number]>;
  edges: GraphEdge[];
};

/** 列は「依存の鎖の長さ」。再帰せずに深さを決める（深い鎖でも止まらない）。 */
export function layoutGraph(comp: string[], idx: Index): GraphLayout {
  const layer = new Map<string, number>();
  const visiting = new Set<string>();
  for (const root of comp) {
    const stack = [root];
    while (stack.length) {
      const n = stack[stack.length - 1];
      if (layer.has(n)) {
        stack.pop();
        continue;
      }
      const deps = (idx.get(n)?.depends_on ?? []).filter((d) => idx.has(d));
      visiting.add(n);
      // 循環していても止まる（循環はサーバーが断る）。訪問中のものは深さを数えない。
      const pending = deps.filter((d) => !layer.has(d) && !visiting.has(d));
      if (pending.length) {
        stack.push(...pending);
        continue;
      }
      layer.set(n, 1 + Math.max(-1, ...deps.map((d) => layer.get(d) ?? -1)));
      visiting.delete(n);
      stack.pop();
    }
  }
  const cols = new Map<number, string[]>();
  for (const n of comp) {
    const c = layer.get(n) as number;
    cols.set(c, [...(cols.get(c) ?? []), n]);
  }
  const pos = new Map<string, [number, number]>();
  for (const [c, nodes] of cols) {
    nodes.sort((a, b) => {
      const sa = idx.get(a)?.initiative ?? "";
      const sb = idx.get(b)?.initiative ?? "";
      return sa === sb ? taskNum(a) - taskNum(b) : sa < sb ? -1 : 1;
    });
    nodes.forEach((n, r) => {
      pos.set(n, [PAD + c * (NODE_W + COL_GAP), PAD + r * (NODE_H + ROW_GAP)]);
    });
  }
  const width = PAD * 2 + cols.size * NODE_W + (cols.size - 1) * COL_GAP;
  const height = PAD * 2 + Math.max(...[...cols.values()].map((v) => v.length)) * (NODE_H + ROW_GAP) - ROW_GAP;
  const edges: GraphEdge[] = [];
  for (const n of comp) {
    for (const d of idx.get(n)?.depends_on ?? []) {
      const pd = pos.get(d);
      const pn = pos.get(n);
      if (!pd || !pn) continue;
      edges.push({ from: d, to: n, x1: pd[0] + NODE_W, y1: pd[1] + NODE_H / 2, x2: pn[0], y2: pn[1] + NODE_H / 2 });
    }
  }
  return { width, height, pos, edges };
}
