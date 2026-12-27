// 書き込みの入口（設計書 4.1・4.2）。Durable Object を 1 つだけ置き、書き込みを 1 件ずつ流す。
// D1 を await している間は別の要求が割り込むので、入力ゲートには頼らず Promise の鎖で順番を守る。
import { DurableObject } from "cloudflare:workers";
import { LIVE_SIGNED_OUT, type LiveMessage } from "../../shared/types";
import { permit } from "../auth";
import { OpError } from "../ops/fields";
import { loadModel } from "../ops/model";
import { planWrite } from "../ops/write";
import { sampleStatements } from "./sample";
import { statements } from "./statements";

export type OpRequest = { op: string; args: unknown; op_id: string; actor: string; sync?: boolean };
export type Outcome<T = unknown> =
  | { ok: true; result: T; replayed?: boolean }
  | { ok: false; status: number; error: string; message: string; url?: string };

export type Mode = "open" | "closing" | "closed";
type HubState = {
  mode: Mode;
  owner: string | null;
  /** 最後に終えた保守の作業。同じ作業 ID の再送に同じ結果を返す。 */
  last: { work_id: string; action: "open" | "release"; result: MaintenanceStatus } | null;
};
export type MaintenanceStatus = {
  mode: Mode;
  owner: string | null;
  queued: number;
  inflight: boolean;
  last_event_id: number | null;
};

