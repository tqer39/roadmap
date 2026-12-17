import { describe, expect, it } from "vitest";
import { pendingWrite, rememberWrite, type TaskWrite, WriteError, writeTask } from "./task-write";

const request: TaskWrite = {
  op: "set_parent",
  actor: "dev",
  op_id: "a98595a4-35a7-4d2c-93e4-a1bfc8f4d84c",
  args: { id: "T-3", version: 7, parent: "T-8" },
};

describe("画面からの親子操作", () => {
  it.each(["{", "null", "[]", '{"op":"add_task"}', '{"op":"delete_task","actor":"dev","op_id":"x","args":{}}'])(
    "壊れた保留 %s は描画に渡さない",
    (value) => {
      expect(pendingWrite("T-3", { getItem: () => value, setItem: () => {}, removeItem: () => {} })).toBeNull();
    },
  );

  it("保持が拒否された要求は送信前に止める", () => {
    expect(() =>
      rememberWrite("T-3", request, {
        getItem: () => null,
        setItem: () => {
          throw new Error("容量不足");
        },
        removeItem: () => {},
      }),
    ).toThrow("容量不足");
  });

  it("利用者が変わったら前の要求を送らず保留を維持する", async () => {
    const urls: unknown[] = [];
    const send: typeof fetch = async (url) => {
      urls.push(url);
      return Response.json({ login: "other", csrf: "test" });
    };
    await expect(writeTask(request, send)).rejects.toMatchObject({ confirmed: false });
    expect(urls).toEqual(["/api/session"]);
  });

  it.each([2, undefined])(
    "作成要求は同じログイン名でも数値 ID が異なるか取得できなければ送らない（%s）",
    async (userId) => {
      const urls: unknown[] = [];
      const send: typeof fetch = async (url) => {
        urls.push(url);
        return Response.json({ login: "dev", userId, csrf: "test" });
      };
      await expect(writeTask({ ...request, userId: 1 }, send)).rejects.toMatchObject({ confirmed: false });
      expect(urls).toEqual(["/api/session"]);
    },
  );

  it("同じ数値 ID でも改名後は送信せず保留を維持する", async () => {
    const urls: unknown[] = [];
    const send: typeof fetch = async (url) => {
      urls.push(url);
      return Response.json(url === "/api/session" ? { userId: 1, login: "renamed", csrf: "test" } : { ok: true });
    };
    await expect(writeTask({ ...request, userId: 1 }, send)).rejects.toMatchObject({ confirmed: false });
    expect(urls).toEqual(["/api/session"]);
  });

  it("利用者確認後に Hub で主体不一致になった場合も作成要求の保留を維持する", async () => {
    const send: typeof fetch = async (url) =>
      url === "/api/session"
        ? Response.json({ login: "dev", userId: 1, csrf: "test" })
        : Response.json({ error: "op_id_reused" }, { status: 409 });
    await expect(writeTask({ ...request, op: "add_task", userId: 1 }, send)).rejects.toMatchObject({
      confirmed: false,
    });
  });

  it.each(["invalid", "not_found", "version_conflict", "conflict", "op_id_reused"])(
    "Hub の %s は照合済みの失敗として扱う",
    async (error) => {
      const send: typeof fetch = async (url) =>
        url === "/api/session"
          ? Response.json({ login: "dev", csrf: "test" })
          : Response.json({ error, message: "操作を拒否しました" }, { status: error === "not_found" ? 404 : 409 });
      await expect(writeTask(request, send)).rejects.toMatchObject({
        confirmed: true,
        message:
          error === "version_conflict" ? "操作を拒否しました。読み直してからやり直してください" : "操作を拒否しました",
      });
    },
  );
  it("移動・再読み込み後に同じ要求を復元し、タスクごとに分け、確定後に消す", () => {
    const data = new Map<string, string>();
    const journal = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => {
        data.set(k, v);
      },
      removeItem: (k: string) => {
        data.delete(k);
      },
    };
    rememberWrite("T-3", request, journal);
    expect(pendingWrite("T-3", journal)).toEqual(request);
    expect(pendingWrite("T-8", journal)).toBeNull();
    rememberWrite("T-3", null, journal);
    expect(pendingWrite("T-3", journal)).toBeNull();
  });
  it("セッションの CSRF と読んだ版を送り、再送でも操作 ID と引数を変えない", async () => {
    const sent: RequestInit[] = [];
    const send: typeof fetch = async (url, init) => {
      if (url === "/api/session") return Response.json({ login: "dev", csrf: "test-csrf" });
      sent.push(init as RequestInit);
      if (sent.length === 1) throw new TypeError("応答を失った");
      return Response.json({ id: "T-3" });
    };
    await expect(writeTask(request, send)).rejects.toThrow("応答を失った");
    await writeTask(request, send);
    expect(sent[0]).toEqual(sent[1]);
    expect(sent[0]).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      headers: { "x-csrf-token": "test-csrf" },
    });
    expect(JSON.parse(sent[0].body as string)).toEqual({ op_id: request.op_id, args: request.args });
  });

  it("サインインが切れたら書き込みを送らない", async () => {
    const urls: unknown[] = [];
    const send: typeof fetch = async (url) => {
      urls.push(url);
      return new Response(null, { status: 401 });
    };
    await expect(writeTask(request, send)).rejects.toMatchObject({ confirmed: false });
    expect(urls).toEqual(["/api/session"]);
  });

  it("503 write_failed は確定した失敗として新しい操作を許可する", async () => {
    const error = "write_failed";
    const send: typeof fetch = async (url) =>
      url === "/api/session"
        ? Response.json({ login: "dev", csrf: "test" })
        : Response.json({ error, message: "新しい op_id でやり直してください" }, { status: 503 });
    await expect(writeTask(request, send)).rejects.toMatchObject({ confirmed: true });
  });

  it("Hub より手前の非 JSON の 4xx では、前回の要求の成否は確定しない", async () => {
    const send: typeof fetch = async (url) =>
      url === "/api/session"
        ? Response.json({ login: "dev", csrf: "test" })
        : new Response("<h1>拒否</h1>", { status: 403 });
    await expect(writeTask(request, send)).rejects.toMatchObject({ confirmed: false, message: "HTTP 403" });
  });

  it.each([
    [503, "maintenance"],
    [401, "unauthorized"],
    [403, "forbidden"],
  ])("再送時の HTTP %s %s では保留を維持する", async (status, error) => {
    const send: typeof fetch = async (url) =>
      url === "/api/session"
        ? Response.json({ login: "dev", csrf: "test" })
        : Response.json({ error, message: "要求は Hub に届かなかった" }, { status });
    await expect(writeTask(request, send)).rejects.toMatchObject({ confirmed: false });
  });

  it("op_aborted を版の衝突という誤った案内に変えない", async () => {
    const send: typeof fetch = async (url) =>
      url === "/api/session"
        ? Response.json({ login: "dev", csrf: "test" })
        : Response.json({ error: "op_aborted", message: "新しい op_id でやり直してください" }, { status: 409 });
    await expect(writeTask(request, send)).rejects.toMatchObject({
      confirmed: true,
      message: "新しい op_id でやり直してください",
    });
  });

  it.each([
    [409, false],
    [400, false],
    [408, false],
    [503, false],
  ])("HTTP %s の確定と不明を区別する", async (status, confirmed) => {
    const send: typeof fetch = async (url) =>
      url === "/api/session"
        ? Response.json({ login: "dev", csrf: "test-csrf" })
        : Response.json({ message: "保存できません" }, { status });
    try {
      await writeTask(request, send);
      throw new Error("成功扱いになった");
    } catch (e) {
      expect(e).toBeInstanceOf(WriteError);
      expect(e).toMatchObject({ confirmed });
    }
  });
});
