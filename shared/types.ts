/** Worker と画面の両方が使う、API の返す形。 */
export type InitiativeRow = {
  id: string;
  title: string;
  summary: string | null;
  status: string;
  /** 末端のタスク（中止を除く）の件数と、そのうち done の件数 */
  total: number;
  done: number;
};

export const STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "canceled"] as const;
export type Status = (typeof STATUSES)[number];
export const CLOSED: readonly Status[] = ["done", "canceled"];

/** 工程。並びはこの順（先頭が早い工程）。schema/roadmap.schema.json と揃える。 */
export const PHASES = ["調査", "設計", "実装", "検証", "リリース"] as const;
export const ENVIRONMENT_MAX_LENGTH = 64;
export const INITIATIVE_STATUSES = ["active", "paused", "done", "canceled"] as const;

/** 引き継ぎ（設計書 3.3）。assignee は claim でだけ入る。 */
export type Handoff = {
  context?: string;
  next_step?: string;
  assignee?: string;
  workspace?: Workspace;
};

/** 作業の場所（設計書 3.3）。path は任意。 */
export type Workspace = { repo: string; branch: string; path?: string };

export type Task = {
  id: string;
  initiative: string;
  title: string;
  status: Status;
  blocked_reason: string | null;
  environment: string | null;
  phase: string | null;
  start: string | null;
  due: string | null;
  estimate: number | null;
  completed: string | null;
  parent: string | null;
  duplicate_of: string | null;
  depends_on: string[];
  related: string[];
  links: string[];
  handoff: Handoff | null;
  /** 短いメモ（notes 表） */
  notes: string | null;
  version: number;
  updated_by: string | null;
  updated_at: string | null;
};

export type Initiative = {
  id: string;
  title: string;
  summary: string | null;
  status: string;
  environment: string | null;
  target: string | null;
  links: string[];
  version: number;
};

/** 取り組みの節目（マイルストーン）。 */
export type Milestone = {
  id: string;
  initiative: string;
  name: string;
  date: string;
  version: number;
  updated_by: string | null;
  updated_at: string | null;
};

/** 画面が 1 回で読む全体（GET /api/board）。today は TIME_ZONE での今日、me は events の actor。 */
export type Board = {
  today: string;
  me: string;
  /** 書く権限があるか。無ければ編集の入口を出さない */
  writable: boolean;
  phases: string[];
  initiatives: Initiative[];
  tasks: Task[];
  milestones: Milestone[];
};

/** /api/live の WebSocket で Hub が送る知らせ。受けたら画面は /api/board を取り直す。 */
export type LiveMessage = { type: "changed" };

/** /api/live を Hub が閉じる理由のコード。これで閉じたら、つなぎ直さずサインインを促す。 */
export const LIVE_SIGNED_OUT = 4401;

/** タスクの履歴の 1 件（GET /api/tasks/:id/events）。changed は変わった項目の名前（追加では空）。 */
export type TaskEvent = { id: number; at: string; actor: string; op: string; changed: string[] };
