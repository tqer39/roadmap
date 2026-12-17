// 認証と認可（設計書 6.2・6.3）。証明は道ごとに決めて混ぜない:
// 画面は Cookie のセッション、CLI とエージェントは個人用のトークン（Authorization: Bearer）。
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { isLocalRequest } from "./config";
import { randomToken, sha256, sign, unsign } from "./crypto";
import { authorizeUrl, fetchUser } from "./github";
import {
  createSession,
  createToken,
  deleteSession,
  findSession,
  findToken,
  listTokens,
  revokeToken,
  type Scope,
  SESSION_DAYS,
  upsertUser,
} from "./store";

export type Principal = {
  kind: "cookie" | "token";
  userId: number;
  login: string;
  /** events の actor に入れる主体。トークンなら名前も添える */
  actor: string;
  scope: Scope;
  admin: boolean;
  csrf?: string;
};

export type AuthEnv = { Bindings: Cloudflare.Env; Variables: { principal: Principal } };
type C = Context<AuthEnv>;

const SESSION_COOKIE = "__Host-roadmap_session";
const OAUTH_COOKIE = "__Host-roadmap_oauth";
const cookieOpts = { path: "/", httpOnly: true, secure: true, sameSite: "Lax" } as const;

type Entry = { login: string; id: number };

/**
 * ALLOWED_GITHUB_LOGINS（カンマ区切り）。先頭が管理者。各項目は `login:GitHub の数値の id` で、
 * 判定は id でする（ログイン名は改名で別の人のものになりうるので、名前は見分けのための札）。
 * 空、または 1 つでも形の違う項目があれば null（誰も入れない）。形の違う項目を読み飛ばすと、
 * 次の人が管理者に繰り上がるなど、設定の誤りで権限が変わってしまうため。
 */
export function allowlist(env: Cloudflare.Env): Entry[] | null {
  const items = (env.ALLOWED_GITHUB_LOGINS ?? "").split(",").map((s) => s.trim());
  const entries: Entry[] = [];
  for (const item of items) {
    const m = /^([A-Za-z0-9-]+):(\d+)$/.exec(item);
    if (!m) return null;
    entries.push({ login: m[1], id: Number(m[2]) });
  }
  return entries.length ? entries : null;
}

/** GitHub の id が一覧にあるか。あれば管理者かどうかを返し、無ければ（一覧が不正なときも）null。 */
export function permit(env: Cloudflare.Env, userId: number): { admin: boolean } | null {
  const list = allowlist(env);
  const i = list ? list.findIndex((e) => e.id === userId) : -1;
  return i < 0 ? null : { admin: i === 0 };
}

const ERRORS = { 400: "invalid", 401: "unauthorized", 403: "forbidden" } as const;
const deny = (c: C, status: 400 | 401 | 403, message: string) => c.json({ error: ERRORS[status], message }, status);

const ownOrigin = (c: C) => new URL(c.req.url).origin;

/**
 * 要求の証明から主体を決める。許可の一覧は要求ごとに見る（外した人のセッションとトークンは、
 * その時点で使えなくなる）。Authorization があればトークンだけを見て、Cookie とは混ぜない。
 */
async function identify(c: C): Promise<Principal | null> {
  const db = c.env.AUTH_DB;
  const auth = c.req.header("authorization");
  if (auth !== undefined) {
    const m = /^Bearer (\S+)$/.exec(auth);
    const t = m ? await findToken(db, m[1]) : null;
    const ok = t && permit(c.env, t.user_id);
    if (!t || !ok) return null;
    return {
      kind: "token",
      userId: t.user_id,
      login: t.login,
      actor: `${t.login}/${t.name}`,
      scope: t.scope,
      admin: ok.admin,
    };
  }
  return sessionPrincipal(c);
}

/**
 * /api/live の Upgrade の確かめ（設計書 6.3）。Cookie のセッションだけを受け、Origin は必ず要る
 * （WebSocket は CORS に守られないため）。Hub に渡すセッションのハッシュを返す。
 */
