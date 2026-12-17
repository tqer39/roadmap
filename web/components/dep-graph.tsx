import { useId } from "react";
import { components, layoutGraph, NODE_H, NODE_W } from "../lib/dep-graph";
import { blockingCounts, CLOSED, clip, type Index, STATUS_LABEL, type State, stateOf } from "../lib/model";

function GraphSvg({ comp, idx, blocks }: { comp: string[]; idx: Index; blocks: Map<string, number> }) {
  const arrow = `arrow-${useId().replace(/:/g, "")}`;
  const { width, height, pos, edges } = layoutGraph(comp, idx);
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label="依存関係の図">
      <defs>
        <marker
          id={arrow}
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M0,0 L10,5 L0,10 z" className="arrowhead" />
        </marker>
      </defs>
      {edges.map((e) => {
        const mx = (e.x1 + e.x2) / 2;
        const waiting = idx.get(e.from)?.status !== "done" && !CLOSED.has(idx.get(e.to)?.status ?? "");
        return (
          <path
            key={`${e.from}-${e.to}`}
            className={`edge${waiting ? " wait" : ""}`}
            d={`M${e.x1},${e.y1} C${mx},${e.y1} ${mx},${e.y2} ${e.x2},${e.y2}`}
            markerEnd={`url(#${arrow})`}
          />
        );
      })}
      {comp.map((n) => {
        const t = idx.get(n);
        const p = pos.get(n);
        if (!t || !p) return null;
        const [x, y] = p;
        const nb = blocks.get(n);
        return (
          <g key={n} className={`node s-${stateOf(t, idx)}`}>
            <title>
              {`${n} ${t.title}\n${t.initiative} / ${STATUS_LABEL[t.status]}${t.blocked_reason ? `\n${t.blocked_reason}` : ""}`}
            </title>
            <rect x={x} y={y} width={NODE_W} height={NODE_H} rx={6} />
            <text className="nid" x={x + 8} y={y + 19}>
              {n} · {STATUS_LABEL[t.status]}
            </text>
            {nb ? (
              <text className="nb" x={x + NODE_W - 6} y={y + 19} textAnchor="end">
                {nb} 件を止めている
              </text>
            ) : null}
            <text className="nt" x={x + 8} y={y + 41}>
              {clip(t.title, NODE_W - 24, 14)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

const LEGEND: [State, string][] = [
  ["stuck", "止まっている"],
  ["running", "動いている"],
  ["ready", "次にできる"],
  ["idle", "Backlog など"],
  ["closed", "閉じた"],
];

export function DepGraphSection({ idx }: { idx: Index }) {
  const blocks = blockingCounts(idx);
  const live: React.ReactNode[] = [];
  const closed: React.ReactNode[] = [];
  for (const comp of components(idx)) {
    const open = comp.filter((n) => !CLOSED.has(idx.get(n)?.status ?? "")).length;
    const slugs = [...new Set(comp.map((n) => idx.get(n)?.initiative ?? ""))].sort();
    const block = (
      <div className="graph" key={comp[0]}>
        <h4>
          {slugs.join(", ")}{" "}
          <span className="n">
            {comp.length} 件・開いている {open} 件
          </span>
        </h4>
        <div className="scroll">
          <GraphSvg comp={comp} idx={idx} blocks={blocks} />
        </div>
      </div>
    );
    (open ? live : closed).push(block);
  }
  return (
    <section id="deps">
      <h2>依存関係</h2>
      <p className="note">左から右へ「先に終える → 後でできる」。赤い線はまだ終わっていない依存です。</p>
      <div className="legend">
        {LEGEND.map(([k, label]) => (
          <span key={k} className={`lg s-${k}`}>
            <i />
            {label}
          </span>
        ))}
      </div>
      {live.length ? live : <p>開いている依存はありません</p>}
      {closed.length > 0 && (
        <details>
          <summary>すべて閉じた依存のまとまり {closed.length} 件</summary>
          {closed}
        </details>
      )}
    </section>
  );
}
