// 取り組みの追加と、題名・目的の変更を確かめる。
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Board, Initiative } from "../../shared/types";
import { actorOf, bearer, call, freshSample, makeToken, op, raw, rows } from "../test/helpers";
import type { Model } from "./model";
import { planWrite } from "./write";

const model = (): Model => ({ initiatives: new Map(), tasks: new Map(), milestones: new Map(), lastMilestone: 0 });
const ctx = { actor: "sample", now: "2027-01-01T00:00:00Z", today: "2027-01-01" };

describe("取り組みの作成計画", () => {
  it("空のモデルから作成し、モデル自体を変更しない", () => {
    const m = model();
    const result = planWrite(
      "add_initiative",
      m,
      { id: "garden", title: "庭", summary: "野菜を育てる", environment: "自宅", target: "2027-04-01" },
      ctx,
    );
    expect(result.changes).toHaveLength(1);
    expect(result.result).toMatchObject({ id: "garden", status: "active", environment: "自宅", target: "2027-04-01" });
    expect(m.initiatives.size).toBe(0);
  });
  it.each([{ id: "日本語" }, { title: " " }, { target: "2027-02-30" }, { extra: true }])(
    "不正な値は計画を作らない（%#）",
    (change) => {
      expect(() =>
        planWrite("add_initiative", model(), { id: "garden", title: "庭", summary: "目的", ...change }, ctx),
      ).toThrow();
    },
  );
});

describe("取り組みの題名と目的の変更", () => {
  beforeEach(freshSample);
  const get = async () => (await (await call("/api/initiatives/garden")).json()) as Initiative;
  const stored = () => rows("SELECT * FROM initiatives ORDER BY id");

  it("渡した欄だけを変え、画面の全体と履歴に残す", async () => {
    const before = await get();
    expect(before.version).toBe(1);
    const edited = await op("edit_initiative", { id: "garden", version: 1, title: "新しい庭" });
    expect(edited).toMatchObject({
      status: 200,
      body: { id: "garden", title: "新しい庭", summary: before.summary, status: before.status, version: 2 },
    });
    const second = await op("edit_initiative", { id: "garden", version: 2, summary: "" });
    expect(second.body).toMatchObject({ title: "新しい庭", summary: "", version: 3 });
    const board = (await (await call("/api/board")).json()) as Board;
    expect(board.initiatives.find((i) => i.id === "garden")).toEqual(second.body);
    const events = await rows("SELECT actor, op, task_id, before, after FROM events ORDER BY id");
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ actor: actorOf("tester"), op: "edit_initiative", task_id: null });
    expect(JSON.parse(events[0].before as string)).toMatchObject({ title: before.title, version: 1 });
    expect(JSON.parse(events[0].after as string)).toEqual(edited.body);
  });

  it("同じ op_id の再送は一度だけ書き、古い版と別の内容は断る", async () => {
    const op_id = crypto.randomUUID();
    const args = { id: "garden", version: 1, title: "新しい庭" };
    const first = await op("edit_initiative", args, { op_id });
    expect(await op("edit_initiative", args, { op_id })).toEqual(first);
    expect((await op("edit_initiative", { ...args, title: "別" }, { op_id })).body.error).toBe("op_id_reused");
    const stale = await op("edit_initiative", { ...args, summary: "古い画面から" });
    expect(stale).toMatchObject({ status: 409, body: { error: "version_conflict" } });
    expect(await get()).toMatchObject({ title: "新しい庭", version: 2 });
    expect(await rows("SELECT * FROM events")).toHaveLength(1);
  });

  it("リンクの追加でも版を進め、題名と目的は保つ", async () => {
    const before = await get();
    const linked = await op("link", { id: "garden", urls: ["https://example.com/new"] });
    expect(linked.body).toMatchObject({ title: before.title, summary: before.summary, version: 2 });
    expect((await get()).version).toBe(2);
  });

  it.each([
    [{ version: 1, title: "" }, 400],
    [{ version: 1, title: " " }, 400],
    [{ version: 1, title: 1 }, 400],
    [{ version: 1, summary: 1 }, 400],
    [{ version: 1 }, 400],
    [{ title: "版なし" }, 400],
    [{ version: 1, title: "a", status: "done" }, 400],
    [{ version: 1, title: "a", new_id: "other" }, 400],
    [{ id: "nothing", version: 1, title: "a" }, 404],
  ])("%j は断り、何も書かない", async (args, status) => {
    const before = await stored();
    expect((await op("edit_initiative", { id: "garden", ...args })).status).toBe(status);
    expect(await stored()).toEqual(before);
    expect(await rows("SELECT * FROM events")).toEqual([]);
  });

  it("読むだけの権限では断り、画面の全体でも書けないと伝える", async () => {
    const headers = { authorization: `Bearer ${await makeToken("owner", "reader", "read")}` };
    const body = JSON.stringify({
      op_id: crypto.randomUUID(),
      args: { id: "garden", version: 1, title: "a" },
    });
    expect((await raw("/api/ops/edit_initiative", { method: "POST", headers, body })).status).toBe(403);
    const writable = async (h: Record<string, string>) =>
      ((await (await raw("/api/board", { headers: h })).json()) as Board).writable;
    expect(await writable(headers)).toBe(false);
    expect(await writable(await bearer())).toBe(true);
  });

  it("移行の後も、版を知らない前の Worker の文で追加した取り組みを変えられる", async () => {
    await env.DB.prepare(
      "INSERT INTO initiatives (id, title, summary, status, environment, target) VALUES ('old', '前の版', '', 'active', NULL, NULL)",
    ).run();
    expect((await op("edit_initiative", { id: "old", version: 1, title: "次の版" })).status).toBe(200);
  });
});
