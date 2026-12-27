// マイルストーン（取り組みの節目）の追加・変更・削除を、HTTP の入口から確かめる。
import { beforeEach, describe, expect, it } from "vitest";
import type { Board, Milestone } from "../../shared/types";
import { actorOf, call, freshSample, op, rows } from "../test/helpers";

beforeEach(freshSample);

const list = async () => (await (await call("/api/milestones")).json()) as Milestone[];
const add = async (args: Record<string, unknown> = {}) =>
  (await op("add_milestone", { initiative: "trip", name: "出発", date: "2027-07-20", ...args }))
    .body as unknown as Milestone;

describe("マイルストーン", () => {
  it("追加したものを日付の順に返し、画面の全体にも載せて、履歴に残す", async () => {
    const m = await add();
    expect(m).toMatchObject({ id: "M-3", initiative: "trip", name: "出発", date: "2027-07-20", version: 1 });
    const early = await add({ initiative: "garden", date: "2020-01-01" });
    const ids = (await list()).map((x) => x.id);
    expect(ids[0]).toBe(early.id);
    expect(ids.at(-1)).toBe(m.id);
    const board = (await (await call("/api/board")).json()) as Board;
    expect(board.milestones.map((x) => x.id)).toEqual(ids);
    const [event] = await rows("SELECT actor, op, task_id, before, after FROM events ORDER BY id LIMIT 1");
    expect(event).toMatchObject({ actor: actorOf("tester"), op: "add_milestone", task_id: null, before: null });
    expect(JSON.parse(event.after as string)).toEqual(m);
  });

  it("渡したものだけを変え、読んだ版が古ければ断る", async () => {
    const m = await add();
    const edited = await op("edit_milestone", { id: m.id, version: 1, date: "2027-08-01" });
    expect(edited.body).toMatchObject({ name: "出発", initiative: "trip", date: "2027-08-01", version: 2 });
    const stale = await op("edit_milestone", { id: m.id, version: 1, name: "古い画面から" });
    expect(stale).toMatchObject({ status: 409, body: { error: "version_conflict" } });
    expect((await op("remove_milestone", { id: m.id, version: 1 })).status).toBe(409);
    expect((await list()).find((x) => x.id === m.id)).toEqual(edited.body);
  });

  it("消したものは出さず、番号も使い回さない", async () => {
    const m = await add();
    expect((await op("remove_milestone", { id: m.id })).status).toBe(200);
    expect((await list()).map((x) => x.id)).not.toContain(m.id);
    expect((await op("edit_milestone", { id: m.id, version: 2, name: "x" })).status).toBe(404);
    expect((await add()).id).toBe("M-4");
    const events = await rows("SELECT before, after FROM events WHERE op = 'remove_milestone'");
    expect(events).toHaveLength(1);
    expect(events[0].after).toBeNull();
    expect(JSON.parse(events[0].before as string)).toEqual(m);
  });

  it.each([
    ["add_milestone", { initiative: "nothing", name: "a", date: "2027-01-01" }, 404],
    ["add_milestone", { initiative: "trip", name: " ", date: "2027-01-01" }, 400],
    ["add_milestone", { initiative: "trip", name: "a" }, 400],
    ["add_milestone", { initiative: "trip", name: "a", date: "2027-02-30" }, 400],
    ["add_milestone", { initiative: "trip", name: "a", date: "2027-01-01", color: "red" }, 400],
    ["edit_milestone", { id: "M-1" }, 400],
    ["edit_milestone", { id: "M-1", name: "a", version: undefined }, 400],
    ["edit_milestone", { id: "T-1", version: 1, name: "a" }, 400],
    ["remove_milestone", { id: "M-99", version: 1 }, 404],
  ])("%s %j は断り、何も書かない", async (name, args, status) => {
    const before = await rows("SELECT * FROM milestones");
    expect((await op(name, args)).status).toBe(status);
    expect(await rows("SELECT * FROM milestones")).toEqual(before);
    expect(await rows("SELECT * FROM events")).toEqual([]);
  });
});
