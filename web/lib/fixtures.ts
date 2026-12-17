// テスト用のタスクの組み立て。
import type { Task } from "../../shared/types";
import { buildIndex } from "./model";

export function task(n: number, status: Task["status"], extra: Partial<Task> = {}): Task {
  return {
    id: `T-${n}`,
    initiative: "demo",
    title: `t${n}`,
    status,
    blocked_reason: null,
    environment: null,
    phase: null,
    start: null,
    due: null,
    estimate: null,
    completed: null,
    parent: null,
    duplicate_of: null,
    depends_on: [],
    related: [],
    links: [],
    handoff: null,
    notes: null,
    version: 1,
    updated_by: null,
    updated_at: null,
    ...extra,
  };
}

export const idxOf = (tasks: Task[]) => buildIndex(tasks);

export function must<T>(v: T | undefined | null): T {
  if (v == null) throw new Error("値がありません");
  return v;
}
