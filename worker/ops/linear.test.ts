// Linear が正本の欄は、同期だけが書ける。HTTP の入口から確かめる（MCP は mcp.test.ts）。
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { linearIssue } from "../../shared/linear";
import { freshSample, makeSession, op, rows } from "../test/helpers";

const url = (key: string) => `https://linear.app/example/issue/${key}/title`;
const notes = (key: string) => `人のメモ\n同期元: linear:id-${key}\nLinear ${key}`;
let ids: Record<"a" | "b" | "c" | "hand", string>;

beforeEach(async () => {
  await freshSample();
  const add = async (title: string, key?: string, more: Record<string, unknown> = {}) => {
    const res = await op(
      "add_task",
      {
        initiative: "garden",
        title,
        ...(key ? { notes: notes(key), links: ["https://linear.app/example/issue/ABC-99", url(key)] } : {}),
        ...more,
      },
      { sync: true },
    );
    expect(res.status).toBe(200);
    return res.body.id as string;
  };
  const a = await add("計画 A", "ABC-1", { due: "2027-03-01" });
  const b = await add("計画 B", "ABC-2", { parent: a });
  const c = await add("計画 C", "ABC-3", { depends_on: [b] });
  ids = { a, b, c, hand: await add("手書き") };
});

const state = async () => ({
  tasks: await rows("SELECT * FROM tasks ORDER BY id"),
  deps: await rows("SELECT * FROM task_deps ORDER BY task_id, depends_on"),
  notes: await rows("SELECT * FROM notes ORDER BY task_id"),
});

describe("Linear のタスク", () => {
  it.each([
    ["edit_task", "a", { title: "別の題名" }, "題名"],
    ["set_status", "a", { status: "done" }, "状態"],
    ["schedule", "a", { due: "2027-04-01" }, "期限"],
    ["schedule", "a", { clear: ["due"] }, "期限"],
    ["schedule", "a", { start: "2027-02-01", due: "2027-04-01" }, "期限"],
    ["depend", "c", { deps: ["a"] }, "依存"],
    ["depend", "c", { deps: ["b"], remove: true }, "依存"],
    ["set_parent", "c", { parent: "a" }, "親子"],
    ["set_parent", "b", { parent: null }, "親子"],
    ["set_parent", "b", { parent: "hand" }, "親子"],
  ] as const)("%s %s %j は 409 で、直す先の Issue を返して何も書かない", async (name, target, args, word) => {
    const real = JSON.parse(JSON.stringify(args), (_k, v) => (Object.hasOwn(ids, v) ? ids[v as "a"] : v));
    const before = await state();
    const res = await op(name, { id: ids[target], ...real });
    expect([res.status, res.body.error]).toEqual([409, "linear_managed"]);
    expect(res.body.message).toContain(word);
    const key = { a: "ABC-1", b: "ABC-2", c: "ABC-3" }[target];
    expect(res.body.url).toBe(url(key));
    expect(res.body.message).toContain(url(key));
    expect(await state()).toEqual(before);
    // 同じ変更を、同期は書ける。
    expect((await op(name, { id: ids[target], ...real }, { sync: true })).status).toBe(200);
  });

  it("開始日・見積もり・工程・待ちの理由・取り組み・リンク・引き継ぎ・担当・メモは書ける", async () => {
    const id = ids.a;
    for (const [name, args] of [
      ["schedule", { start: "2027-02-01", estimate: 3 }],
      ["schedule", { clear: ["start"] }],
      ["set_phase", { phase: "実装" }],
      ["block", { reason: "資材待ち" }],
      ["unblock", {}],
      ["edit_task", { initiative: "bookshelf" }],
      ["edit_task", { notes: `${notes("ABC-1")}\n足したメモ` }],
      ["link", { urls: ["https://example.com/x"] }],
      ["handoff", { next_step: "次" }],
      ["claim", {}],
      // 値が変わらない書き込みは断らない。
      ["edit_task", { title: "計画 A" }],
      ["set_status", { status: "todo" }],
    ] as const) {
      expect([name, (await op(name, { id, ...args })).status]).toEqual([name, 200]);
    }
  });

  it("手書きや Item のタスクが相手の依存・親子は書ける", async () => {
    expect((await op("depend", { id: ids.a, deps: [ids.hand] })).status).toBe(200);
    expect((await op("depend", { id: ids.a, deps: [ids.hand], remove: true })).status).toBe(200);
    expect((await op("set_parent", { id: ids.a, parent: ids.hand })).status).toBe(200);
    expect((await op("set_parent", { id: ids.a, parent: null })).status).toBe(200);
    // 手書きの側から Linear のタスクにつなぐ。
    expect((await op("set_parent", { id: ids.hand, parent: ids.a })).status).toBe(200);
    expect((await op("add_task", { initiative: "garden", title: "子", parent: ids.a })).status).toBe(200);
  });

  it("印は同期だけが付け外しできる", async () => {
    for (const [id, text] of [
      [ids.a, "印を消したメモ"],
      [ids.a, notes("ABC-2")],
      [ids.hand, notes("ABC-7")],
    ]) {
      const res = await op("edit_task", { id, notes: text });
      expect([res.status, res.body.error]).toEqual([409, "linear_managed"]);
    }
    const added = await op("add_task", { initiative: "garden", title: "x", notes: notes("ABC-8") });
    expect(added.status).toBe(409);
    expect((await op("edit_task", { id: ids.a, notes: "切り離し" }, { sync: true })).status).toBe(200);
    expect((await op("set_status", { id: ids.a, status: "done" })).status).toBe(200);
  });

  it("リンクに Issue の URL が無くても断り、別の Issue の URL は返さない", async () => {
    await env.DB.prepare("DELETE FROM task_links WHERE task_id = ? AND url LIKE '%ABC-1/%'").bind(ids.a).run();
    const res = await op("set_status", { id: ids.a, status: "done" });
    expect(res.status).toBe(409);
    expect(res.body).not.toHaveProperty("url");
    expect(res.body.message).toContain("ABC-1");
    expect(res.body.message).not.toContain("ABC-99");
  });

  it("画面のセッションは、同期の見出しを付けても断る", async () => {
    const cookie = await makeSession("owner");
    const get = (path: string, init: RequestInit = {}) =>
      exports.default.fetch(`https://roadmap.test${path}`, {
        ...init,
        headers: { cookie, origin: "https://roadmap.test", ...(init.headers as Record<string, string>) },
      });
    const { csrf } = (await (await get("/api/session")).json()) as { csrf: string };
    const res = await get("/api/ops/set_status", {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": csrf, "roadmap-sync": "1" },
      body: JSON.stringify({ op_id: crypto.randomUUID(), args: { id: ids.a, version: 1, status: "done" } }),
    });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, "linear_managed"]);
  });
});

