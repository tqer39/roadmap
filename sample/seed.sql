-- 架空のサンプルデータ。手元の開発とテストで使う（実在の取り組みは入れない。設計書 8.1）
-- 取り組みとタスクが 1 件もない DB にだけ入れる。すでにデータがあれば何も変えない（同じ id の
-- タスクに依存やリンクが混ざらないように）。何度流しても 2 回目からは何もしない。
CREATE TABLE seed_once AS
  SELECT 1 AS ok
  WHERE NOT EXISTS (SELECT 1 FROM initiatives) AND NOT EXISTS (SELECT 1 FROM tasks);
INSERT INTO initiatives (id, title, summary, status, environment)
  SELECT * FROM (VALUES
  ('garden', '庭の手入れ', '春までに家庭菜園を始める', 'active', NULL),
  ('bookshelf', '本棚アプリ', '読んだ本を記録する小さなアプリを作る', 'active', NULL),
  ('trip', '旅行の計画', '夏の旅行の行き先と日程を決める', 'paused', NULL))
  WHERE EXISTS (SELECT 1 FROM seed_once);

INSERT INTO tasks (id, initiative_id, title, status, phase, parent_id, blocked_reason, estimate)
  SELECT * FROM (VALUES
  ('T-1', 'garden', '育てる野菜を決める', 'done', '調査', NULL, NULL, 1),
  ('T-2', 'garden', '土とプランターを用意する', 'in_progress', '実装', NULL, NULL, 2),
  ('T-3', 'garden', '種をまく', 'todo', '実装', NULL, NULL, 1),
  ('T-4', 'bookshelf', '画面の設計', 'done', '設計', NULL, NULL, 2),
  ('T-5', 'bookshelf', '本の登録', 'in_progress', '実装', NULL, NULL, NULL),
  ('T-6', 'bookshelf', 'ISBN から書名を引く', 'todo', '実装', 'T-5', NULL, 2),
  ('T-7', 'bookshelf', '表紙の画像を出す', 'todo', '実装', 'T-5', '画像の利用条件を確かめ中', 1),
  ('T-8', 'trip', '行き先の候補を集める', 'backlog', '調査', NULL, NULL, NULL))
  WHERE EXISTS (SELECT 1 FROM seed_once);

INSERT INTO task_deps (task_id, depends_on)
  SELECT * FROM (VALUES
  ('T-2', 'T-1'),
  ('T-3', 'T-2'),
  ('T-5', 'T-4'))
  WHERE EXISTS (SELECT 1 FROM seed_once);

INSERT INTO task_links (task_id, position, url)
  SELECT * FROM (VALUES
  ('T-5', 0, 'https://example.com/bookshelf/issues/5'))
  WHERE EXISTS (SELECT 1 FROM seed_once);

INSERT INTO milestones (id, initiative_id, name, date)
  SELECT * FROM (VALUES
  ('M-1', 'garden', '種まきを始める', date('now', '+7 days')),
  ('M-2', 'bookshelf', '家族に使ってもらう', date('now', '+12 days')))
  WHERE EXISTS (SELECT 1 FROM seed_once);

DROP TABLE seed_once;
