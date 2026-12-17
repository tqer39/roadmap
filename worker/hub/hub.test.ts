/// <reference types="vite/client" />
// 設計書 4.1・4.2 の受け入れ条件（11 章の段 2）。
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { loadModel } from "../ops/model";
import { planWrite } from "../ops/write";
import { actorOf, call, freshSample, hub, op, rows, withFailingEvents, withFailingInsert } from "../test/helpers";
import { requestHash } from "./hub";
import { statements } from "./statements";

beforeEach(freshSample);

const task = async (id: string) => (await call(`/api/tasks/${id}`)).json() as Promise<Record<string, unknown>>;
const eventCount = async (id?: string) =>
  (
    await rows<{ n: number }>(`SELECT COUNT(*) AS n FROM events ${id ? "WHERE task_id = ?" : ""}`, ...(id ? [id] : []))
  )[0].n;

describe("書き込みの直列化（4.1）", () => {
  it("同じタスクへの claim を同時に 2 つ送ると、片方だけが成功する", async () => {
    const [a, b] = await Promise.all([
      op("claim", { id: "T-3" }, { actor: "agent-a" }),
      op("claim", { id: "T-3" }, { actor: "agent-b" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = actorOf(a.status === 200 ? "agent-a" : "agent-b");
    expect((await task("T-3")).handoff).toEqual({ assignee: winner });
    expect(await eventCount("T-3")).toBe(1);
  });

  it("A→B と B→A の依存を同時に送ると、片方は循環で断られ、D1 に循環が残らない", async () => {
    const [a, b] = await Promise.all([
      op("depend", { id: "T-3", deps: ["T-8"] }),
      op("depend", { id: "T-8", deps: ["T-3"] }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect((a.status === 400 ? a : b).body.message).toMatch(/循環/);
    const deps = await rows(
      "SELECT * FROM task_deps WHERE (task_id, depends_on) IN (VALUES ('T-3', 'T-8'), ('T-8', 'T-3'))",
    );
    expect(deps).toHaveLength(1);
  });

  it("同じ版を読んだ 2 つの更新は、後のものが断られ、タスクも events も変わらない", async () => {
    const first = await op("set_phase", { id: "T-3", phase: "検証", version: 1 });
    expect(first.status).toBe(200);
    const before = await task("T-3");
    const events = await eventCount();
    const second = await op("block", { id: "T-3", reason: "古い版からの更新", version: 1 });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe("version_conflict");
    expect(await task("T-3")).toEqual(before);
    expect(await eventCount()).toBe(events);
  });

  it("同じ op_id の作成を 2 回送ると、タスクも events も 1 件で、2 回目は 1 回目の結果を返す", async () => {
    const op_id = crypto.randomUUID();
    const args = { initiative: "garden", title: "水やりの当番を決める" };
    const [a, b] = await Promise.all([op("add_task", args, { op_id }), op("add_task", args, { op_id })]);
    expect(a.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(await rows("SELECT id FROM tasks WHERE title = ?", args.title)).toHaveLength(1);
    expect(await rows("SELECT * FROM events WHERE op_id = ?", op_id)).toHaveLength(1);
  });

  it("成功した更新の応答を失い、同じ op_id と元の版で再送すると、1 回目の結果が返り 1 回分だけ変わる", async () => {
    const op_id = crypto.randomUUID();
    const args = { id: "T-3", status: "in_progress", version: 1 };
    const first = await op("set_status", args, { op_id });
    const again = await call("/api/ops/set_status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op_id, args }),
    });
    expect(again.status).toBe(200);
    expect(again.headers.get("roadmap-replayed")).toBe("true");
    expect(await again.json()).toEqual(first.body);
    expect((await task("T-3")).version).toBe(2);
    expect(await eventCount("T-3")).toBe(1);
  });

  it("同じ op_id で別の主体や別の内容を送ると断られ、1 回目の結果は返らない", async () => {
    const op_id = crypto.randomUUID();
    await op("block", { id: "T-3", reason: "秘密の理由" }, { op_id, actor: "agent-a" });
    for (const res of [
      await op("block", { id: "T-3", reason: "秘密の理由" }, { op_id, actor: "agent-b" }),
      await op("block", { id: "T-3", reason: "別の理由" }, { op_id, actor: "agent-a" }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("op_id_reused");
      expect(JSON.stringify(res.body)).not.toContain("秘密の理由");
    }
    expect(await eventCount("T-3")).toBe(1);
  });

  it("版のガード: 読んだ後に版が変わっていれば、batch() 全体が戻る", async () => {
    const db = env.DB;
    const model = await loadModel(db);
    const plan = planWrite(
      "block",
      model,
      { id: "T-3", reason: "x", version: 1 },
      { actor: "t", now: "2026-01-01T00:00:00Z", today: "2026-01-01" },
    );
    await db.prepare("UPDATE tasks SET version = 5 WHERE id = 'T-3'").run();
    const meta = { op: "block", op_id: crypto.randomUUID(), actor: "t", request_hash: "h" };
    await expect(db.batch(statements(db, plan, meta))).rejects.toThrow();
    expect((await rows("SELECT blocked_reason FROM tasks WHERE id = 'T-3'"))[0]).toEqual({ blocked_reason: null });
    expect(await eventCount()).toBe(0);
    expect(await rows("SELECT * FROM ops")).toEqual([]);
  });
});

// --- 保守のモード（4.2） ---

const W = () => crypto.randomUUID();
const status = () => hub().status();

/** inflight を残したまま止まった状態を作る。committed なら batch() は D1 で確定している。 */
async function crashMidWrite(committed: boolean) {
  const db = env.DB;
  const op_id = crypto.randomUUID();
  const plan = planWrite(
    "block",
    await loadModel(db),
    { id: "T-3", reason: "途中で止まった", version: 1 },
    {
      actor: "t",
      now: "2026-01-01T00:00:00Z",
      today: "2026-01-01",
    },
  );
  const stmts = statements(db, plan, { op: "block", op_id, actor: "t", request_hash: await requestHash("block", {}) });
  if (committed) await db.batch(stmts);
  const work = W();
  await runInDurableObject(hub(), async (_o, state) => {
    await state.storage.put("inflight", op_id);
    await state.storage.put("state", { mode: "closing", owner: work, last: null });
  });
  await abortAllDurableObjects();
  return { op_id, stmts, work };
}

describe("保守のモード（4.2）", () => {
  it("closing の途中で再起動すると、照合が済んでから closed になり、書き込みは中止で確定する", async () => {
    const { op_id, work } = await crashMidWrite(false);
    expect(await status()).toMatchObject({ mode: "closed", owner: work, inflight: false, queued: 0 });
    expect(await rows("SELECT status FROM ops WHERE op_id = ?", op_id)).toEqual([{ status: "aborted" }]);
  });

  it("確定していた書き込みは、照合で done と分かり、そのまま残る", async () => {
    const { op_id } = await crashMidWrite(true);
    expect(await status()).toMatchObject({ mode: "closed", inflight: false });
    expect(await rows("SELECT status FROM ops WHERE op_id = ?", op_id)).toEqual([{ status: "done" }]);
    expect((await task("T-3")).blocked_reason).toBe("途中で止まった");
  });

  it("中止と決めた後に元の batch() が届いても、タスクも events も変わらない", async () => {
    const { stmts } = await crashMidWrite(false);
    await status();
    await expect(env.DB.batch(stmts)).rejects.toThrow();
    expect((await task("T-3")).blocked_reason).toBeNull();
    expect(await eventCount()).toBe(0);
  });

  it("中止になった op_id の再送は断られる", async () => {
    const { op_id, work } = await crashMidWrite(false);
    await hub().open(work);
    const res = await op("block", { id: "T-3", reason: "途中で止まった" }, { op_id });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("op_aborted");
  });

  it("閉じている間の書き込みは断られ、受け付け済みの書き込みは終わってから閉じる", async () => {
    const w = W();
    // 同じ Hub の中で、書き込みを受け付けた直後に閉じる要求を出す。
    const pending = await runInDurableObject(hub(), async (obj) => {
      const write = obj.apply({
        op: "set_phase",
        args: { id: "T-3", phase: "調査", version: 1 },
        op_id: W(),
        actor: "t",
      });
      const closed = await obj.close(w);
      expect(closed).toMatchObject({ ok: true, result: { mode: "closing", queued: 1 } });
      return write;
    });
    expect(pending.ok).toBe(true);
    expect(await status()).toMatchObject({ mode: "closed", owner: w, queued: 0, inflight: false });
    expect((await task("T-3")).phase).toBe("調査");
    const refused = await op("set_phase", { id: "T-3", phase: "設計" });
    expect(refused.status).toBe(503);
  });

  it("閉じる要求の応答を失っても、同じ作業 ID で送り直せば自分が owner だと分かる", async () => {
    const w = W();
    await hub().close(w);
    const again = await hub().close(w);
    expect(again).toMatchObject({ ok: true, result: { owner: w } });
  });

  it("A が止めた後は、B や ID の無い要求が開けようとしても断られ、閉じたまま owner は A", async () => {
    const a = W();
    await hub().close(a);
    expect((await status()).mode).toBe("closed");
    for (const res of [await hub().open(W()), await hub().open(""), await hub().release(W())]) {
      expect(res).toMatchObject({ ok: false, status: 409 });
    }
    expect(await status()).toMatchObject({ mode: "closed", owner: a });
    const http = await call("/api/admin/maintenance/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(http.status).toBe(409);
  });

  it("A と B の閉じる要求が重なると owner は片方だけで、もう片方は 409。A は送り直しで区別できる", async () => {
    const a = W();
    const b = W();
    const [ra, rb] = await Promise.all([hub().close(a), hub().close(b)]);
    expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
    const owner = (await status()).owner;
    expect([a, b]).toContain(owner);
    const again = await hub().close(a);
    expect(again.ok).toBe(owner === a);
  });

  it("A の open の応答を失って送り直しても成功し、その間に B が閉じていれば B の owner は変わらない", async () => {
    const a = W();
    const b = W();
    await hub().close(a);
    const first = await hub().open(a);
    expect(first).toMatchObject({ ok: true, result: { mode: "open", owner: null } });
    await hub().close(b);
    const again = await hub().open(a);
    expect(again).toEqual(first);
    expect(await status()).toMatchObject({ owner: b });
  });

  it("release は閉じたまま owner を空にし、takeover は今の owner からだけ引き継ぐ", async () => {
    const a = W();
    const c = W();
    await hub().close(a);
    expect(await hub().takeover(W(), c, "admin")).toMatchObject({ ok: false, status: 409 });
    expect(await hub().takeover(a, c, "admin")).toMatchObject({ ok: true, result: { owner: c } });
    expect(await rows("SELECT op, actor FROM events")).toEqual([{ op: "maintenance.takeover", actor: "admin" }]);
    expect(await hub().release(c)).toMatchObject({ ok: true, result: { mode: "closed", owner: null } });
    expect((await op("set_phase", { id: "T-3", phase: "調査" })).status).toBe(503);
  });
});

describe("保守の要求の直列化（4.2）", () => {
  it("同じ作業からの引き継ぎを並べても 1 件だけ通り、記録も 1 件", async () => {
    const a = W();
    await hub().close(a);
    const [x, y] = await Promise.all([hub().takeover(a, W(), "admin"), hub().takeover(a, W(), "admin")]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    const owner = (await status()).owner;
    expect(owner).toBe(((x.ok ? x : y) as { result: { owner: string } }).result.owner);
    expect(await rows("SELECT after FROM events")).toEqual([{ after: JSON.stringify({ owner }) }]);
  });

  it("引き継ぎの記録が書けなければ、owner も変わらない", async () => {
    const a = W();
    await hub().close(a);
    const res = await withFailingEvents(async () => ({ ...(await hub().takeover(a, W(), "admin")) }));
    expect(res).toMatchObject({ ok: false, status: 503, error: "write_failed" });
    expect(JSON.stringify(res)).not.toContain("internal-detail-xyz");
    expect((await status()).owner).toBe(a);
    expect(await eventCount()).toBe(0);
  });

  it("受け付け済みの書き込みが残る closing の間は、同じ作業でも open・release できない", async () => {
    const w = W();
    const done = await runInDurableObject(hub(), async (obj) => {
      const write = obj.apply({
        op: "set_phase",
        args: { id: "T-3", phase: "調査", version: 1 },
        op_id: W(),
        actor: "t",
      });
      await obj.close(w);
      const early = [await obj.open(w), await obj.release(w)];
      return { write, early };
    });
    for (const r of done.early) expect(r).toMatchObject({ ok: false, error: "not_closed" });
    expect((await done.write).ok).toBe(true);
    expect(await status()).toMatchObject({ mode: "closed", owner: w });
    expect(await hub().open(w)).toMatchObject({ ok: true, result: { mode: "open" } });
  });
});

describe("閉じる途中の照合の失敗（4.2）", () => {
  /** 待ち行列の後ろまで流れるのを待つ（閉じる処理は close の応答の後に進む）。 */
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      const s = await status();
      if (s.mode !== "closing") return s;
      await new Promise((r) => setTimeout(r, 10));
    }
    return status();
  };

  it("照合が失敗すると閉じたことにせず、障害が直った後の同じ作業 ID の再送で照合をやり直す", async () => {
    const w = W();
    const op_id = W();
    await runInDurableObject(hub(), async (_o, state) => {
      await state.storage.put("inflight", op_id);
    });
    await withFailingInsert("ops", async () => {
      await hub().close(w);
      await settle();
      expect(await status()).toMatchObject({ mode: "closing", owner: w, inflight: true, queued: 0 });
      // 障害の間も、書き込みは断り、ほかの作業は閉じられず、同じ作業でも開けられない。
      expect((await op("set_phase", { id: "T-3", phase: "調査" })).status).toBe(503);
      expect(await hub().close(W())).toMatchObject({ ok: false, status: 409 });
      expect(await hub().open(w)).toMatchObject({ ok: false, error: "not_closed" });
    });
    expect(await status()).toMatchObject({ mode: "closing", owner: w, inflight: true });
    // 同じ作業 ID を 2 回送っても、照合は重ならない。
    await Promise.all([hub().close(w), hub().close(w)]);
    expect(await settle()).toMatchObject({ mode: "closed", owner: w, inflight: false, queued: 0 });
    expect(await rows("SELECT status FROM ops WHERE op_id = ?", op_id)).toEqual([{ status: "aborted" }]);
    expect(await hub().open(w)).toMatchObject({ ok: true, result: { mode: "open" } });
  });
});

describe("書き込みの失敗", () => {
  it("D1 のエラーの文を応答に出さない", async () => {
    const res = await withFailingEvents(() => op("block", { id: "T-3", reason: "x" }));
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("write_failed");
    expect(JSON.stringify(res.body)).not.toContain("internal-detail-xyz");
    expect((await task("T-3")).blocked_reason).toBeNull();
  });
});

describe("データの D1 へ書く SQL は Hub だけが持つ（4.1）", () => {
  // worker/auth/ は認証の D1（AUTH_DB）だけを読み書きする。
  const sources = import.meta.glob(["../**/*.ts", "!../**/*.test.ts", "!../test/**", "!../hub/**", "!../auth/**"], {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;
  const auth = import.meta.glob(["../auth/*.ts", "!../auth/*.test.ts"], {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  it("worker/hub/ と worker/auth/ の外に INSERT・UPDATE・DELETE・REPLACE が無い", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(3);
    const offenders = Object.entries(sources)
      .filter(([, src]) => /\b(INSERT|UPDATE|DELETE|REPLACE)\b\s/.test(src))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("worker/auth/ はデータの D1（DB）に触れない", () => {
    expect(Object.keys(auth).length).toBeGreaterThan(2);
    expect(Object.entries(auth).filter(([, src]) => /\.DB\b/.test(src))).toEqual([]);
  });
});