// tests/test_sync.py の同じ表と揃える。同期と判定が食い違うと、制限だけが残る。
describe("印の読み取り", () => {
  it.each([
    ["メモ\r\n同期元: linear:x1\r\nLinear ABC-1\r\n後", "ABC-1"],
    ["Linear XYZ-9\n同期元: linear:x1\nLinear ABC-1", "ABC-1"],
    ["同期元: linear:x1\nLinear で確認する", null],
    ["同期元: linear:x1\nメモ\nLinear ABC-1", null],
    ["同期元: linear:x1 と書いたメモ", undefined],
  ])("%j", (text, key) => {
    const issue = linearIssue({ notes: text, links: [url("XYZ-9"), url("ABC-1")] });
    expect(issue).toEqual(key === undefined ? null : { key, url: key && url(key) });
  });
});

describe("Linear でないタスク", () => {
  it.each([null, "同期元: item:abc\nItem #1（庭係）", "同期元: github-pr:PR_1"])(
    "印が %j なら制限しない",
    async (text) => {
      const { body } = await op("add_task", { initiative: "garden", title: "作業", ...(text ? { notes: text } : {}) });
      const id = body.id;
      for (const [name, args] of [
        ["edit_task", { title: "別" }],
        ["schedule", { due: "2027-04-01" }],
        ["depend", { deps: [ids.a] }],
        ["set_parent", { parent: ids.hand }],
        ["set_status", { status: "done" }],
        ["edit_task", { notes: "書き直し" }],
      ] as const) {
        expect([name, (await op(name, { id, ...args })).status]).toEqual([name, 200]);
      }
    },
  );
});
