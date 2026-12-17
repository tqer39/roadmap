// タスクの詳細パネルの中身（render.py の task_data の移植）。
import type { Initiative, Task } from "../../shared/types";
import { childrenMap, effectiveDeps } from "../../worker/ops/graph";
import { dayToIso } from "./dates";
import { type Index, STATUS_LABEL } from "./model";
import type { Slot } from "./schedule";

export type Detail = {
  task: Task;
  status: string;
  initiative: string;
  span: string | null;
  children: string[];
  inherited: string[];
  blocks: string[];
};

/** location.hash から開くタスクの id を取り出す。 */
export function taskIdFromHash(hash: string): string | null {
  return /^#task=(T-[0-9]+)$/.exec(hash)?.[1] ?? null;
}

export function detailOf(id: string, idx: Index, slots: Map<string, Slot>, initiatives: Initiative[]): Detail | null {
  const t = idx.get(id);
  if (!t) return null;
  const s = slots.get(id);
  let span: string | null = null;
  if (s) {
    span = `${dayToIso(s.start)} 〜 ${dayToIso(s.end - 1)}`;
    span += s.summary ? "（子の期間）" : s.startAuto ? "（自動）" : "";
  }
  return {
    task: t,
    status: STATUS_LABEL[t.status] ?? t.status,
    initiative: initiatives.find((i) => i.id === t.initiative)?.title ?? t.initiative,
    span,
    children: childrenMap(idx).get(id) ?? [],
    inherited: effectiveDeps(t, idx).filter((d) => !t.depends_on.includes(d)),
    blocks: [...idx.values()].filter((x) => x.depends_on.includes(id)).map((x) => x.id),
  };
}