export async function liveSession(c: C): Promise<{ session: string; userId: number } | { status: 401 | 403 }> {
  if (c.req.header("origin") !== ownOrigin(c)) return { status: 403 };
  const cookie = getCookie(c, SESSION_COOKIE);
  const s = cookie ? await findSession(c.env.AUTH_DB, cookie) : null;
  if (!cookie || !s || !permit(c.env, s.user_id)) return { status: 401 };
  return { session: await sha256(cookie), userId: s.user_id };
}

/** 画面のセッション（Cookie）だけから主体を決める。MCP の同意の画面もこれで確かめる。 */
// biome-ignore lint/suspicious/noExplicitAny: どの Hono の型の Context からも呼ぶ
export async function sessionPrincipal(c: Context<any>): Promise<Principal | null> {
  const cookie = getCookie(c, SESSION_COOKIE);
  const s = cookie ? await findSession(c.env.AUTH_DB, cookie) : null;
  const ok = s && permit(c.env, s.user_id);
  if (!s || !ok) return null;
  return {
    kind: "cookie",
    userId: s.user_id,
    login: s.login,
    actor: s.login,
    scope: "write",
    admin: ok.admin,
    csrf: s.csrf,
  };
}

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * /api/* の認可（設計書 6.3 の表）。
 * - 読む: Cookie か個人用のトークン。Cookie で Origin が付いていれば自分のオリジンと一致すること
 * - 書く: 読み書きの権限。Cookie なら CSRF トークンの見出しと、Origin の一致（無い・null は拒否）
 * - /api/sample・/api/tokens: Cookie の管理者だけ
 */
export const requireAuth: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const p = await identify(c);
  if (!p) return deny(c, 401, "サインインしてください");
  const write = !SAFE.has(c.req.method);
  const origin = c.req.header("origin");
  if (p.kind === "cookie") {
    if (write) {
      if (origin !== ownOrigin(c)) return deny(c, 403, "Origin が違います");
      if (!p.csrf || c.req.header("x-csrf-token") !== p.csrf) return deny(c, 403, "CSRF トークンが違います");
    } else if (origin !== undefined && origin !== ownOrigin(c)) {
      return deny(c, 403, "Origin が違います");
    }
  }
  if (write && p.scope !== "write") return deny(c, 403, "読むだけの権限では書けません");
  const path = c.req.path;
  if (/^\/api\/(sample|tokens)(\/|$)/.test(path) && !(p.kind === "cookie" && p.admin)) {
    return deny(c, 403, "画面でサインインした管理者だけが使えます");
  }
  if (path.startsWith("/api/admin/") && !p.admin) return deny(c, 403, "管理者だけが使えます");
  c.set("principal", p);
  await next();
};

// --- サインイン（GitHub の OAuth。state と PKCE） ---

/**
 * サインインの後に戻る先。自分のオリジンを基準に URL として解析し、同じオリジンのときだけ、その
 * 絶対 URL をそのまま返す（道だけを取り出すと、//evil.example のような道が別のオリジンと読まれうる）。
 * それ以外は自分のオリジンの / 。
 */
function safeNext(c: C, next: string | undefined): string {
  const home = `${ownOrigin(c)}/`;
  if (!next) return home;
  try {
    const u = new URL(next, home);
    return u.origin === ownOrigin(c) ? u.href : home;
  } catch {
    return home;
  }
}

/** OAuth のやり取りの期限（state の Cookie に署名して持つ。GitHub の code の期限とは別）。 */
const OAUTH_SECONDS = 600;

export async function login(c: C) {
  const next = safeNext(c, c.req.query("next"));
  // 手元だけの近道: DEV_LOGIN を置いた localhost では GitHub を通さずにその名前でサインインする
  // （開発用の GitHub App を作るまでの間。許可の一覧の判定は同じように通る）。
  const devLogin = (c.env as OptionalVars).DEV_LOGIN;
  if (devLogin && isLocalRequest(c.req.raw)) return startSession(c, 0, devLogin, next);

  const state = randomToken();
  const verifier = randomToken();
  const expires = Math.floor(Date.now() / 1000) + OAUTH_SECONDS;
  // next（safeNext が確かめた絶対 URL）は encodeURIComponent で包み、空白で区切れるようにする。
  const value = [state, verifier, expires, encodeURIComponent(next)].join(" ");
  setCookie(c, OAUTH_COOKIE, await sign(value, c.env.COOKIE_SECRET), { ...cookieOpts, maxAge: OAUTH_SECONDS });
  return c.redirect(await authorizeUrl(c.env, `${ownOrigin(c)}/oauth/callback`, state, verifier));
}

