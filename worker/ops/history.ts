// タスク 1 件ごとに読むもの: 履歴（設計書 9 章の詳細の画面）と、長いメモの本文。どちらも読むだけ。
import type { TaskEvent } from "../../shared/types";
import * as f from "./fields";

const LIMIT = 100;

/**
 * 長いメモの本文（YAML の notes/<id>.md から移したもの。tasks.notes_body）。一覧や画面の全体には載せず、
 * タスク 1 件を見るときだけ読む。書く操作はまだ無い（書き込みは本文を変えない）。
 */
export async function notesBody(db: D1Database, id: string): Promise<string | null> {
  const row = await db.prepare("SELECT notes_body FROM tasks WHERE id = ?").bind(f.taskId(id)).first<{
    notes_body: string | null;
  }>();
  return row?.notes_body ?? null;
}

/** 版と更新の記録の項目は毎回変わるので、何が変わったかには数えない。 */
const BOOKKEEPING = new Set(["version", "updated_at", "updated_by"]);

export async function taskEvents(db: D1Database, id: string): Promise<TaskEvent[]> {
  const tid = f.taskId(id);
  const { results } = await db
    .prepare("SELECT id, at, actor, op, before, after FROM events WHERE task_id = ? ORDER BY id DESC LIMIT ?")
    .bind(tid, LIMIT)
    .all<{ id: number; at: string; actor: string; op: string; before: string | null; after: string | null }>();
  return results.map((r) => {
    const before = r.before ? (JSON.parse(r.before) as Record<string, unknown>) : null;
    const after = r.after ? (JSON.parse(r.after) as Record<string, unknown>) : null;
    const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
    const changed = before
      ? [...keys].filter((k) => !BOOKKEEPING.has(k) && JSON.stringify(before[k]) !== JSON.stringify(after?.[k]))
      : [];
    return { id: r.id, at: r.at, actor: r.actor, op: r.op, changed };
  });
}
