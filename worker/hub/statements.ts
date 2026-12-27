// 操作の結果（Plan）を、1 回の batch() に入れる文にする。D1 へ書く SQL はこのフォルダーだけに置く
// （テストで確かめる。設計書 4.1）。
import type { Initiative, Milestone, Task } from "../../shared/types";
import type { Plan } from "../ops/write";

export type OpMeta = { op: string; op_id: string; actor: string; request_hash: string };

const json = (v: unknown) => (v == null ? null : JSON.stringify(v));
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function taskValues(t: Task) {
  return [
    t.initiative,
    t.title,
    t.status,
    t.blocked_reason,
    t.environment,
    t.phase,
    t.start,
    t.due,
    t.estimate,
    t.completed,
    t.parent,
    t.duplicate_of,
    json(t.handoff),
    t.version,
    t.updated_by,
    t.updated_at,
  ];
}
const TASK_COLUMNS =
  "initiative_id, title, status, blocked_reason, environment, phase, start_date, due_date, estimate, completed, parent_id, duplicate_of, handoff, version, updated_by, updated_at";

export function statements(db: D1Database, plan: Plan, meta: OpMeta): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  // 版のガード: 読んだときの版と違えば（行が無くても）NOT NULL でエラーになり、全体が戻る。
  for (const c of plan.changes) {
    if (c.before) {
      const table = `${c.kind}s`;
      out.push(
        db
          .prepare(
            `INSERT INTO write_guard (ok) SELECT CASE WHEN (SELECT version FROM ${table} WHERE id = ?) = ? THEN 1 END`,
          )
          .bind(c.before.id, c.before.version),
      );
    }
  }
  // 同じ op_id が重なったら主キーの重複で全体が戻る。
  out.push(
    db
      .prepare("INSERT INTO ops (op_id, actor, request_hash, status, result) VALUES (?, ?, ?, 'done', ?)")
      .bind(meta.op_id, meta.actor, meta.request_hash, json(plan.result)),
  );
  for (const c of plan.changes) {
    if (c.kind === "task") out.push(...taskStatements(db, c.before, c.after));
    else if (c.kind === "initiative") out.push(...initiativeStatements(db, c.before, c.after));
    else out.push(milestoneStatement(db, c.before, c.after, meta.actor));
    out.push(
      db
        .prepare("INSERT INTO events (at, actor, op_id, task_id, op, before, after) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(
          c.kind === "task" ? c.after.updated_at : new Date().toISOString(),
          meta.actor,
          meta.op_id,
          c.kind === "task" ? c.after.id : null,
          meta.op,
          json(c.before),
          json(c.after),
        ),
    );
  }
  out.push(db.prepare("DELETE FROM write_guard"));
  return out;
}

function replaceList(db: D1Database, table: string, column: string, id: string, values: string[]) {
  const key = table === "task_links" ? "position, url" : column;
  return [
    db.prepare(`DELETE FROM ${table} WHERE task_id = ?`).bind(id),
    ...values.map((v, i) =>
      table === "task_links"
        ? db.prepare(`INSERT INTO task_links (task_id, ${key}) VALUES (?, ?, ?)`).bind(id, i, v)
        : db.prepare(`INSERT INTO ${table} (task_id, ${key}) VALUES (?, ?)`).bind(id, v),
    ),
  ];
}

function taskStatements(db: D1Database, before: Task | null, t: Task): D1PreparedStatement[] {
  const out = before
    ? [
        db
          .prepare(
            `UPDATE tasks SET (${TASK_COLUMNS}) = (${TASK_COLUMNS.split(",")
              .map(() => "?")
              .join(", ")}) WHERE id = ?`,
          )
          .bind(...taskValues(t), t.id),
      ]
    : [
        db
          .prepare(`INSERT INTO tasks (id, ${TASK_COLUMNS}) VALUES (?${", ?".repeat(16)})`)
          .bind(t.id, ...taskValues(t)),
      ];
  const lists = [
    ["task_deps", "depends_on", t.depends_on, before?.depends_on],
    ["task_relations", "related_id", t.related, before?.related],
    ["task_links", "url", t.links, before?.links],
  ] as const;
  for (const [table, column, now, old] of lists) {
    if (!old || !same(now, old)) out.push(...replaceList(db, table, column, t.id, now));
  }
  if (t.notes !== (before?.notes ?? null)) {
    out.push(db.prepare("DELETE FROM notes WHERE task_id = ?").bind(t.id));
    if (t.notes !== null) out.push(db.prepare("INSERT INTO notes (task_id, body) VALUES (?, ?)").bind(t.id, t.notes));
  }
  return out;
}

function milestoneStatement(
  db: D1Database,
  before: Milestone | null,
  after: Milestone | null,
  actor: string,
): D1PreparedStatement {
  if (!after) {
    return db
      .prepare(
        "UPDATE milestones SET deleted_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), version = version + 1, updated_by = ? WHERE id = ?",
      )
      .bind(actor, before?.id);
  }
  const values = [
    after.initiative,
    after.name,
    after.date,
    after.version,
    after.updated_by,
    after.updated_at,
    after.id,
  ];
  return db
    .prepare(
      before
        ? "UPDATE milestones SET initiative_id = ?, name = ?, date = ?, version = ?, updated_by = ?, updated_at = ? WHERE id = ?"
        : "INSERT INTO milestones (initiative_id, name, date, version, updated_by, updated_at, id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(...values);
}

function initiativeStatements(db: D1Database, before: Initiative | null, i: Initiative): D1PreparedStatement[] {
  const out = before
    ? [
        db
          .prepare(
            "UPDATE initiatives SET title = ?, summary = ?, version = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?",
          )
          .bind(i.title, i.summary, i.version, i.id),
      ]
    : [
        db
          .prepare(
            "INSERT INTO initiatives (id, title, summary, status, environment, target) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .bind(i.id, i.title, i.summary, i.status, i.environment, i.target),
      ];
  if (!before || !same(before.links, i.links)) {
    out.push(db.prepare("DELETE FROM initiative_links WHERE initiative_id = ?").bind(i.id));
    i.links.forEach((u, n) => {
      out.push(
        db.prepare("INSERT INTO initiative_links (initiative_id, position, url) VALUES (?, ?, ?)").bind(i.id, n, u),
      );
    });
  }
  return out;
}
