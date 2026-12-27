-- 取り組みの版。題名・目的の同時編集を見つける。既定値があるので、版を知らない前の Worker でも追加できる。
ALTER TABLE initiatives ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
