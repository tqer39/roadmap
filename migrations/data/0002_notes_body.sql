-- 短いメモ（notes 表）と分け、YAML の notes/*.md の本文を失わずに移す。
ALTER TABLE tasks ADD COLUMN notes_body TEXT;
