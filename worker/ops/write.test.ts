// 書き込みの操作の検証（tests/test_roadmap.py の観点を HTTP API で）。断られたら何も書かない。
import { beforeEach, describe, expect, it } from "vitest";
import { actorOf, bearer, call, freshSample, op, raw, rows } from "../test/helpers";

beforeEach(freshSample);

const get = async (path: string) => (await call(path)).json() as Promise<Record<string, unknown>>;
const snapshot = async () => ({
  tasks: await rows("SELECT * FROM tasks ORDER BY id"),
  deps: await rows("SELECT * FROM task_deps ORDER BY task_id, depends_on"),
  events: await rows("SELECT * FROM events"),
  ops: await rows("SELECT * FROM ops"),
});

/** 断られて、D1 が何も変わらないこと。 */
async function refused(name: string, args: Record<string, unknown>, message: RegExp) {
  const before = await snapshot();
  const res = await op(name, args);
  expect(res.status).toBe(400);
  expect(res.body.message).toMatch(message);
  expect(await snapshot()).toEqual(before);
}

describe("検証して、通らなければ何も書かない", () => {
  it("取り組みの HTTP 追加は再送しても一度だけ書き、別の操作の重複 ID と権限なしを拒否する", async () => {
    const op_id = crypto.randomUUID();
    const args = { id: "new-garden", title: "新しい庭", summary: "目的" };
    expect(
      (await raw("/api/ops/add_initiative", { method: "POST", body: JSON.stringify({ op_id, args }) })).status,
    ).toBe(401);
    const request = {
      method: "POST",
      headers: { ...(await bearer()), "content-type": "application/json" },
      body: JSON.stringify({ op_id, args }),
    };
    const first = await call("/api/ops/add_initiative", request);
    expect(first.status).toBe(200);
    const again = await call("/api/ops/add_initiative", request);
    expect(await again.json()).toEqual(await first.json());
    expect(await rows("SELECT * FROM events WHERE op_id = ?", op_id)).toHaveLength(1);
    expect((await op("add_initiative", args)).status).toBe(409);
    expect(await rows("SELECT * FROM initiatives WHERE id = ?", args.id)).toHaveLength(1);
  });
  it.each(["自宅の開発環境", "共有 runner", "Mac Studio", "Raspberry Pi", "GitHub Actions", "🌱".repeat(64)])(
    "自由入力と従来の環境名を保存・取得する（%#）",
    async (environment) => {
      const initiative = await op("add_initiative", { id: "custom", title: "サンプル", summary: "目的", environment });
      expect(initiative.status).toBe(200);
      const task = await op("add_task", { initiative: "custom", title: "作業", environment });
      expect(task.status).toBe(200);
      expect((await get("/api/initiatives/custom")).environment).toBe(environment);
      expect((await get(`/api/tasks/${task.body.id}`)).environment).toBe(environment);
    },
  );

  it.each([
    "",
    "a".repeat(65),
    "🌱".repeat(65),
    " ",
    "\u3000",
    "\ufeff",
    "line\nbreak",
    "ending\n",
    "tab\tname",
    "bad\u0000name",
    "bad\u007fname",
    "bad\u009fname",
  ])("空・上限超過・制御文字の環境名を保存しない（%#）", async (environment) => {
    await refused("add_task", { initiative: "garden", title: "作業", environment }, /environment/);
    const before = await rows("SELECT * FROM initiatives");
    const result = await op("add_initiative", { id: "custom", title: "サンプル", summary: "目的", environment });
    expect(result.status).toBe(400);
    expect(await rows("SELECT * FROM initiatives")).toEqual(before);
  });

  it("存在しない依存・親", async () => {
    await refused("add_task", { initiative: "garden", title: "x", depends_on: ["T-99"] }, /T-99 が存在しません/);
    await refused("set_parent", { id: "T-3", parent: "T-99" }, /T-99 が存在しません/);
  });

  it("依存の循環", async () => {
    await refused("depend", { id: "T-1", deps: ["T-3"] }, /depends_on が循環しています: .*T-1/);
  });

  it("親の循環と、親子の間の依存", async () => {
    await refused("set_parent", { id: "T-5", parent: "T-6" }, /parent が循環しています/);
    await refused("depend", { id: "T-6", deps: ["T-5"] }, /親子の間で depends_on は張れません/);
  });

  it.each([
    ["2026-02-30", /実在する日付/],
    ["2026-13-01", /実在する日付/],
    ["1999-12-31", /2000-01-01〜2099-12-31/],
    ["2100-01-01", /2000-01-01〜2099-12-31/],
  ])("日付 %s を断る", async (d, message) => {
    await refused("schedule", { id: "T-3", due: d }, message);
  });

  it("start が due より後", async () => {
    await refused("schedule", { id: "T-3", start: "2026-05-02", due: "2026-05-01" }, /start（2026-05-02）が due/);
  });

  it("estimate 0 を黙って捨てない", async () => {
    await refused("schedule", { id: "T-3", estimate: 0 }, /estimate は 1〜365/);
  });

  it("http(s) でないリンク", async () => {
    await refused("link", { id: "T-3", urls: ["javascript:alert(1)"] }, /http\(s\)/);
  });

  it("既存のタスクの更新は、読んだ版を省いても null でも断る", async () => {
    for (const version of [undefined, null]) {
      const before = await snapshot();
      const res = await op("block", { id: "T-3", reason: "x", version });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/version/);
      expect(await snapshot()).toEqual(before);
    }
  });

  it.each([
    ["handoff", { id: "T-3", assignee: "ずる" }, /assignee/],
    ["handoff", { id: "T-3", workspace: "example/garden" }, /workspace/],
    ["handoff", { id: "T-3", workspace: { repo: "example/garden" } }, /workspace.branch/],
    ["add_task", { initiative: "garden", title: "x", memo: "y" }, /memo/],
    ["add_task", { initiative: "garden", title: "x", handoff: { assignee: "ずる" } }, /assignee/],
  ])("%s の知らない引数や形の違う値を、受け付けたように見せずに断る（%j）", async (name, args, message) => {
    await refused(name, args, message);
  });

  it("存在しないタスクと操作は 404", async () => {
    expect((await op("block", { id: "T-99", reason: "x" })).status).toBe(404);
    expect((await op("drop_table", {})).status).toBe(404);
  });
});

