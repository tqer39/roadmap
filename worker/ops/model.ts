// D1 から全体を読む（読むだけ）。タスクは数百件の規模なので、検証のために全体を持つ。
import type { Initiative, Milestone, Task } from "../../shared/types";
import type { Index } from "./graph";

export type Model = {
  tasks: Index;
  initiatives: Map<string, Initiative>;
  /** 日付の早い順 */
  milestones: Map<string, Milestone>;
  /** 消したものも含めて、最後に使った節目の番号 */
  lastMilestone: number;
};

type TaskRecord = {
  id: string;
  initiative_id: string;
  title: string;
  status: Task["status"];
  blocked_reason: string | null;
  environment: string | null;
  phase: string | null;
  start_date: string | null;
  due_date: string | null;
  estimate: number | null;
  completed: string | null;
  parent_id: string | null;
  duplicate_of: string | null;
  handoff: string | null;
  version: number;
  updated_by: string | null;
  updated_at: string | null;
};

const byNumber = "CAST(substr(id, 3) AS INTEGER)";
const TASK_FIELDS =
  "id, initiative_id, title, status, blocked_reason, environment, phase, start_date, due_date, estimate, completed, parent_id, duplicate_of, handoff, version, updated_by, updated_at";

export async function loadModel(db: D1Database): Promise<Model> {
  const [tasks, deps, links, relations, initiatives, initLinks, notes, milestones] = await db.batch([
    // 長いメモの本文（notes_body）は大きいので、全体には読まない（タスク 1 件を見るときに ops/history.ts で読む）。
    db.prepare(`SELECT ${TASK_FIELDS} FROM tasks ORDER BY ${byNumber}`),
    db.prepare("SELECT task_id, depends_on FROM task_deps ORDER BY rowid"),
    db.prepare("SELECT task_id, url FROM task_links ORDER BY task_id, position"),
    db.prepare("SELECT task_id, related_id FROM task_relations ORDER BY rowid"),
    db.prepare("SELECT id, title, summary, status, environment, target, version FROM initiatives ORDER BY id"),
    db.prepare("SELECT initiative_id, url FROM initiative_links ORDER BY initiative_id, position"),
    db.prepare("SELECT task_id, body FROM notes"),
    db.prepare(
      `SELECT id, initiative_id AS initiative, name, date, version, updated_by, updated_at, deleted_at FROM milestones ORDER BY date, ${byNumber}`,
    ),
  ]);
  const idx: Index = new Map();
  for (const r of tasks.results as TaskRecord[]) {
    idx.set(r.id, {
      id: r.id,
      initiative: r.initiative_id,
      title: r.title,
      status: r.status,
      blocked_reason: r.blocked_reason,
      environment: r.environment,
      phase: r.phase,
      start: r.start_date,
      due: r.due_date,
      estimate: r.estimate,
      completed: r.completed,
      parent: r.parent_id,
      duplicate_of: r.duplicate_of,
      depends_on: [],
      related: [],
      links: [],
      handoff: r.handoff ? JSON.parse(r.handoff) : null,
      notes: null,
      version: r.version,
      updated_by: r.updated_by,
      updated_at: r.updated_at,
    });
  }
  for (const r of deps.results as { task_id: string; depends_on: string }[]) {
    idx.get(r.task_id)?.depends_on.push(r.depends_on);
  }
  for (const r of links.results as { task_id: string; url: string }[]) idx.get(r.task_id)?.links.push(r.url);
  for (const r of relations.results as { task_id: string; related_id: string }[]) {
    idx.get(r.task_id)?.related.push(r.related_id);
  }
  for (const r of notes.results as { task_id: string; body: string }[]) {
    const t = idx.get(r.task_id);
    if (t) t.notes = r.body;
  }
  const inits = new Map<string, Initiative>();
  for (const r of initiatives.results as Omit<Initiative, "links">[]) inits.set(r.id, { ...r, links: [] });
  for (const r of initLinks.results as { initiative_id: string; url: string }[]) {
    inits.get(r.initiative_id)?.links.push(r.url);
  }
  const live = new Map<string, Milestone>();
  let lastMilestone = 0;
  for (const { deleted_at, ...m } of milestones.results as (Milestone & { deleted_at: string | null })[]) {
    lastMilestone = Math.max(lastMilestone, Number(m.id.slice(2)));
    if (deleted_at === null) live.set(m.id, m);
  }
  return { tasks: idx, initiatives: inits, milestones: live, lastMilestone };
}
