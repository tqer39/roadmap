// 画面への知らせ（11 章の段 5 の受け入れ条件）: 書き込みがつながっている画面にすぐ届く。
// 期限切れ・失効のセッションのソケットは閉じる。/api/live は Cookie と Origin だけを受ける（設計書 6.3）。
import { runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { type Board, LIVE_SIGNED_OUT, type TaskEvent } from "../../shared/types";
import { sha256 } from "../auth/crypto";
import { bearer, call, freshSample, hub, makeSession, op, raw } from "../test/helpers";

const ORIGIN = "https://roadmap.test";

beforeEach(freshSample);

const upgrade = (headers: Record<string, string>) =>
  exports.default.fetch(new Request(`${ORIGIN}/api/live`, { headers: { upgrade: "websocket", ...headers } }));

/** つないで、届いた知らせと閉じたときのコードを集める。 */
async function connect(cookie: string) {
  const res = await upgrade({ cookie, origin: ORIGIN });
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const messages: unknown[] = [];
  ws.addEventListener("message", (e) => messages.push(JSON.parse(e.data as string)));
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
  return { ws, messages, closed };
}

/** 知らせが届くまで少し待つ（ソケットは別の流れで届く）。 */
async function until(check: () => boolean) {
  for (let i = 0; i < 50 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}

describe("/api/board", () => {
  it("画面に要る全体を 1 回で返す", async () => {
    const res = await raw("/api/board", { headers: { cookie: await makeSession("owner") } });
    expect(res.status).toBe(200);
    const board = (await res.json()) as Board;
    expect(board.me).toBe("owner");
    expect(board.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(board.phases[0]).toBe("調査");
    expect(board.initiatives.map((i) => i.id)).toContain("garden");
    expect(board.tasks.find((t) => t.id === "T-3")).toMatchObject({ initiative: "garden", version: 1 });
  });

  it("サインインしていなければ 401", async () => {
    expect((await raw("/api/board")).status).toBe(401);
  });
});

describe("/api/live", () => {
  it("別の入口からの書き込みが、つながっている画面にすぐ届く", async () => {
    const a = await connect(await makeSession("owner"));
    const b = await connect(await makeSession("helper"));
    expect((await op("set_status", { id: "T-3", status: "in_progress" })).status).toBe(200);
    await until(() => a.messages.length === 1 && b.messages.length === 1);
    expect(a.messages).toEqual([{ type: "changed" }]);

    // 断られた書き込みと、同じ op_id の送り直しでは知らせない
    const op_id = crypto.randomUUID();
    expect((await op("block", { id: "T-3", reason: "x" }, { op_id })).status).toBe(200);
    expect((await op("block", { id: "T-3", reason: "x", version: 2 }, { op_id })).status).toBe(200);
    expect((await op("set_status", { id: "T-3", status: "nope" })).status).toBe(400);
    await new Promise((r) => setTimeout(r, 50));
    expect(a.messages).toHaveLength(2);
    a.ws.close();
    b.ws.close();
  });

  it("ログアウトしたセッションのソケットは閉じ、ほかのセッションは残る", async () => {
    const cookie = await makeSession("owner");
    const mine = await connect(cookie);
    const other = await connect(await makeSession("owner"));
    const session = (await (await raw("/api/session", { headers: { cookie } })).json()) as { csrf: string };
    const out = await raw("/logout", {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "x-csrf-token": session.csrf },
    });
    expect(out.status).toBe(200);
    expect(await mine.closed).toBe(LIVE_SIGNED_OUT);
    expect((await op("unblock", { id: "T-3" })).status).toBe(200);
    await until(() => other.messages.length === 1);
    other.ws.close();
  });

  it("セッションの期限が来たら、Hub がソケットを閉じる", async () => {
    const soon = new Date(Date.now() + 1000).toISOString();
    const live = await connect(await makeSession("owner", soon));
    // Hub は期限の時刻に起きる（アラーム）。手で動かさなくても閉じる。
    expect(await live.closed).toBe(LIVE_SIGNED_OUT);
    expect(await runDurableObjectAlarm(hub())).toBe(false);
  });

  it("Worker の確かめと Hub の登録の間にログアウトが済んだら、知らせを受けずに閉じる", async () => {
    const cookie = await makeSession("owner");
    const hash = await sha256(cookie.split("=")[1]);
    // Worker はセッションを確かめ終えたが、Hub に届く前にログアウトが済んだ（closeLive は空振り）
    await env.AUTH_DB.prepare("DELETE FROM sessions WHERE hash = ?").bind(hash).run();
    await hub().closeLive(hash);
    const res = await hub().fetch("https://hub/live", {
      headers: { upgrade: "websocket", "roadmap-live-session": hash, "roadmap-live-user": "1" },
    });
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const messages: unknown[] = [];
    ws.addEventListener("message", (e) => messages.push(e.data));
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    expect((await op("set_status", { id: "T-3", status: "in_progress" })).status).toBe(200);
    expect(await closed).toBe(LIVE_SIGNED_OUT);
    expect(messages).toEqual([]);
  });

  it("Cookie と自分の Origin の無いつなぎ方は断る", async () => {
    const cookie = await makeSession("owner");
    expect((await upgrade({ cookie })).status).toBe(403);
    expect((await upgrade({ cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await upgrade({ origin: ORIGIN })).status).toBe(401);
    expect((await upgrade({ origin: ORIGIN, ...(await bearer()) })).status).toBe(401);
    expect((await upgrade({ origin: ORIGIN, cookie: await makeSession("stranger") })).status).toBe(401);
    expect((await raw("/api/live", { headers: { cookie, origin: ORIGIN } })).status).toBe(426);
  });

  it("見出しで Hub にセッションを偽って渡せない", async () => {
    const res = await upgrade({
      origin: ORIGIN,
      "roadmap-live-session": "x",
      "roadmap-live-user": "1",
      "roadmap-live-expires": "99999999999999",
    });
    expect(res.status).toBe(401);
  });
});

describe("/api/tasks/:id/events", () => {
  it("タスクの履歴を新しい順に、変わった項目と一緒に返す", async () => {
    expect((await op("set_status", { id: "T-3", status: "in_progress" })).status).toBe(200);
    expect((await op("block", { id: "T-3", reason: "待ち" })).status).toBe(200);
    const res = await call("/api/tasks/T-3/events");
    expect(res.status).toBe(200);
    const events = (await res.json()) as TaskEvent[];
    expect(events.map((e) => [e.op, e.changed])).toEqual([
      ["block", ["blocked_reason"]],
      ["set_status", ["status"]],
    ]);
    expect(events[0].actor).toBe("owner/tester");
    expect(await (await call("/api/tasks/T-2/events")).json()).toEqual([]);
    expect((await call("/api/tasks/x/events")).status).toBe(400);
  });
});