export async function callback(c: C) {
  const raw = getCookie(c, OAUTH_COOKIE);
  deleteCookie(c, OAUTH_COOKIE, cookieOpts);
  const saved = raw ? await unsign(raw, c.env.COOKIE_SECRET) : null;
  const [state, verifier, expires, next] = saved?.split(" ") ?? [];
  const code = c.req.query("code");
  if (!state || state !== c.req.query("state") || !code) return deny(c, 400, "サインインをやり直してください");
  // 期限切れなら GitHub に問い合わせる前に断る。
  if (!(Number(expires) > Date.now() / 1000)) return deny(c, 400, "サインインの期限が切れました。やり直してください");
  const user = await fetchUser(c.env, code, `${ownOrigin(c)}/oauth/callback`, verifier);
  if (!user) return deny(c, 401, "GitHub で確かめられませんでした");
  return startSession(c, user.id, user.login, safeNext(c, decodeURIComponent(next ?? "")));
}

async function startSession(c: C, id: number, login: string, next: string) {
  if (!permit(c.env, id)) return deny(c, 403, `${login} はこの roadmap を使えません`);
  await upsertUser(c.env.AUTH_DB, id, login);
  const s = await createSession(c.env.AUTH_DB, id);
  setCookie(c, SESSION_COOKIE, s.cookie, { ...cookieOpts, maxAge: SESSION_DAYS * 86400 });
  return c.redirect(next);
}

/** サインアウト。POST だけで、Cookie の書き込みと同じく Origin と CSRF を確かめる。 */
export async function logout(c: C) {
  const cookie = getCookie(c, SESSION_COOKIE);
  const s = cookie ? await findSession(c.env.AUTH_DB, cookie) : null;
  if (!cookie || !s) return deny(c, 401, "サインインしていません");
  if (c.req.header("origin") !== ownOrigin(c) || c.req.header("x-csrf-token") !== s.csrf) {
    return deny(c, 403, "Origin か CSRF トークンが違います");
  }
  await deleteSession(c.env.AUTH_DB, cookie);
  // 失効したセッションの /api/live のソケットも閉じる。
  await c.env.HUB.get(c.env.HUB.idFromName("hub")).closeLive(await sha256(cookie));
  deleteCookie(c, SESSION_COOKIE, cookieOpts);
  return c.json({ ok: true });
}

// --- 主体と個人用のトークン（requireAuth の後に置く） ---

export function session(c: C) {
  c.header("Cache-Control", "no-store");
  const p = c.get("principal");
  return c.json({
    userId: p.userId,
    login: p.login,
    kind: p.kind,
    scope: p.scope,
    admin: p.admin,
    csrf: p.csrf ?? null,
  });
}

export async function issueToken(c: C) {
  c.header("Cache-Control", "no-store");
  const b = (await c.req.json().catch(() => null)) as { name?: unknown; scope?: unknown } | null;
  const name = typeof b?.name === "string" ? b.name.trim() : "";
  if (!name || !/^[\w.-]{1,40}$/.test(name))
    return c.json({ error: "invalid", message: "name は英数字・. _ - の 40 字まで" }, 400);
  if (b?.scope !== "read" && b?.scope !== "write") {
    return c.json({ error: "invalid", message: "scope は read か write" }, 400);
  }
  return c.json(await createToken(c.env.AUTH_DB, c.get("principal").userId, name, b.scope), 201);
}

export async function tokens(c: C) {
  c.header("Cache-Control", "no-store");
  return c.json(await listTokens(c.env.AUTH_DB));
}

export async function revoke(c: C) {
  c.header("Cache-Control", "no-store");
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || !(await revokeToken(c.env.AUTH_DB, id))) {
    return c.json({ error: "not_found", message: "そのトークンはありません" }, 404);
  }
  return c.json({ ok: true });
}
