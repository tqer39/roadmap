-- 取り組みの節目（名前と日付）。複数の取り組みの節目を 1 つのガントに並べる。
CREATE TABLE milestones (
  id TEXT PRIMARY KEY CHECK (id GLOB 'M-[1-9]*' AND substr(id, 3) NOT GLOB '*[^0-9]*'),
  initiative_id TEXT NOT NULL REFERENCES initiatives (id),
  name TEXT NOT NULL,
  date TEXT NOT NULL CHECK (date BETWEEN '2000-01-01' AND '2099-12-31'),
  version INTEGER NOT NULL DEFAULT 1,
  -- 消しても行は残す。番号を使い回すと、古い画面からの操作が別の節目に当たるため
  deleted_at TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
