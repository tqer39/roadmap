// ガントチャートの計算（src/roadmap/gantt.py の移植）。DOM を使わず、描くための座標を返す。
import type { Initiative, Milestone, Task } from "../../shared/types";
import { dayToIso, isoToDay, weekday, ymd } from "./dates";
import { CLOSED, clip, type Index, type State, stateOf, taskNum, taskUrl, textWidth } from "./model";
import type { Slot } from "./schedule";

export const LABEL_W = 400;
export const DAY_W = 30;
export const ROW_H = 30;
export const GROUP_H = 32;
export const HEAD_H = 44;
export const BAR_H = 16;
export const FONT = 14; // 行ラベルの文字サイズ。clip の幅の見積もりにも使う
export const PHASE_W = 52;
export const INDENT = 16; // 子の行の字下げ
export const MAX_INDENT = 6; // これより深い段は同じ字下げにして、ラベルの欄からはみ出さないようにする
export const RECENT_DAYS = 14; // 最近終わったタスクは文脈として出す
export const PAST_LIMIT = 21; // これより前は左端で切る
export const FUTURE_LIMIT = 120; // これより先は右端で切る（遠い期限で図が横に伸びすぎないように）
/** 行と軸の寸法。PC とスマホで同じ計算を使い、置き場所だけを変える。 */
export type Geometry = {
  /** 図の左に置く題名の欄の幅。0 なら題名は図の外（棒の上の行）に置く */
  labelW: number;
  dayW: number;
  rowH: number;
  groupH: number;
  headH: number;
  barH: number;
  /** 行の上端から棒の中心まで */
  barY: number;
  /** 棒の中心から、依存の線を折り返す高さまで */
  bend: number;
  /** 棒の右に出す補足の幅 */
  noteW: number;
  /** 予定がなくても今日の前と後ろに用意する日数 */
  behind: number;
  ahead: number;
};
export const WIDE: Geometry = {
  labelW: LABEL_W,
  dayW: DAY_W,
  rowH: ROW_H,
  groupH: GROUP_H,
  headH: HEAD_H,
  barH: BAR_H,
  barY: ROW_H / 2,
  bend: ROW_H / 2,
  noteW: 320,
  behind: 2,
  ahead: 14,
};
/** スマホ: 題名の下に棒を置く。折り返しは棒の上下の隙間を通し、題名に重ねない。 */
export const compactGeometry = (dayW: number): Geometry => ({
  labelW: 0,
  dayW,
  rowH: 52,
  groupH: 52,
  headH: 0,
  barH: 14,
  barY: 37,
  bend: 11,
  noteW: 170,
  // どの範囲でも、横向きの幅（約 950px）まで今日を左から 2 割に置けるだけの長さ
  behind: Math.ceil(190 / dayW),
  ahead: Math.ceil(760 / dayW),
});
/** 印の中心から、右に添える日付（M/D）の終わりまでの幅 */
const MARK_W = 56;
export const WEEKDAYS = "月火水木金土日";

const bySlot = (slots: Map<string, Slot>) => (a: string, b: string) => {
  const sa = slots.get(a) as Slot;
  const sb = slots.get(b) as Slot;
  return sa.start - sb.start || sa.end - sb.end || taskNum(a) - taskNum(b);
};

/**
 * 取り組みのガントに出すタスク: 開いているもの、最近終わったもの、開いているタスクの依存先、
 * それらの親（同じ取り組みの中）。
 */
export function visibleTasks(slug: string, idx: Index, slots: Map<string, Slot>, base: number): string[] {
  const shown: string[] = [];
  const inShown = new Set<string>();
  const add = (id: string) => {
    shown.push(id);
    inShown.add(id);
  };
  for (const t of idx.values()) {
    if (t.initiative !== slug) continue;
    const s = slots.get(t.id);
    if (!s) continue;
    if (!CLOSED.has(t.status) || s.end > base - RECENT_DAYS) add(t.id);
  }
  for (const tid of [...shown]) {
    for (const d of idx.get(tid)?.depends_on ?? []) {
      if (slots.has(d) && idx.get(d)?.initiative === slug && !inShown.has(d)) add(d);
    }
  }
  for (const tid of [...shown]) {
    let p = idx.get(tid)?.parent ?? null;
    const seen = new Set<string>(); // 親が循環していても止まる
    while (p && slots.has(p) && idx.get(p)?.initiative === slug && !inShown.has(p) && !seen.has(p)) {
      seen.add(p);
      add(p);
      p = idx.get(p)?.parent ?? null;
    }
  }
  return shown.sort(bySlot(slots));
}

