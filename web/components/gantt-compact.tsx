import { Fragment, type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Milestone } from "../../shared/types";
import { dayToIso } from "../lib/dates";
import {
  compactGeometry,
  type GanttDay,
  type GanttScope,
  type Group,
  inScope,
  layoutGantt,
  RECENT_DAYS,
} from "../lib/gantt";
import { type Index, type State, stateOf } from "../lib/model";
import type { Slot } from "../lib/schedule";

const SCOPES: [GanttScope, string][] = [
  ["running", "動いている"],
  ["stuck", "止まっている"],
  ["ready", "次にできる"],
  ["open", "未完了すべて"],
  ["all", "最近の完了も"],
];
const SCALES = [
  ["日", 24],
  ["週", 12],
  ["月", 4],
] as const;
const HEAD = 38;
const TODAY_AT = 0.2; // 今日の線を置く位置。少し前の経過も見えるよう、左端から 2 割にする

/** 目盛りに日付を書く日。詰まる幅では月曜だけ、さらに狭ければ月の 1 日と 15 日だけにする。 */
export function isTick(d: GanttDay, dayW: number): boolean {
  return dayW * 7 >= 40 ? d.wd === "月" : d.day === 1 || d.day === 15;
}

type Props = {
  groups: Group[];
  idx: Index;
  slots: Map<string, Slot>;
  base: number;
  order: string[];
  picker: ReactNode;
  legend: ReactNode;
  milestones: Milestone[];
  titleOf: (slug: string) => string;
  onMilestone: (m: Milestone) => void;
  add: ReactNode;
};
/** マイルストーンの帯をたたむときの目印。取り組みの id には使えない文字にする */
const MARKS = "#milestones";

