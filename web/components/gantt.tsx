import { useMemo, useRef, useState } from "react";
import type { Initiative, Milestone } from "../../shared/types";
import { useCompact } from "../hooks/use-compact";
import { dayToIso } from "../lib/dates";
import { FONT, GROUP_H, type Group, ganttViews, HEAD_H, LABEL_W, layoutGantt, PHASE_W } from "../lib/gantt";
import { clip, type Index } from "../lib/model";
import type { Slot } from "../lib/schedule";
import { CompactGantt } from "./gantt-compact";
import { MilestoneDialog } from "./milestone-dialog";
import { Button } from "./ui/button";

type Props = {
  groups: Group[];
  idx: Index;
  slots: Map<string, Slot>;
  base: number;
  order: string[];
  milestones: Milestone[];
  titleOf: (slug: string) => string;
  onMilestone: (m: Milestone) => void;
};

function GanttSvg({ groups, idx, slots, base, order, milestones, titleOf, onMilestone }: Props) {
  // たたんだ行（子を隠す）。依存の矢印は見えている祖先の行へつなぎ直される。
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const layout = useMemo(
    () => layoutGantt(groups, idx, slots, base, order, folded, undefined, milestones.length ? milestones : null),
    [groups, idx, slots, base, order, folded, milestones],
  );
  const headRef = useRef<HTMLDivElement>(null);
  const toggle = (id: string) =>
    setFolded((f) => {
      const n = new Set(f);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  if (layout.empty) return <p className="empty">表示するタスクはありません</p>;
  const { width, height, days } = layout;
  const bodyH = height - HEAD_H;
  return (
    <>
      {/* 目盛りは縦に流れても見えるよう本体の横スクロールの外で上に貼り付け、横位置だけを本体に合わせる。 */}
      <div className="ghead-stick" ref={headRef}>
        <svg className="gantt" viewBox={`0 0 ${width} ${HEAD_H}`} width={width} height={HEAD_H} aria-hidden="true">
          <line className="split" x1={LABEL_W} y1={0} x2={LABEL_W} y2={HEAD_H} />
          {days.map((d) => (
            <g key={d.iso}>
              {d.month && (
                <text className="mon" x={d.x + 2} y={13}>
                  {d.month}
                </text>
              )}
              <text className={`day${d.weekend ? " we" : ""}`} x={d.x + 15} y={34} textAnchor="middle">
                {d.day}
                <title>{`${d.iso}（${d.wd}）`}</title>
              </text>
            </g>
          ))}
          <line className="today" x1={layout.todayX} y1={18} x2={layout.todayX} y2={HEAD_H} />
          <text className="today-l" x={layout.todayX + 3} y={13}>
            今日
          </text>
        </svg>
      </div>
      <div
        className="scroll"
        onScroll={(e) => {
          if (headRef.current) headRef.current.scrollLeft = e.currentTarget.scrollLeft;
        }}
      >
        {/* 本体は目盛りと同じ座標のまま、目盛りの高さの分だけ上を切って描く。 */}
        {/* biome-ignore lint/a11y/useSemanticElements: SVG 内のリンクを公開するグループであり、HTML の fieldset は使えない */}
        <svg
          className="gantt"
          viewBox={`0 ${HEAD_H} ${width} ${bodyH}`}
          width={width}
          height={bodyH}
          role="group"
          aria-label="ガントチャート"
        >
          <defs>
            <marker id="g-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M0,0 L10,5 L0,10 z" className="arrowhead" />
            </marker>
          </defs>
          <line className="split" x1={LABEL_W} y1={HEAD_H} x2={LABEL_W} y2={height} />
          {days.map(
            (d) => d.weekend && <rect key={d.iso} className="wkend" x={d.x} y={HEAD_H} width={30} height={bodyH} />,
          )}
          {layout.marks && (
            <g className="grow">
              <rect className="ghead" x={0} y={layout.marks.y} width={width} height={GROUP_H} />
              <text className="gtitle" x={8} y={layout.marks.y + 21}>
                マイルストーン
              </text>
            </g>
          )}
          {layout.groups.map((g) => (
            <g key={g.title} className="grow">
              <rect className="ghead" x={0} y={g.y} width={width} height={GROUP_H} />
              <text className="gtitle" x={8} y={g.y + 21}>
                {g.title}
              </text>
            </g>
          ))}
          <line className="today" x1={layout.todayX} y1={HEAD_H} x2={layout.todayX} y2={height} />
          {layout.marks?.rows.map(({ milestone: m, ...r }) => (
            // biome-ignore lint/a11y/useSemanticElements: SVG の中なので button 要素は使えない
            <g
              key={m.id}
              className="row mark"
              data-id={m.id}
              role="button"
              tabIndex={0}
              aria-label={`${m.date} ${m.name}（${titleOf(m.initiative)}）を変更する`}
              onClick={() => onMilestone(m)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                onMilestone(m);
              }}
            >
              <title>{`${m.id} ${m.name}\n${titleOf(m.initiative)}\n${m.date}`}</title>
              <rect className="hit" x={0} y={r.y} width={width} height={30} />
              <text className="lbl" x={22} y={r.textY}>
                {clip(`${r.path ? "" : `${m.date} `}${m.name}（${titleOf(m.initiative)}）`, LABEL_W - 36, FONT)}
              </text>
              {r.path && <path className="ms" d={r.path} />}
              <text className="ms-t" x={r.text.x} y={r.textY} textAnchor={r.text.anchor}>
                {r.text.body}
              </text>
            </g>
          ))}
          {layout.deps.map((d) => (
            <path
              key={`${d.from}-${d.to}`}
              className={`dep${d.wait ? " wait" : ""}${d.far ? " far" : ""}`}
              d={d.path}
              markerEnd="url(#g-arrow)"
            >
              <title>{`${d.from} → ${d.to}`}</title>
            </path>
          ))}
          {layout.rows.map((r) => {
            // バーは外部リンクの有無によらず同じ詳細を開き、関連する URL は ↗ から開く。
            const detail = `#task=${r.id}`;
            return (
              <g key={r.id} className={`row${r.hasKids ? " parent" : ""}`} data-id={r.id}>
                <title>{r.tip}</title>
                <rect className="hit" x={0} y={r.y} width={width} height={30} />
                {r.hasKids && (
                  // biome-ignore lint/a11y/useSemanticElements: SVG の中なので button 要素は使えない
                  <text
                    className="tog"
                    x={r.indent}
                    y={r.textY}
                    role="button"
                    tabIndex={0}
                    aria-label="子をたたむ・ひらく"
                    onClick={() => toggle(r.id)}
                    onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && toggle(r.id)}
                  >
                    {r.folded ? "▶" : "▼"}
                  </text>
                )}
                <a href={detail}>
                  <text className={`lbl s-${r.state}`} x={r.indent + 14} y={r.textY}>
                    {r.mark}
                    <tspan className="tid">{r.id}</tspan> {r.label}
                  </text>
                </a>
                {r.url && (
                  <a href={r.url} target="_blank" rel="noopener" aria-label={`${r.id} の外部リンクを開く`}>
                    <text className="ext" x={LABEL_W - PHASE_W - 24} y={r.textY}>
                      ↗<title>{r.url}</title>
                    </text>
                  </a>
                )}
                {r.phase && (
                  <>
                    <rect
                      className={`ph-tag ph-${r.phase.index}`}
                      x={LABEL_W - PHASE_W - 6}
                      y={r.y + 6}
                      width={PHASE_W}
                      height={18}
                      rx={9}
                    />
                    <text className="ph-t" x={LABEL_W - PHASE_W - 6 + PHASE_W / 2} y={r.textY - 1} textAnchor="middle">
                      {r.phase.name}
                    </text>
                  </>
                )}
                <a href={detail} aria-label={`${r.id} の詳細を開く`}>
                  {r.bar.kind === "rect" ? (
                    <rect
                      className={r.barClass}
                      x={r.bar.x}
                      y={r.bar.y}
                      width={r.bar.width}
                      height={r.bar.height}
                      rx={3}
                    />
                  ) : (
                    <path className={`${r.barClass} ${r.bar.kind}`} d={r.bar.path} />
                  )}
                </a>
                {r.due && <path className={`due${r.due.late ? " late" : ""}`} d={r.due.path} />}
                {r.dueOut.right && (
                  <text
                    className={`due-out${r.dueOut.late ? " late" : ""}`}
                    x={layout.edgeRight}
                    y={r.textY}
                    textAnchor="end"
                  >
                    {r.dueOut.right}
                  </text>
                )}
                {r.dueOut.left && (
                  <text className={`due-out${r.dueOut.late ? " late" : ""}`} x={layout.edgeLeft} y={r.textY}>
                    {r.dueOut.left}
                  </text>
                )}
                {r.note && (
                  <text className={r.note.kind} x={r.note.x} y={r.textY}>
                    {r.note.text}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </>
  );
}

const LEGEND: [string, string][] = [
  ["s-stuck", "止まっている"],
  ["s-running", "動いている"],
  ["s-ready", "次にできる"],
  ["s-idle", "Backlog など"],
  ["s-closed", "閉じた"],
  ["manual", "日付を人が決めた"],
  ["auto", "開始を自動で置いた"],
  ["open", "終わりを自動で見積もった"],
  ["due", "期限"],
  ["ms", "マイルストーン"],
  ["sum", "子をまとめた親"],
];

export function GanttSection({
  active,
  idx,
  slots,
  base,
  order,
  titleOf,
  milestones,
  actor,
  onSaved,
}: {
  active: Initiative[];
  idx: Index;
  slots: Map<string, Slot>;
  base: number;
  order: string[];
  titleOf: (slug: string) => string;
  milestones: Milestone[];
  actor: string;
  onSaved: () => void;
}) {
  const views = useMemo(
    () => ganttViews(active, idx, slots, base, titleOf, milestones),
    [active, idx, slots, base, titleOf, milestones],
  );
  const [editing, setEditing] = useState<Milestone | "new" | null>(null);
  const [sel, setSel] = useState("all");
  const view = views.find((v) => v.key === sel) ?? views[0];
  const compact = useCompact();
  const picker = (
    <label>
      取り組み{" "}
      <select id="gantt-filter" value={view.key} onChange={(e) => setSel(e.target.value)}>
        {views.map((v) => (
          <option key={v.key} value={v.key}>
            {/* 件数は PC の図に出る数。スマホは出す範囲を別に選ぶので付けない */}
            {compact ? v.label : `${v.label}（${v.count}）`}
          </option>
        ))}
      </select>
    </label>
  );
  const add = active.length > 0 && (
    <Button className="create-button" onClick={() => setEditing("new")}>
      マイルストーンを追加
    </Button>
  );
  const dialog = editing && (
    <MilestoneDialog
      milestone={editing === "new" ? null : editing}
      current={editing === "new" ? null : (milestones.find((m) => m.id === editing.id) ?? null)}
      initiatives={active}
      initiative={view.key === "all" ? active[0].id : view.key}
      actor={actor}
      onSaved={onSaved}
      onClose={() => setEditing(null)}
    />
  );
  const legend = (
    <div className="legend">
      {LEGEND.map(([cls, label]) => (
        <span key={cls} className={`lg ${cls}`}>
          <i />
          {label}
        </span>
      ))}
      {!compact &&
        order.map((p, i) => (
          <span key={p} className="lg ph">
            <i className={`ph-${i}`} />
            {p}
          </span>
        ))}
    </div>
  );
  if (compact)
    return (
      <section id="gantt">
        <h2 className="sr-only">ガントチャート</h2>
        <CompactGantt
          groups={view.groups}
          idx={idx}
          slots={slots}
          base={base}
          order={order}
          picker={picker}
          legend={legend}
          milestones={view.milestones}
          titleOf={titleOf}
          onMilestone={setEditing}
          add={add}
        />
        {dialog}
      </section>
    );
  return (
    <section id="gantt">
      <h2>ガントチャート</h2>
      <p className="note">
        日付のないタスクは、今日（{dayToIso(base)}）から依存と見積もり（なければ 1 日）で前に詰めて置いています。
        矢印は先行タスクから後続タスクへ向かい、赤はまだ終わっていない依存です。行にカーソルを置くと詳しく出ます。
        題名とバーを押すとタスクの詳細、↗ は外部リンク（GitHub の Issue・PR など）を開きます。▼ で子をたたみます。
        マイルストーンは、押すと変更と削除ができます。
      </p>
      <div className="gbar">
        {picker} {add}
      </div>
      {legend}
      <div className="gview" key={view.key}>
        <GanttSvg
          groups={view.groups}
          idx={idx}
          slots={slots}
          base={base}
          order={order}
          milestones={view.milestones}
          titleOf={titleOf}
          onMilestone={setEditing}
        />
      </div>
      {dialog}
    </section>
  );
}
