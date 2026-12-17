"""ガントチャート用の日程。人が決めた日付を優先し、ないものは依存と見積もりから前に詰めて置く。

期間は [start, end) の半開区間で扱う（end は最終日の翌日）。
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import date, timedelta

from .store import CLOSED, children_map, effective_deps, topo_order

DEFAULT_DAYS = 1


@dataclass
class Slot:
    start: date
    end: date  # 最終日の翌日
    start_auto: bool
    end_auto: bool
    overdue: bool  # 前に詰めて置いても期限までに終わらない
    summary: bool = False  # 子の期間をまとめた親のバー


def today() -> date:
    # テストや過去の再現のために上書きできるようにする。
    if env := os.environ.get("ROADMAP_TODAY"):
        return date.fromisoformat(env)
    return date.today()


def schedule(idx: dict, base: date | None = None) -> dict[str, Slot]:
    """canceled 以外の全タスクの日程。依存と親子は循環しない前提（validate 済み）。

    深い鎖でも止まらないよう、再帰ではなく「先に決めるものが前に来る順」で 1 件ずつ決める。
    先に決めるもの: 待つ依存（祖先の依存を含む）と、親なら生きている子。
    """
    base = base or today()
    slots: dict[str, Slot] = {}
    kids = children_map(idx)
    live = {tid for tid, (t, _) in idx.items() if t["status"] != "canceled"}
    live_kids = {tid: [k for k in kids.get(tid, []) if k in live] for tid in live}
    before = {
        tid: [d for d in effective_deps(idx[tid][0], idx) if d in live] + live_kids[tid]
        for tid in live
    }
    for tid in topo_order(before):
        slots[tid] = _place(tid, idx, slots, live_kids[tid], before[tid], base)
    return slots


def _place(tid: str, idx, slots, kids: list[str], before: list[str], base: date) -> Slot:
    t = idx[tid][0]
    if kids:
        # 親のバーは子の期間をまとめて表す（親自身の日付や見積もりは使わない）。
        spans = [slots[k] for k in kids]
        return Slot(
            min(s.start for s in spans),
            max(s.end for s in spans),
            any(s.start_auto for s in spans),
            any(s.end_auto for s in spans),
            any(s.overdue for s in spans),
            summary=True,
        )
    days = t.get("estimate") or DEFAULT_DAYS
    start = date.fromisoformat(t["start"]) if t.get("start") else None
    due = date.fromisoformat(t["due"]) if t.get("due") else None
    # 終わった依存は開始を遅らせない（完了が今日でも今日から始められる）。
    ready = max((slots[d].end for d in before if idx[d][0]["status"] != "done"), default=None)

    if t["status"] in CLOSED:
        # 終わったものは完了日（分からなければ今日の前日）を最終日として過去に置く。
        done_on = t.get("completed") or t.get("due")
        last = date.fromisoformat(done_on) if done_on else base - timedelta(days=1)
        end = last + timedelta(days=1)
        # 予定の開始日より前に終わったときは、実際の完了日を優先して開始を前へずらす。
        # ずらした開始日は人が決めた日ではないので「自動」として扱う。
        start_auto = start is None or start >= end
        if start_auto:
            start = end - timedelta(days=days)
        return Slot(start, max(end, start + timedelta(days=1)), start_auto, not done_on, False)
    earliest = max(base, ready) if ready else base
    if start is not None:
        end = due + timedelta(days=1) if due else start + timedelta(days=days)
        slot = Slot(start, max(end, start + timedelta(days=1)), False, due is None, False)
    else:
        slot = Slot(earliest, earliest + timedelta(days=days), True, True, False)
    # 期限だけ決まっているものも前に詰めて置き、期限は印で示す。
    slot.overdue = due is not None and slot.end > due + timedelta(days=1)
    return slot