/** /api/live を Hub へ渡すときに、Worker が確かめたセッションを載せる見出し。利用者の見出しは渡さない。 */
export const LIVE_HEADERS = { session: "roadmap-live-session", user: "roadmap-live-user" } as const;
/** ソケットごとに持つ値。verified になるまでは知らせを送らない。 */
type LiveAttachment = { userId: number; expires: number; verified: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (status: number, error: string, message: string): Outcome<never> => ({
  ok: false,
  status,
  error,
  message,
});

/** 操作の名前と引数を、キーの順をそろえた JSON にしてから SHA-256 にする。 */
export async function requestHash(op: string, args: unknown): Promise<string> {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v;
  const bytes = new TextEncoder().encode(JSON.stringify(canon({ op, args: args ?? {} })));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Hub extends DurableObject<Cloudflare.Env> {
  private chain: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private state: HubState = { mode: "open", owner: null, last: null };
  /** 起動したときの読み込みと照合。済むまで要求を受けない。 */
  readonly ready: Promise<void>;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get<HubState>("state")) ?? this.state;
      // 再起動の前に結果を確かめられなかった書き込みを、確定か中止のどちらかに決める。
      // D1 の障害で終わらなければ例外になり、次の要求でまたここからやり直す。
      await this.reconcile();
      if (this.state.mode === "closing") await this.setMode("closed");
    });
  }

  // --- 書き込み ---

  async apply(req: OpRequest): Promise<Outcome> {
    await this.ready;
    if (this.state.mode !== "open") return fail(503, "maintenance", "保守のため書き込みを止めています");
    if (typeof req.op_id !== "string" || !UUID.test(req.op_id)) {
      return fail(400, "invalid", "op_id は UUID にしてください");
    }
    this.queued++;
    const run = this.chain.then(() => this.run(req));
    this.chain = run.catch(() => {});
    try {
      const out = await run;
      if (out.ok && !out.replayed) this.notify();
      return out;
    } finally {
      this.queued--;
    }
  }

  private async run(req: OpRequest): Promise<Outcome> {
    const db = this.env.DB;
    await this.reconcile();
    const hash = await requestHash(req.op, req.args);
    // 版の検証より前に、同じ op_id の結果を引く（設計書 4.1）。
    const prev = await db
      .prepare("SELECT actor, request_hash, status, result FROM ops WHERE op_id = ?")
      .bind(req.op_id)
      .first<{ actor: string | null; request_hash: string | null; status: string; result: string | null }>();
    if (prev) {
      if (prev.status === "aborted") {
        return fail(409, "op_aborted", "この op_id の操作は中止になりました。新しい op_id でやり直してください");
      }
      if (prev.actor !== req.actor || prev.request_hash !== hash) {
        return fail(409, "op_id_reused", "この op_id はほかの操作に使われています");
      }
      return { ok: true, result: JSON.parse(prev.result ?? "null"), replayed: true };
    }

    const model = await loadModel(db);
    const now = new Date();
    let plan: ReturnType<typeof planWrite>;
    try {
      plan = planWrite(req.op, model, req.args, {
        actor: req.actor,
        now: now.toISOString().replace(/\.\d+Z$/, "Z"),
        today: localDate(now, (this.env as OptionalVars).TIME_ZONE),
        sync: req.sync,
      });
    } catch (e) {
      if (e instanceof OpError) return { ...fail(e.status, e.code, e.message), ...(e.url ? { url: e.url } : {}) };
      throw e;
    }

    const stmts = statements(db, plan, { op: req.op, op_id: req.op_id, actor: req.actor, request_hash: hash });
    // 送る前に印を残す。結果を受け取れないまま止まっても、次に起きたときに照合できる（設計書 4.2）。
    await this.ctx.storage.put("inflight", req.op_id);
    try {
      await db.batch(stmts);
    } catch (e) {
      const settled = await this.reconcile();
      if (settled?.status === "done") return { ok: true, result: JSON.parse(settled.result ?? "null") };
      // D1 のエラーの文は内部の情報を含みうるので、応答には出さずログにだけ残す。
      console.error("batch failed", req.op, req.op_id, e);
      return fail(503, "write_failed", "書き込めませんでした。新しい op_id でやり直してください");
    }
    await this.ctx.storage.delete("inflight");
    return { ok: true, result: plan.result };
  }

  /** サンプルを入れる（取り組みとタスクが空のときだけ。設計書 10 章の最初の利用者の流れ）。 */
  async loadSample(): Promise<Outcome<{ loaded: boolean }>> {
    await this.ready;
    if (this.state.mode !== "open") return fail(503, "maintenance", "保守のため書き込みを止めています");
    this.queued++;
    const run = this.chain.then(async () => {
      const db = this.env.DB;
      const count = async () =>
        (
          await db.prepare("SELECT (SELECT COUNT(*) FROM initiatives) + (SELECT COUNT(*) FROM tasks) AS n").first<{
            n: number;
          }>()
        )?.n ?? 0;
      if ((await count()) > 0) return { ok: true as const, result: { loaded: false } };
      await db.batch(sampleStatements(db));
      return { ok: true as const, result: { loaded: (await count()) > 0 } };
    });
    this.chain = run.catch(() => {});
    try {
      const out = await run;
      if (out.result.loaded) this.notify();
      return out;
    } finally {
      this.queued--;
    }
  }

  /** inflight の書き込みを、ops に aborted を入れてみることで確定か中止かに決める。 */
  private async reconcile(): Promise<{ status: string; result: string | null } | null> {
    const id = await this.ctx.storage.get<string>("inflight");
    if (!id) return null;
    const db = this.env.DB;
    // 入れば中止で確定（後から元の batch() が届いても、ops の主キーの重複で全体が戻る）。
    // 入らなければ、元の batch() が確定していた。
    await db
      .prepare("INSERT INTO ops (op_id, status) VALUES (?, 'aborted') ON CONFLICT (op_id) DO NOTHING")
      .bind(id)
      .run();
    const row = await db
      .prepare("SELECT status, result FROM ops WHERE op_id = ?")
      .bind(id)
      .first<{ status: string; result: string | null }>();
    await this.ctx.storage.delete("inflight");
    return row;
  }

  // --- 保守のモード（設計書 4.2） ---

  private async save(): Promise<void> {
    await this.ctx.storage.put("state", this.state);
  }

  private async setMode(mode: Mode): Promise<void> {
    this.state.mode = mode;
    await this.save();
  }

  async status(): Promise<MaintenanceStatus> {
    await this.ready;
    const last = await this.env.DB.prepare("SELECT MAX(id) AS id FROM events").first<{ id: number | null }>();
    return {
      mode: this.state.mode,
      owner: this.state.owner,
      queued: this.queued,
      inflight: (await this.ctx.storage.get("inflight")) !== undefined,
      last_event_id: last?.id ?? null,
    };
  }

  /**
   * 保守の要求は、確かめてから状態を保存するまでを 1 件ずつにする。D1 を await している間は
   * 別の要求が割り込む（入力ゲートは外への I/O を守らない）ので、書き込みとは別の鎖で順番を守る。
   */
  private admin: Promise<unknown> = Promise.resolve();
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.admin.then(async () => {
      await this.ready;
      return fn();
    });
    this.admin = run.catch(() => {});
    return run;
  }

  close(workId: string): Promise<Outcome<MaintenanceStatus>> {
    return this.exclusive(async () => {
      if (!UUID.test(workId ?? "")) return fail(400, "invalid", "work_id は UUID にしてください");
      if (this.state.owner && this.state.owner !== workId) {
        return fail(409, "maintenance_owned", "ほかの保守の作業が進んでいます");
      }
      if (!this.state.owner) {
        this.state.owner = workId;
        if (this.state.mode === "open") this.state.mode = "closing";
        await this.save();
      }
      // 初めての close と、照合が失敗した後の同じ作業 ID の再送の両方で、閉じる処理を（重ねずに）始める。
      if (this.state.mode === "closing") this.finishClosing();
      return { ok: true, result: await this.status() };
    });
  }

  /** 閉じる処理が待ち行列に入っているか。入っている間は重ねて入れない。 */
  private closingQueued = false;

  /**
   * 受け付け済みの書き込みが全部終わった後に、inflight を照合してから closed にする
   * （新しい書き込みは closing で断る）。照合が D1 の障害で失敗したら closing・owner・inflight を
   * そのまま残し、同じ作業 ID の close の再送でやり直す。
   */
  private finishClosing(): void {
    if (this.closingQueued) return;
    this.closingQueued = true;
    const run = this.chain.then(async () => {
      try {
        await this.reconcile();
        if (this.state.mode === "closing") await this.setMode("closed");
      } finally {
        this.closingQueued = false;
      }
    });
    this.chain = run.catch((e) => console.error("closing: 照合に失敗しました。close の再送でやり直します", e));
  }

  open(workId: string): Promise<Outcome<MaintenanceStatus>> {
    return this.finish(workId, "open");
  }

  release(workId: string): Promise<Outcome<MaintenanceStatus>> {
    return this.finish(workId, "release");
  }

  /**
   * 作業を終える。open は開けて、release は閉じたまま、owner を空にする。
   * どちらも閉じ終わって（closed: 待ち行列が空で inflight が無い）からだけ通す。
   */
  private finish(workId: string, action: "open" | "release"): Promise<Outcome<MaintenanceStatus>> {
    return this.exclusive(async () => {
      const { owner, last } = this.state;
      if (!workId || owner !== workId) {
        // 応答を失った再送: 今のモードと owner を変えずに、前の結果を返す。
        if (workId && last?.work_id === workId && last.action === action) return { ok: true, result: last.result };
        return fail(409, "not_owner", "この作業 ID は保守の作業を持っていません");
      }
      if (this.state.mode !== "closed") return fail(409, "not_closed", "まだ閉じ終わっていません");
      const result: MaintenanceStatus = {
        ...(await this.status()),
        mode: action === "open" ? "open" : "closed",
        owner: null,
      };
      this.state = { mode: result.mode, owner: null, last: { work_id: workId, action, result } };
      await this.save();
      // 保守の間に D1 へ直に入れた（移行など）ものを、画面に取り直させる。
      this.notify();
      return { ok: true, result };
    });
  }

  /**
   * 作業 ID を失ったときだけ使う。from が今の owner のときだけ引き継ぐ。
   * 先に events へ記録し、記録できたときだけ owner を変える（記録の無い引き継ぎを作らない）。
   */
  takeover(from: string, workId: string, actor: string): Promise<Outcome<MaintenanceStatus>> {
    return this.exclusive(async () => {
      if (!UUID.test(workId ?? "")) return fail(400, "invalid", "work_id は UUID にしてください");
      if (!from || this.state.owner !== from) return fail(409, "not_owner", "from が今の作業 ID と違います");
      try {
        await this.env.DB.prepare("INSERT INTO events (actor, op_id, op, before, after) VALUES (?, ?, ?, ?, ?)")
          .bind(
            actor,
            crypto.randomUUID(),
            "maintenance.takeover",
            JSON.stringify({ owner: from }),
            JSON.stringify({ owner: workId }),
          )
          .run();
      } catch (e) {
        console.error("takeover: events に書けませんでした", e);
        return fail(503, "write_failed", "引き継ぎを記録できなかったので、引き継いでいません");
      }
      this.state.owner = workId;
      await this.save();
      return { ok: true, result: await this.status() };
    });
  }

  // --- 画面への知らせ（設計書 4.3・6.3） ---
  // Hibernation API で持つので、待っている間は Hub が眠っていてもソケットは切れない。

  /**
   * /api/live の WebSocket。Worker が Cookie と Origin を確かめ、セッションのハッシュを LIVE_HEADERS で渡してくる。
   * Worker の確かめとここでの登録の間にログアウトが済むと、closeLive は空振りする。そこで先に登録してから
   * AUTH_DB のセッションを引き直す。ログアウトはセッションを消してから closeLive を呼ぶので、どちらの順に
   * 重なっても閉じる。引き直し終わるまでは知らせを送らない。
   */
  async fetch(request: Request): Promise<Response> {
    const h = request.headers;
    const session = h.get(LIVE_HEADERS.session);
    const userId = Number(h.get(LIVE_HEADERS.user));
    if (h.get("upgrade") !== "websocket" || !session || !Number.isInteger(userId)) {
      return new Response("bad request", { status: 400 });
    }
    const pair = new WebSocketPair();
    const ws = pair[1];
    // セッションのハッシュを札にして、ログアウトのときにそのセッションのソケットだけを閉じる。
    this.ctx.acceptWebSocket(ws, [session]);
    ws.serializeAttachment({ userId, expires: 0, verified: false } satisfies LiveAttachment);
    const row = await this.env.AUTH_DB.prepare("SELECT expires_at FROM sessions WHERE hash = ? AND user_id = ?")
      .bind(session, userId)
      .first<{ expires_at: string }>();
    const expires = row ? Date.parse(row.expires_at) : 0;
    if (expires > Date.now() && permit(this.env, userId) && ws.readyState === WebSocket.OPEN) {
      ws.serializeAttachment({ userId, expires, verified: true } satisfies LiveAttachment);
      await this.armExpiry();
    } else {
      this.shut(ws);
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** ログアウトしたセッションのソケットを閉じる。 */
  closeLive(session: string): void {
    for (const ws of this.ctx.getWebSockets(session)) this.shut(ws);
  }

  /** 画面からは何も受けない（知らせは Hub からの一方向）。 */
  webSocketMessage(): void {}

  /** セッションの期限に起きて、期限の切れたソケットを閉じる。 */
  async alarm(): Promise<void> {
    for (const ws of this.sockets()) this.alive(ws);
    await this.armExpiry();
  }

  /** 書き込みの後に、つながっている画面へ知らせる。中身は送らず、画面が /api/board を取り直す。 */
  private notify(): void {
    const message = JSON.stringify({ type: "changed" } satisfies LiveMessage);
    for (const ws of this.sockets()) {
      if (!this.alive(ws)) continue;
      try {
        ws.send(message);
      } catch {
        // 閉じかけのソケットには送れない。画面はつなぎ直したときに全体を取り直す。
      }
    }
  }

  /** 開いていて、セッションを確かめ終えたソケット。 */
  private sockets(): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN && (ws.deserializeAttachment() as LiveAttachment)?.verified);
  }

  /**
   * セッションの期限内で、許可の一覧にまだ居るか。外れていれば閉じる。一覧を変えると Worker が
   * 再デプロイされてソケットは切れ、つなぎ直しで断られるが、ここでも確かめておく。
   */
  private alive(ws: WebSocket): boolean {
    const a = ws.deserializeAttachment() as LiveAttachment | null;
    if (a && a.expires > Date.now() && permit(this.env, a.userId)) return true;
    this.shut(ws);
    return false;
  }

  private shut(ws: WebSocket): void {
    try {
      ws.close(LIVE_SIGNED_OUT, "signed out");
    } catch {
      // すでに閉じている
    }
  }

  /** 開いているソケットのうち、いちばん早いセッションの期限に起きるようにする。 */
  private async armExpiry(): Promise<void> {
    const next = Math.min(
      ...this.sockets().map(
        (ws) => (ws.deserializeAttachment() as LiveAttachment | null)?.expires ?? Number.POSITIVE_INFINITY,
      ),
    );
    if (!Number.isFinite(next)) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || next < current) await this.ctx.storage.setAlarm(next);
  }
}

/** 完了日などに使う「今日」。TIME_ZONE（IANA の名前）が無ければ UTC。 */
export function localDate(d: Date, timeZone = "UTC"): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