/** 親の下に子を並べた行の順。各行は [id, 祖先の id を近い順に]。親が行にないものは根にする。 */
export function tree(tids: string[], idx: Index, slots: Map<string, Slot>): [string, string[]][] {
  const present = new Set(tids);
  const kids = new Map<string | null, string[]>();
  for (const tid of tids) {
    const p = idx.get(tid)?.parent ?? null;
    const key = p && present.has(p) ? p : null;
    kids.set(key, [...(kids.get(key) ?? []), tid]);
  }
  for (const v of kids.values()) v.sort(bySlot(slots));
  const order: [string, string[]][] = [];
  // 深い入れ子でも止まらないよう、再帰せずに積んでたどる
  const stack: [string, string[]][] = [...(kids.get(null) ?? [])].reverse().map((r) => [r, []]);
  while (stack.length) {
    const [tid, anc] = stack.pop() as [string, string[]];
    order.push([tid, anc]);
    for (const k of [...(kids.get(tid) ?? [])].reverse()) stack.push([k, [tid, ...anc]]);
  }
  return order;
}

export type Group = [title: string, tids: string[]];
/** スマホのガントで出す範囲。完了が多くても、動いているものから見られるようにする。 */
export type GanttScope = "running" | "stuck" | "ready" | "open" | "all";
export const inScope = (scope: GanttScope, state: State): boolean =>
  scope === "all" || (scope === "open" ? state !== "closed" : state === scope);

export type GanttView = { key: string; label: string; groups: Group[]; count: number; milestones: Milestone[] };

/** 取り組み選択の中身。「すべて」と、取り組みごと（他の取り組みにある依存先も行に足す）。 */
export function ganttViews(
  active: Initiative[],
  idx: Index,
  slots: Map<string, Slot>,
  base: number,
  titleOf: (slug: string) => string,
  milestones: Milestone[] = [],
): GanttView[] {
  // タスクと同じく、過ぎて間もないものまで出す
  const recent = milestones.filter((m) => isoToDay(m.date) >= base - RECENT_DAYS);
  const of = (slug: string) => recent.filter((m) => m.initiative === slug);
  const per = active
    .map((i): [Initiative, string[]] => [i, visibleTasks(i.id, idx, slots, base)])
    .filter(([i, v]) => v.length || of(i.id).length);
  const mk = (key: string, label: string, groups: Group[], marks: Milestone[]): GanttView => ({
    key,
    label,
    groups,
    count: groups.reduce((n, g) => n + g[1].length, 0),
    milestones: marks,
  });
  const views = [
    mk(
      "all",
      "すべて",
      per.filter(([, v]) => v.length).map(([i, v]): Group => [i.title, v]),
      recent.filter((m) => active.some((i) => i.id === m.initiative)),
    ),
  ];
  for (const [i, tids] of per) {
    const groups: Group[] = tids.length ? [[i.title, tids]] : [];
    // 他の取り組みにある依存先も行として出し、矢印が切れないようにする
    const outside = new Map<string, string[]>();
    for (const tid of tids) {
      for (const d of idx.get(tid)?.depends_on ?? []) {
        const o = idx.get(d)?.initiative;
        if (o && slots.has(d) && o !== i.id && !(outside.get(o) ?? []).includes(d)) {
          outside.set(o, [...(outside.get(o) ?? []), d]);
        }
      }
    }
    for (const [o, ds] of outside) groups.push([`${titleOf(o)}（依存先）`, ds]);
    views.push(mk(i.id, i.title, groups, of(i.id)));
  }
  return views;
}

// --- 配置 ---

export type Bar =
  | { kind: "summary"; path: string }
  | { kind: "edge"; path: string }
  | { kind: "rect"; x: number; y: number; width: number; height: number };

export type GanttRow = {
  id: string;
  y: number;
  state: State;
  hasKids: boolean;
  folded: boolean;
  indent: number;
  mark: string;
  label: string;
  url: string | null;
  tip: string;
  barClass: string;
  bar: Bar;
  phase: { index: number; name: string } | null;
  due: { path: string; late: boolean } | null;
  dueOut: { left: string; right: string; late: boolean };
  note: { kind: "late" | "why"; x: number; text: string } | null;
  textY: number;
  cy: number;
  /** 軸の外へ出ていない矢印の端（折りたたんだときも、見えている行の値で引き直す） */
  srcX: number;
  dstX: number;
  srRight: boolean;
};

