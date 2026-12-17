import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { loadSample } from "./test/seed";

// サンプルは空の DB にだけ入る。データのある DB では何も変えない（mise run repo:dev を何度流しても安全）。
async function snapshot(db: D1Database) {
  const all = async (sql: string) => (await db.prepare(sql).all()).results;
  return {
    initiatives: await all("SELECT * FROM initiatives ORDER BY id"),
    tasks: await all("SELECT * FROM tasks ORDER BY id"),
    deps: await all("SELECT * FROM task_deps ORDER BY task_id, depends_on"),
    links: await all("SELECT * FROM task_links ORDER BY task_id, position"),
  };
}

describe("sample/seed.sql", () => {
  it("取り組みやタスクがある DB では、同じ id のタスクも含めて何も変えない", async () => {
    const db = env.DB;
    await db.batch([
      db.prepare("DELETE FROM task_links"),
      db.prepare("DELETE FROM task_deps"),
      db.prepare("DELETE FROM tasks"),
      db.prepare("DELETE FROM initiatives"),
      db.prepare("INSERT INTO initiatives (id, title, status) VALUES ('mine', '自分の取り組み', 'active')"),
      db.prepare(
        "INSERT INTO tasks (id, initiative_id, title, status) VALUES ('T-4', 'mine', '既存の T-4', 'todo'), ('T-5', 'mine', '既存の T-5', 'todo')",
      ),
    ]);
    const before = await snapshot(db);
    await loadSample(db);
    expect(await snapshot(db)).toEqual(before);
    expect(before.deps).toEqual([]);
    expect(before.links).toEqual([]);
  });

  it("空の DB には入り、2 回目は何も変えない", async () => {
    const db = env.DB;
    await db.batch([
      db.prepare("DELETE FROM task_links"),
      db.prepare("DELETE FROM task_deps"),
      db.prepare("DELETE FROM tasks"),
      db.prepare("DELETE FROM initiatives"),
    ]);
    await loadSample(db);
    const first = await snapshot(db);
    expect(first.initiatives).toHaveLength(3);
    expect(first.tasks).toHaveLength(8);
    await loadSample(db);
    expect(await snapshot(db)).toEqual(first);
  });
});
