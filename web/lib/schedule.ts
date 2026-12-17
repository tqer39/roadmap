// ガントチャート用の日程（src/roadmap/schedule.py の移植）。人が決めた日付を優先し、
// ないものは依存と見積もりから前に詰めて置く。期間は [start, end) の半開区間（end は最終日の翌日）。
import type { Task } from "../../shared/types";
import { childrenMap, effectiveDeps } from "../../worker/ops/graph";
import { isoToDay } from "./dates";
import { CLOSED, type Index, topoOrder } from "./model";

export const DEFAULT_DAYS = 1;

export type Slot = {
  start: number;
  end: number;
  startAuto: boolean;
  endAuto: boolean;
  /** 前に詰めて置いても期限までに終わらない */
  overdue: boolean;
  /** 子の期間をまとめた親のバー */
  summary: boolean;
};

/**
 * canceled 以外の全タスクの日程。依存と親子は循環しない前提（サーバーが検証済み）。
 * 深い鎖でも止まらないよう、再帰ではなく「先に決めるものが前に来る順」で 1 件ずつ決める。
 * base は今日（サーバーの時間帯での日数）。
 */
export function schedule(idx: Index, base: number): Map<string, Slot> {
  const slots = new Map<string, Slot>();
  const kids = childrenMap(idx);
  const live = new Set([...idx.values()].filter((t) => t.status !== "canceled").map((t) => t.id));
  const liveKids = new Map<string, string[]>();
  const before = new Map<string, string[]>();
  for (const tid of live) {
    const lk = (kids.get(tid) ?? []).filter((k) => live.has(k));
    liveKids.set(tid, lk);
    before.set(tid, [...effectiveDeps(idx.get(tid) as Task, idx).filter((d) => live.has(d)), ...lk]);
  }
  for (const tid of topoOrder(before)) {
    slots.set(tid, place(idx.get(tid) as Task, idx, slots, liveKids.get(tid) ?? [], before.get(tid) ?? [], base));
  }
  return slots;
}

function place(t: Task, idx: Index, slots: Map<string, Slot>, kids: string[], before: string[], base: number): Slot {
  if (kids.length) {
    // 親のバーは子の期間をまとめて表す（親自身の日付や見積もりは使わない）。
    const spans = kids.map((k) => slots.get(k) as Slot);
    return {
      start: Math.min(...spans.map((s) => s.start)),
      end: Math.max(...spans.map((s) => s.end)),
      startAuto: spans.some((s) => s.startAuto),
      endAuto: spans.some((s) => s.endAuto),
      overdue: spans.some((s) => s.overdue),
      summary: true,
    };
  }
  const days = t.estimate || DEFAULT_DAYS;
  let start = t.start ? isoToDay(t.start) : null;
  const due = t.due ? isoToDay(t.due) : null;
  // 終わった依存は開始を遅らせない（完了が今日でも今日から始められる）。
  let ready: number | null = null;
  for (const d of before) {
    const s = slots.get(d);
    if (s && idx.get(d)?.status !== "done") ready = ready === null ? s.end : Math.max(ready, s.end);
  }

  if (CLOSED.has(t.status)) {
    // 終わったものは完了日（分からなければ今日の前日）を最終日として過去に置く。
    const doneOn = t.completed || t.due;
    const last = doneOn ? isoToDay(doneOn) : base - 1;
    const end = last + 1;
    // 予定の開始日より前に終わったときは、実際の完了日を優先して開始を前へずらす。
    // ずらした開始日は人が決めた日ではないので「自動」として扱う。
    const startAuto = start === null || start >= end;
    if (startAuto) start = end - days;
    return {
      start: start as number,
      end: Math.max(end, (start as number) + 1),
      startAuto,
      endAuto: !doneOn,
      overdue: false,
      summary: false,
    };
  }
  const earliest = ready !== null ? Math.max(base, ready) : base;
  let slot: Slot;
  if (start !== null) {
    const end = due !== null ? due + 1 : start + days;
    slot = {
      start,
      end: Math.max(end, start + 1),
      startAuto: false,
      endAuto: due === null,
      overdue: false,
      summary: false,
    };
  } else {
    slot = { start: earliest, end: earliest + days, startAuto: true, endAuto: true, overdue: false, summary: false };
  }
  // 期限だけ決まっているものも前に詰めて置き、期限は印で示す。
  slot.overdue = due !== null && slot.end > due + 1;
  return slot;
}
