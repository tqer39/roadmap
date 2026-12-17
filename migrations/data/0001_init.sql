-- データの D1 の表（設計書 5.1）。表の作りだけを書き、データは入れない（サンプルは sample/）。
-- 値の範囲は schema/roadmap.schema.json と揃える。

CREATE TABLE initiatives (
  id TEXT PRIMARY KEY CHECK (id GLOB '[a-z0-9]*' AND id NOT GLOB '*[^a-z0-9-]*'),
  title TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'done', 'canceled')),
  environment TEXT,
  target TEXT,
  legacy TEXT, -- JSON
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE initiative_links (
  initiative_id TEXT NOT NULL REFERENCES initiatives (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  url TEXT NOT NULL CHECK (url LIKE 'http://%' OR url LIKE 'https://%'),
  PRIMARY KEY (initiative_id, position)
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY CHECK (id GLOB 'T-[1-9]*' AND substr(id, 3) NOT GLOB '*[^0-9]*'),
  initiative_id TEXT NOT NULL REFERENCES initiatives (id),
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled')),
  blocked_reason TEXT,
  environment TEXT,
  phase TEXT CHECK (phase IN ('調査', '設計', '実装', '検証', 'リリース')),
  start_date TEXT CHECK (start_date BETWEEN '2000-01-01' AND '2099-12-31'),
  due_date TEXT CHECK (due_date BETWEEN '2000-01-01' AND '2099-12-31'),
  estimate INTEGER CHECK (estimate BETWEEN 1 AND 365),
  completed TEXT CHECK (completed BETWEEN '2000-01-01' AND '2099-12-31'),
  -- 親は何段でも。別の取り組みのタスクも親にできる。循環は書く前に検証で止める（設計書 5.1）
  parent_id TEXT REFERENCES tasks (id),
  duplicate_of TEXT REFERENCES tasks (id),
  handoff TEXT, -- JSON（設計書 3.3）
  legacy TEXT, -- JSON
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  CHECK (parent_id IS NULL OR parent_id <> id),
  CHECK (start_date IS NULL OR due_date IS NULL OR start_date <= due_date)
);
CREATE INDEX tasks_initiative ON tasks (initiative_id);
CREATE INDEX tasks_parent ON tasks (parent_id);

CREATE TABLE task_deps (
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  depends_on TEXT NOT NULL REFERENCES tasks (id),
  PRIMARY KEY (task_id, depends_on),
  CHECK (task_id <> depends_on)
);
CREATE INDEX task_deps_depends_on ON task_deps (depends_on);

CREATE TABLE task_links (
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  url TEXT NOT NULL CHECK (url LIKE 'http://%' OR url LIKE 'https://%'),
  PRIMARY KEY (task_id, position)
);

CREATE TABLE task_relations (
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  related_id TEXT NOT NULL REFERENCES tasks (id),
  PRIMARY KEY (task_id, related_id),
  CHECK (task_id <> related_id)
);

CREATE TABLE notes (
  task_id TEXT PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  body TEXT NOT NULL
);

-- 誰がいつ何を変えたか。追記だけ（設計書 5.1・5.2）
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  actor TEXT NOT NULL,
  op_id TEXT NOT NULL,
  task_id TEXT,
  op TEXT NOT NULL,
  before TEXT, -- JSON
  after TEXT -- JSON
);
CREATE INDEX events_task ON events (task_id);

-- 操作ごとの結果。同じ op_id の再送に前の結果を返す（設計書 4.1）
CREATE TABLE ops (
  op_id TEXT PRIMARY KEY,
  actor TEXT,
  request_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('done', 'aborted')),
  result TEXT, -- JSON
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- 版のガード。batch の先頭で入れ、版が違えば NOT NULL でエラーにして全体を戻す（設計書 4.1）
CREATE TABLE write_guard (ok INTEGER NOT NULL);