/** スマホのガント。題名を棒の上の行に置いて左に固定し、画面の幅をすべて期間に使う。 */
export function CompactGantt({
  groups,
  idx,
  slots,
  base,
  order,
  picker,
  legend,
  milestones,
  titleOf,
  onMilestone,
  add,
}: Props) {
  const [scope, setScope] = useState<GanttScope>("running");
  const [dayW, setDayW] = useState<number>(12);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const slugOf = (g: Group) => idx.get(g[1][0])?.initiative ?? g[0];

  const states = useMemo(() => new Map([...idx.values()].map((t) => [t.id, stateOf(t, idx)])), [idx]);
  const counts = useMemo(() => {
    const m = new Map<string, Record<State, number>>();
    for (const t of idx.values()) {
      const c = m.get(t.initiative) ?? { closed: 0, stuck: 0, running: 0, ready: 0, idle: 0 };
      c[states.get(t.id) as State]++;
      m.set(t.initiative, c);
    }
    return m;
  }, [idx, states]);
  const layout = useMemo(() => {
    const shown = groups.map(([title, tids]): Group => {
      const slug = idx.get(tids[0])?.initiative ?? title;
      return [title, folded.has(slug) ? [] : tids.filter((id) => inScope(scope, states.get(id) as State))];
    });
    const marks = !milestones.length ? null : folded.has(MARKS) ? [] : milestones;
    return layoutGantt(shown, idx, slots, base, order, undefined, compactGeometry(dayW), marks);
  }, [groups, idx, slots, base, order, states, scope, folded, dayW, milestones]);
  const total = (s: GanttScope) =>
    groups.reduce((n, g) => n + g[1].filter((id) => inScope(s, states.get(id) as State)).length, 0);

  const scroll = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  /** TODAY_AT の位置に見えている日（今日からの日数）。範囲・幅・データが変わって軸がずれても保つ。 */
  const anchorDay = useRef(0);
  /** 最後に置いた、または利用者が送った位置。これと違う scroll だけを利用者の操作とみなす。 */
  const placed = useRef({ width: 0, left: 0 });
  const todayX = layout.empty ? 0 : layout.todayX;
  const width = layout.empty ? 0 : layout.width;
  const place = useCallback(() => {
    const el = scroll.current;
    placed.current.width = el?.clientWidth ?? 0;
    if (!el?.clientWidth) return;
    // Safari は文字サイズ（zoom）を変えると cqw が画面幅とずれるので、測った幅を題名の層へ渡す
    el.style.setProperty("--view-w", `${el.clientWidth}px`);
    el.scrollLeft = todayX + anchorDay.current * dayW - el.clientWidth * TODAY_AT;
    // 図が短いとブラウザが位置を切り詰めるので、実際に置かれた値を読み直す
    placed.current.left = el.scrollLeft;
    if (head.current) head.current.scrollLeft = el.scrollLeft;
  }, [todayX, dayW]);
  // カードの表示中は幅が 0 で動かせないので、ガントが見えたとき（と端末を回したとき）にも合わせる。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 図の長さだけが変わったときも、切り詰められた位置を戻す
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    return () => observer.disconnect();
  }, [place, width]);

  if (layout.empty)
    return (
      <>
        {add}
        <p className="empty">表示するタスクはありません</p>
      </>
    );
  const toggle = (slug: string) =>
    setFolded((f) => {
      const n = new Set(f);
      if (!n.delete(slug)) n.add(slug);
      return n;
    });
  const { height, days } = layout;
  const geometry = compactGeometry(dayW);
  return (
    <>
      <div className="gbar">
        {picker}
        <label>
          表示{" "}
          <select value={scope} onChange={(e) => setScope(e.target.value as GanttScope)}>
            {SCOPES.map(([key, label]) => (
              <option key={key} value={key}>
                {label} {total(key)}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="gscale" aria-label="1 日の幅">
          {SCALES.map(([label, w]) => (
            <button type="button" key={label} aria-pressed={dayW === w} onClick={() => setDayW(w)}>
              {label}
            </button>
          ))}
        </fieldset>
        <button
          type="button"
          className="gtoday"
          onClick={() => {
            anchorDay.current = 0;
            place();
          }}
        >
          今日へ
        </button>
        {add}
        <details className="ghelp">
          <summary>見方</summary>
          <p className="note">
            行を押すとタスクの詳細、取り組みの名前を押すとその中をたたみます。日付のないタスクは、今日（
            {dayToIso(base)}
            ）から依存と見積もりで置いています。矢印は先行から後続へ向かい、赤はまだ終わっていない依存です。
            マイルストーンの行は、押すと変更と削除ができます。見出しの「閉じた」は全期間の件数で、図に出すのは最近{" "}
            {RECENT_DAYS} 日に終わったものと、未完了のタスクの依存先・親だけです。
          </p>
          {legend}
        </details>
      </div>
      <p className="note gnone" role="status">
        {total(scope) === 0 && "この表示に当てはまるタスクはありません。「表示」で範囲を変えられます。"}
      </p>
      <div className="gview gcompact">
        <div className="ghead-stick" ref={head}>
          <svg className="gantt" width={width} height={HEAD} aria-hidden="true">
            {days.map(
              (d) =>
                isTick(d, dayW) && (
                  <g key={d.iso}>
                    <line className="split" x1={d.x} y1={20} x2={d.x} y2={HEAD} />
                    <text className="day" x={d.x + 3} y={33}>
                      {`${Number(d.iso.slice(5, 7))}/${d.day}`}
                    </text>
                  </g>
                ),
            )}
            <line className="today" x1={todayX} y1={4} x2={todayX} y2={HEAD} />
            <text className="today-l" x={todayX + 4} y={14}>
              今日
            </text>
          </svg>
        </div>
        <div
          className="scroll"
          ref={scroll}
          onScroll={(e) => {
            const { clientWidth, scrollLeft } = e.currentTarget;
            if (head.current) head.current.scrollLeft = scrollLeft;
            // 図の長さや画面の幅が変わって切り詰められた位置は、見ている日として覚えない
            if (!clientWidth || clientWidth !== placed.current.width || scrollLeft === placed.current.left) return;
            placed.current.left = scrollLeft;
            anchorDay.current = (scrollLeft + clientWidth * TODAY_AT - todayX) / dayW;
          }}
        >
          <div style={{ width, height }}>
            {/* 題名は横に送っても左に残す。行全体が押せるので、細い棒を狙わなくてよい。
                読み上げと Tab の順が画面と揃うよう、見出しのすぐ後にその行を並べる。 */}
            <div className="gnames">
              {layout.marks && (
                <>
                  <button
                    type="button"
                    className="gname-group"
                    style={{ top: layout.marks.y, height: geometry.groupH }}
                    aria-expanded={!folded.has(MARKS)}
                    onClick={() => toggle(MARKS)}
                  >
                    <b>
                      <i aria-hidden="true">{folded.has(MARKS) ? "▶" : "▼"}</i> マイルストーン
                    </b>
                    <span>{milestones.length} 件</span>
                  </button>
                  {layout.marks.rows.map(({ milestone: m, y, path }) => (
                    <button
                      type="button"
                      key={m.id}
                      data-id={m.id}
                      className="gname gmark"
                      style={{ top: y, height: geometry.rowH }}
                      onClick={() => onMilestone(m)}
                    >
                      <span>
                        {m.name}{" "}
                        <small>
                          {!path && `${m.date} `}
                          {titleOf(m.initiative)}
                        </small>
                      </span>
                      <span className="sr-only">{m.date}</span>
                    </button>
                  ))}
                </>
              )}
              {layout.groups.map((g, i) => {
                const slug = slugOf(groups[i]);
                const c = counts.get(slug);
                const end = layout.groups[i + 1]?.y ?? height;
                return (
                  <Fragment key={slug}>
                    <button
                      type="button"
                      className="gname-group"
                      style={{ top: g.y, height: geometry.groupH }}
                      aria-expanded={!folded.has(slug)}
                      onClick={() => toggle(slug)}
                    >
                      <b>
                        <i aria-hidden="true">{folded.has(slug) ? "▶" : "▼"}</i> {g.title}
                      </b>
                      {c && (
                        <span>
                          <em className="s-running">動いている {c.running}</em>
                          <em className="s-stuck">止まっている {c.stuck}</em>
                          <em className="s-ready">次 {c.ready}</em>
                          <em>閉じた {c.closed}</em>
                        </span>
                      )}
                    </button>
                    {layout.rows
                      .filter((r) => r.y > g.y && r.y < end)
                      .map((r) => (
                        <a
                          key={r.id}
                          data-id={r.id}
                          href={`#task=${r.id}`}
                          className={`gname s-${r.state}`}
                          style={{ top: r.y, height: geometry.rowH, paddingLeft: r.indent }}
                        >
                          <span>
                            {r.mark}
                            <small>{r.id}</small> {idx.get(r.id)?.title}
                          </span>
                          <span className="sr-only">{r.tip.split("\n").slice(1).join("、")}</span>
                        </a>
                      ))}
                  </Fragment>
                );
              })}
            </div>
            <svg className="gantt" width={width} height={height} aria-hidden="true">
              <defs>
                <marker
                  id="gc-arrow"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M0,0 L10,5 L0,10 z" className="arrowhead" />
                </marker>
              </defs>
              {days.map(
                (d) => isTick(d, dayW) && <line key={d.iso} className="split" x1={d.x} y1={0} x2={d.x} y2={height} />,
              )}
              {layout.rows.map((r) => (
                <line key={r.id} className="rule" x1={0} y1={r.y} x2={width} y2={r.y} />
              ))}
              <line className="today" x1={todayX} y1={0} x2={todayX} y2={height} />
              {layout.marks?.rows.map((r) => (
                <g key={r.milestone.id}>
                  <line className="rule" x1={0} y1={r.y} x2={width} y2={r.y} />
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
                  markerEnd="url(#gc-arrow)"
                />
              ))}
              {layout.rows.map((r) => (
                <g key={r.id}>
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
                  {r.due && <path className={`due${r.due.late ? " late" : ""}`} d={r.due.path} />}
                  {r.dueOut.right && (
                    <text className="due-out" x={layout.edgeRight} y={r.textY} textAnchor="end">
                      {r.dueOut.right}
                    </text>
                  )}
                  {r.dueOut.left && (
                    <text className="due-out" x={layout.edgeLeft} y={r.textY}>
                      {r.dueOut.left}
                    </text>
                  )}
                  {r.note && (
                    <text className={r.note.kind} x={r.note.x} y={r.textY}>
                      {r.note.text}
                    </text>
                  )}
                </g>
              ))}
            </svg>
          </div>
        </div>
      </div>
    </>
  );
}