describe("操作の結果", () => {
  it("子を作り、別取り組みに付け替え、外しても子孫を失わない", async () => {
    const child = await op("add_task", { initiative: "garden", title: "組み立ての子", parent: "T-6" });
    expect(child.status).toBe(200);
    expect(child.body.parent).toBe("T-6");
    expect((await get("/api/tasks/T-5?tree=1")).tree).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: child.body.id, parent: "T-6", version: 1 })]),
    );
    const moved = await op("set_parent", { id: "T-6", parent: "T-8", version: 1 });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ parent: "T-8", version: 2 });
    expect((await get("/api/tasks/T-5?tree=1")).tree).toEqual([expect.objectContaining({ id: "T-7" })]);
    expect((await get("/api/tasks/T-8?tree=1")).tree).toEqual([
      expect.objectContaining({ id: "T-6", parent: "T-8" }),
      expect.objectContaining({ id: child.body.id, parent: "T-6" }),
    ]);
    const stale = await op("set_parent", { id: "T-6", parent: null, version: 1 });
    expect(stale.status).toBe(409);
    expect((await get("/api/tasks/T-6")).parent).toBe("T-8");
    expect((await op("set_parent", { id: "T-6", parent: null, version: 2 })).status).toBe(200);
    expect((await get("/api/tasks/T-6")).children).toEqual([child.body.id]);
    expect((await get(`/api/tasks/${child.body.id}`)).parent).toBe("T-6");
  });

  it("親の削除 API はなく、中止・完了にしても子は変えない", async () => {
    const before = await snapshot();
    expect((await call("/api/tasks/T-5", { method: "DELETE" })).status).toBe(404);
    expect(await snapshot()).toEqual(before);
    const children = (await get("/api/tasks/T-5?tree=1")).tree;
    for (const status of ["canceled", "done"]) {
      expect((await op("set_status", { id: "T-5", status })).status).toBe(200);
      expect((await get("/api/tasks/T-5?tree=1")).tree).toEqual(children);
    }
  });

  it("add_task は次の番号を付け、events に主体を残す", async () => {
    const res = await op(
      "add_task",
      { initiative: "trip", title: "宿を探す", depends_on: ["T-8"], phase: "調査" },
      {
        actor: "agent-a",
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: "T-9",
      initiative: "trip",
      status: "todo",
      version: 1,
      updated_by: actorOf("agent-a"),
    });
    expect(await rows("SELECT actor, task_id, op FROM events")).toEqual([
      { actor: actorOf("agent-a"), task_id: "T-9", op: "add_task" },
    ]);
  });

  it("閉じると完了日が入って待ちの理由が外れ、開け直すと完了日が消える", async () => {
    const done = await op("set_status", { id: "T-7", status: "done" });
    expect(done.body).toMatchObject({ status: "done", blocked_reason: null });
    expect(done.body.completed).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const reopened = await op("set_status", { id: "T-7", status: "todo" });
    expect(reopened.body).toMatchObject({ completed: null, version: 3 });
  });

  it("add_task は閉じたタスクにだけ、渡された完了日を付ける", async () => {
    const task = { initiative: "garden", title: "苗を買う", completed: "2026-04-01" };
    expect((await op("add_task", { ...task, status: "done" })).body).toMatchObject({ completed: "2026-04-01" });
    await refused("add_task", task, /completed は done/);
    await refused("add_task", { ...task, status: "done", completed: "2026-02-30" }, /実在する日付/);
  });

  it("set_status は閉じるときにだけ、渡された完了日を付ける", async () => {
    await refused("set_status", { id: "T-7", status: "todo", completed: "2026-04-01" }, /completed は done/);
    const done = await op("set_status", { id: "T-7", status: "done", completed: "2026-04-01" });
    expect(done.body).toMatchObject({ status: "done", completed: "2026-04-01" });
  });

  it("edit_task は題名と取り組みのうち渡したものだけを変える", async () => {
    const before = await get("/api/tasks/T-3");
    const moved = await op("edit_task", { id: "T-3", initiative: "trip" });
    expect(moved.body).toMatchObject({ initiative: "trip", title: before.title, status: before.status, version: 2 });
    const renamed = await op("edit_task", { id: "T-3", title: "新しい題名" });
    expect(renamed.body).toMatchObject({ initiative: "trip", title: "新しい題名", version: 3 });
    expect((await op("edit_task", { id: "T-3", title: "古い画面から", version: 1 })).status).toBe(409);
    expect((await op("edit_task", { id: "T-3", initiative: "nowhere" })).status).toBe(404);
    await refused("edit_task", { id: "T-3", title: " " }, /title/);
    await refused("edit_task", { id: "T-3" }, /どれかを付けて/);
    expect((await op("edit_task", { id: "T-3", notes: "同期の印" })).body).toMatchObject({ title: "新しい題名" });
    expect((await get("/api/tasks/T-3")).notes).toBe("同期の印");
    await refused("edit_task", { id: "T-3", status: "done" }, /受け付けません/);
  });

  it("schedule は値を入れ、clear で消す", async () => {
    await op("schedule", { id: "T-3", start: "2026-04-01", due: "2026-04-10", estimate: 3 });
    const res = await op("schedule", { id: "T-3", clear: ["start", "estimate"] });
    expect(res.body).toMatchObject({ start: null, due: "2026-04-10", estimate: null });
  });

  it("handoff は書いた欄だけを変え、workspace は repo・branch・path を持ち、assignee は claim でだけ入る", async () => {
    const workspace = { repo: "example/garden", branch: "feat/seeds", path: "docs" };
    await op("handoff", { id: "T-3", context: "土は買った", next_step: "種を選ぶ", workspace });
    await op("claim", { id: "T-3" }, { actor: "agent-a" });
    const res = await op("handoff", { id: "T-3", next_step: null });
    expect(res.body.handoff).toEqual({ context: "土は買った", workspace, assignee: actorOf("agent-a") });
    expect((await get("/api/tasks/T-3")).handoff).toEqual(res.body.handoff);
  });

  it("add_task の短いメモと引き継ぎを保存し、読み直せる", async () => {
    const res = await op("add_task", {
      initiative: "garden",
      title: "肥料を選ぶ",
      notes: "有機のものにする",
      handoff: { next_step: "店で聞く", workspace: { repo: "example/garden", branch: "main" } },
    });
    expect(res.status).toBe(200);
    expect(await get(`/api/tasks/${res.body.id}`)).toMatchObject({
      notes: "有機のものにする",
      handoff: { next_step: "店で聞く", workspace: { repo: "example/garden", branch: "main" } },
    });
  });

  it("next は担当が空か自分のものだけを返す", async () => {
    await op("set_status", { id: "T-8", status: "todo" });
    await op("claim", { id: "T-8" }, { actor: "agent-a" });
    const ids = async (actor: string) =>
      ((await (await raw("/api/next", { headers: await bearer(actor) })).json()) as { id: string }[]).map((t) => t.id);
    expect(await ids("agent-a")).toContain("T-8");
    expect(await ids("agent-b")).not.toContain("T-8");
  });

  it("取り組みの進み具合は末端だけを数える", async () => {
    // bookshelf: T-4 done、T-5 は T-6・T-7 の親（数えない）
    const list = (await (await call("/api/initiatives")).json()) as { id: string; done: number; total: number }[];
    expect(list.find((i) => i.id === "bookshelf")).toMatchObject({ done: 1, total: 3 });
  });

  it("show は依存される側・子を返し、tree で子孫を返す", async () => {
    expect(await get("/api/tasks/T-5")).toMatchObject({ dependents: [], children: ["T-6", "T-7"] });
    const tree = (await get("/api/tasks/T-5?tree=1")).tree as { id: string; waits_on: string[] }[];
    expect(tree.map((t) => t.id)).toEqual(["T-6", "T-7"]);
    expect(tree[0].waits_on).toEqual(["T-4"]);
  });

  it("link は取り組みにも付けられ、重複を足さない", async () => {
    await op("link", { id: "trip", urls: ["https://example.com/a", "https://example.com/a"] });
    expect((await get("/api/initiatives/trip")).links).toEqual(["https://example.com/a"]);
  });
});
