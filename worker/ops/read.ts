// 読む操作（CLI の initiatives・list・next・show に当たる）。
import { CLOSED, type Status, type Task } from "../../shared/types";
import * as f from "./fields";
import { OpError } from "./fields";
import { descendants, effectiveDeps, isReady, isStuck, progress, taskNumber, unmetDeps } from "./graph";
import type { Model } from "./model";

const sorted = (ts: Task[]) =>
  ts.sort((a, b) => a.initiative.localeCompare(b.initiative) || taskNumber(a.id) - taskNumber(b.id));

/** 一覧の 1 行。待つ依存（祖先から継ぐものを含む）と、まだ終わっていないものを添える。 */
function row(t: Task, m: Model) {
  return { ...t, waits_on: effectiveDeps(t, m.tasks), unmet: unmetDeps(t, m.tasks) };
}

export function initiativeSummaries(m: Model) {
  const tasks = [...m.tasks.values()];
  return [...m.initiatives.values()].map((i) => ({
    ...i,
    ...progress(
      tasks.filter((t) => t.initiative === i.id),
      m.tasks,
    ),
  }));
}

export type ListQuery = { initiative?: string; status?: string[]; all?: boolean; stuck?: boolean };

export function listTasks(m: Model, q: ListQuery) {
  const statuses = (q.status ?? []).map(f.status);
  const out = [...m.tasks.values()].filter(
    (t) =>
      (!q.initiative || t.initiative === q.initiative) &&
      (statuses.length ? statuses.includes(t.status) : q.all || !CLOSED.includes(t.status)) &&
      (!q.stuck || isStuck(t, m.tasks)),
  );
  return sorted(out).map((t) => row(t, m));
}

/** 次にできるタスク。担当が空か自分のものだけ（設計書 3.3）。 */
export function nextTasks(m: Model, q: { initiative?: string }, actor: string | null) {
  const out = [...m.tasks.values()].filter(
    (t) =>
      isReady(t, m.tasks) &&
      (!q.initiative || t.initiative === q.initiative) &&
      (!t.handoff?.assignee || t.handoff.assignee === actor),
  );
  return sorted(out).map((t) => row(t, m));
}

/** タスク 1 件。tree なら子孫も返す。 */
export function showTask(m: Model, id: string, opts: { tree?: boolean } = {}) {
  const t = m.tasks.get(f.taskId(id));
  if (!t) throw new OpError(404, `タスク ${id} がありません`);
  const dependents = [...m.tasks.values()].filter((x) => x.depends_on.includes(t.id)).map((x) => x.id);
  return {
    ...row(t, m),
    dependents,
    children: [...m.tasks.values()].filter((x) => x.parent === t.id).map((x) => x.id),
    ...(opts.tree ? { tree: descendants(t.id, m.tasks).map((d) => row(m.tasks.get(d) as Task, m)) } : {}),
  };
}

export function showInitiative(m: Model, id: string, opts: { all?: boolean } = {}) {
  const i = m.initiatives.get(id);
  if (!i) throw new OpError(404, `取り組み ${id} がありません`);
  const all = [...m.tasks.values()].filter((t) => t.initiative === id);
  const tasks = opts.all ? all : all.filter((t) => !CLOSED.includes(t.status as Status));
  return { ...i, progress: progress(all, m.tasks), tasks: sorted(tasks).map((t) => row(t, m)) };
}