/** マイルストーンの行。日付が軸の外なら path は null で、端に日付を出す。 */
export type GanttMark = {
  milestone: Milestone;
  y: number;
  textY: number;
  path: string | null;
  text: { x: number; anchor: "start" | "end"; body: string };
};
export type GanttDay = { x: number; iso: string; day: number; weekend: boolean; month: string | null; wd: string };
export type GanttDep = { path: string; from: string; to: string; wait: boolean; far: boolean };
export type GanttLayout =
  | { empty: true }
  | {
      empty: false;
      width: number;
      height: number;
      days: GanttDay[];
      groups: { y: number; title: string }[];
      /** 先頭に置くマイルストーンの帯。渡されなければ null */
      marks: { y: number; rows: GanttMark[] } | null;
      rows: GanttRow[];
      deps: GanttDep[];
      todayX: number;
      edgeRight: number;
      edgeLeft: number;
      /** 軸の右端（今日の線や週末帯の高さは height） */
      last: number;
    };

/** folded に入っている id の子孫の行は詰めて隠す。 */
export function layoutGantt(
  groups: Group[],
  idx: Index,
  slots: Map<string, Slot>,
  base: number,
  phaseOrder: string[],
  folded: ReadonlySet<string> = new Set(),
  geometry: Geometry = WIDE,
  milestones: Milestone[] | null = null,
): GanttLayout {
  const { labelW, dayW, rowH, groupH, headH, barH, barY, bend, noteW, behind, ahead } = geometry;
  type RowSrc = { kind: "group"; title: string } | { kind: "task"; id: string };
  const src: RowSrc[] = [];
  const ancs = new Map<string, string[]>();
  for (const [title, gtids] of groups) {
    src.push({ kind: "group", title });
    for (const [tid, anc] of tree(gtids, idx, slots)) {
      src.push({ kind: "task", id: tid });
      ancs.set(tid, anc);
    }
  }
  const hasKids = new Set([...ancs.values()].filter((a) => a.length).map((a) => a[0]));
  const tids = src.flatMap((r) => (r.kind === "task" ? [r.id] : []));
  // 題名を図の外に置くときは、行がなくても取り組みの見出しを並べる
  if ((labelW ? !tids.length : !src.length) && !milestones) return { empty: true };
  const slotOf = (id: string) => slots.get(id) as Slot;
  const taskOf = (id: string) => idx.get(id) as Task;

  // 期限も軸の範囲に含める。ただし今日から PAST_LIMIT 日前〜FUTURE_LIMIT 日後で切り、
  // その外の期限は端に日付付きで示す。
  const dues = tids.flatMap((t) => (taskOf(t).due ? [isoToDay(taskOf(t).due as string)] : []));
  const markDays = (milestones ?? []).map((m) => isoToDay(m.date));
  const markRoom = Math.ceil(MARK_W / dayW);
  const lo = base - PAST_LIMIT;
  const hi = base + FUTURE_LIMIT;
  const first = Math.min(
    Math.max(Math.min(...tids.map((t) => slotOf(t).start), ...dues, ...markDays), lo),
    base - behind,
  );
  const last = Math.max(
    Math.min(Math.max(...tids.map((t) => slotOf(t).end), ...dues.map((d) => d + 2)), hi),
    base + ahead,
    // 印は日付の文字が切れないだけの余白を右に取る。遠すぎるものは端に出す
    ...markDays.map((d) => (d <= hi ? d + markRoom : hi)),
  );
  const nDays = last - first + 1;
  const width = labelW + nDays * dayW;

  const x = (d: number) => labelW + (d - first) * dayW;
  /** 軸の両端で止めた x。軸の外の日付は端に寄せる。 */
  const xc = (d: number) => x(Math.min(Math.max(d, first), last));
  /** 予定が丸ごと軸の外なら、その側を返す。 */
  const outside = (s: Slot): "left" | "right" | "" => (s.end <= first ? "left" : s.start >= last ? "right" : "");
  const range = (s: Slot) => `${dayToIso(s.start)}〜${dayToIso(s.end - 1)}`;

  /** 軸の外の予定と期限を、左右の端に出す文字にまとめる。 */
  const edgeText = (tid: string) => {
    const sl = slotOf(tid);
    const t = taskOf(tid);
    const side = outside(sl);
    const e = { left: [] as string[], right: [] as string[] };
    if (side) e[side].push(range(sl));
    if (t.due) {
      const d = isoToDay(t.due);
      if (d + 1 > last) e.right.push(`期限 ${t.due}`);
      else if (d < first) e.left.push(`期限 ${t.due}`);
    }
    return {
      left: e.left.length ? `← ${e.left.join(" / ")}` : "",
      right: e.right.length ? `${e.right.join(" / ")} →` : "",
    };
  };
  const edgeR = x(last) + dayW - 14; // 端の文字の位置（右は右寄せ）
  const edgeL = labelW + 14;
  const exText = new Map(tids.map((t) => [t, edgeText(t)]));
  const ex = (id: string) => exText.get(id) as { left: string; right: string };

  // 依存の矢印の端の x。軸の外の予定は、端の文字に重ならないところで止める。
  const srcX = (n: string) => {
    const side = outside(slotOf(n));
    if (side === "left") return edgeL + textWidth(ex(n).left) + 4;
    if (side === "right") return edgeR - textWidth(ex(n).right) - 4;
    return xc(slotOf(n).end);
  };
  const dstX = (n: string) =>
    outside(slotOf(n)) === "right" ? edgeR - textWidth(ex(n).right) - 4 : xc(slotOf(n).start);

  // 行の y。たたまれた行の子孫は詰める。
  const ys = new Map<string, number>();
  const groupYs: { y: number; title: string }[] = [];
  let y = headH;
  let marks: { y: number; rows: GanttMark[] } | null = null;
  if (milestones) {
    marks = { y, rows: [] };
    y += groupH;
    for (const m of milestones) {
      const d = isoToDay(m.date);
      const cy = y + barY;
      const cx = x(d) + dayW / 2;
      const left = d < first;
      const inside = !left && d + markRoom <= last;
      marks.rows.push({
        milestone: m,
        y,
        textY: cy + FONT / 2 - 2,
        path: inside ? `M${cx},${cy - 8} L${cx + 8},${cy} L${cx},${cy + 8} L${cx - 8},${cy} z` : null,
        text: inside
          ? { x: cx + 12, anchor: "start", body: `${Number(m.date.slice(5, 7))}/${Number(m.date.slice(8))}` }
          : left
            ? { x: edgeL, anchor: "start", body: `← ${m.date}` }
            : { x: edgeR, anchor: "end", body: `${m.date} →` },
      });
      y += rowH;
    }
  }
  for (const r of src) {
    if (r.kind === "group") {
      groupYs.push({ y, title: r.title });
      y += groupH;
    } else if (!(ancs.get(r.id) as string[]).some((a) => folded.has(a))) {
      ys.set(r.id, y);
      y += rowH;
    }
  }
  const height = y + 6;

  const days: GanttDay[] = [];
  for (let i = 0; i < nDays; i++) {
    const d = first + i;
    const c = ymd(d);
    const wd = weekday(d);
    days.push({
      x: x(d),
      iso: dayToIso(d),
      day: c.day,
      weekend: wd >= 5,
      month: i === 0 || c.day === 1 ? `${c.year}-${String(c.month).padStart(2, "0")}` : null,
      wd: WEEKDAYS[wd],
    });
  }

  const rows: GanttRow[] = [];
  for (const tid of tids) {
    const y0 = ys.get(tid);
    if (y0 === undefined) continue;
    const t = taskOf(tid);
    const s = slotOf(tid);
    const st = stateOf(t, idx);
    const side = outside(s);
    const b0 = Math.max(s.start, first);
    const b1 = Math.min(s.end, last);
    const bx = x(b0);
    const bw = (b1 - b0) * dayW;
    const anc = ancs.get(tid) as string[];
    const cls = `bar s-${st}${s.startAuto ? " auto" : ""}${s.endAuto ? " open-end" : ""}${s.overdue ? " overdue" : ""}`;
    const tip = [
      `${tid} ${t.title}`,
      `${t.initiative} / ${t.status}`,
      `${range(s).replace("〜", " 〜 ")}（開始: ${s.startAuto ? "自動" : "指定"}、終わり: ${s.endAuto ? "自動" : "指定"}）`,
    ];
    if (t.depends_on.length) tip.push(`依存: ${t.depends_on.join(", ")}`);
    if (t.blocked_reason) tip.push(`止まっている理由: ${t.blocked_reason}`);
    if (s.overdue) tip.push("期限に間に合わない");
    if (anc.length > MAX_INDENT) tip.push(`階層: ${anc.length + 1} 段目（${MAX_INDENT + 1} 段目より深い字下げは省く）`);
    const cy = y0 + barY;
    const ty = cy + FONT / 2 - 2;
    const late = s.overdue;
    let due: GanttRow["due"] = null;
    let dx = 0;
    if (t.due) {
      const d = isoToDay(t.due);
      if (first <= d && d + 1 <= last) {
        // 軸の外の期限は端の文字で出す
        dx = x(d + 1);
        due = { path: `M${dx},${cy - 7} L${dx + 6},${cy} L${dx},${cy + 7} L${dx - 6},${cy} z`, late };
      }
    }
    let bar: Bar;
    if (s.summary && !side) {
      // 子の期間をまとめた親のバー: 両端が下へ伸びる括弧の形
      const yt = cy - 7;
      const r = bx + bw - 1;
      bar = {
        kind: "summary",
        path: `M${bx + 1},${yt} H${r} V${yt + 12} L${r - 6},${yt + 6} H${bx + 7} L${bx + 1},${yt + 12} z`,
      };
    } else if (side) {
      // 丸ごと軸の外の予定: 端に向きの三角を置く（色は状態）
      const e = side === "right" ? x(last) + dayW - 2 : labelW + 2;
      const sg = side === "right" ? -1 : 1;
      bar = { kind: "edge", path: `M${e},${cy} L${e + 9 * sg},${cy - 7} L${e + 9 * sg},${cy + 7} z` };
    } else {
      bar = { kind: "rect", x: bx + 1, y: cy - barH / 2, width: Math.max(bw - 2, 4), height: barH };
    }
    const noteX = Math.max(bx + bw, dx + 8) + 6;
    let note: GanttRow["note"] = null;
    // 軸の外の予定は端の文字と重なるので、補足は行のツールチップだけにする
    if (!side) {
      if (s.overdue) note = { kind: "late", x: noteX, text: "期限超過" };
      else if (st === "stuck" && t.blocked_reason)
        note = { kind: "why", x: noteX, text: clip(t.blocked_reason, noteW, 13) };
    }
    const indent = 8 + INDENT * Math.min(anc.length, MAX_INDENT);
    const room = labelW - PHASE_W - 90 - (indent - 8) - 14;
    rows.push({
      id: tid,
      y: y0,
      state: st,
      hasKids: hasKids.has(tid),
      folded: folded.has(tid),
      indent,
      mark: st === "stuck" ? "■ " : "",
      label: clip(t.title, room, FONT),
      url: taskUrl(t),
      tip: tip.join("\n"),
      barClass: cls,
      bar,
      // 工程は行ラベルの右端に色付きの札で出す（status の色とは別の軸）
      phase: t.phase && phaseOrder.includes(t.phase) ? { index: phaseOrder.indexOf(t.phase), name: t.phase } : null,
      due,
      dueOut: { left: ex(tid).left, right: ex(tid).right, late },
      note,
      textY: ty,
      cy,
      srcX: srcX(tid),
      dstX: dstX(tid),
      srRight: side === "right",
    });
  }

  // 依存の矢印（バーより先に描いて下に置く）。行がたたまれていたら、見えている祖先の行へつなぐ。
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  const seen = (id: string): string | null => {
    if (!ancs.has(id)) return null;
    if (rowOf.has(id)) return id;
    return (ancs.get(id) as string[]).find((a) => rowOf.has(a)) ?? null;
  };
  const deps: GanttDep[] = [];
  for (const tid of tids) {
    const t = taskOf(tid);
    for (const d of t.depends_on) {
      if (!ancs.has(d)) continue;
      const f = seen(d);
      const to = seen(tid);
      if (!f || !to || f === to) continue;
      const rf = rowOf.get(f) as GanttRow;
      const rt = rowOf.get(to) as GanttRow;
      const x1 = rf.srcX;
      const x2 = rt.dstX;
      const mid = rf.srRight ? Math.max(labelW + 1, Math.min(x1, x2) - 8) : x1 + 6;
      // 隣り合う日程や重なる日程でも後続へ向ける。左端では上下から入り、ラベル欄を避ける。
      const bendY = rf.cy + (rt.cy > rf.cy ? bend : -bend);
      const path =
        x2 <= labelW + 8
          ? `M${x1},${rf.cy} H${mid} V${bendY} H${labelW + 6} V${rt.cy + (rt.cy > rf.cy ? -1 : 1) * (barH / 2 + 1)}`
          : mid < x2 - 1
            ? `M${x1},${rf.cy} H${mid} V${rt.cy} H${x2 - 1}`
            : `M${x1},${rf.cy} H${mid} V${bendY} H${x2 - 8} V${rt.cy} H${x2 - 1}`;
      deps.push({
        path,
        from: d,
        to: tid,
        wait: taskOf(d).status !== "done" && !CLOSED.has(t.status),
        // 端が軸の外にある依存は点線にする
        far: Boolean(outside(slotOf(d)) || outside(slotOf(tid))),
      });
    }
  }

  return {
    empty: false,
    width,
    height,
    days,
    groups: groupYs,
    marks,
    rows,
    deps,
    todayX: x(base),
    edgeRight: edgeR,
    edgeLeft: edgeL,
    last,
  };
}
