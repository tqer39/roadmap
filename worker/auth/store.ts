// AUTH_DB の読み書き（利用者・セッション・個人用のトークン）。データの D1 には触れない。
import { randomToken, sha256 } from "./crypto";

export const SESSION_DAYS = 30;
const iso = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z");

export async function upsertUser(db: D1Database, id: number, login: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (id, login, last_login_at) VALUES (?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET login = excluded.login, last_login_at = excluded.last_login_at`,
    )
    .bind(id, login, iso(new Date()))
    .run();
}

export async function createSession(db: D1Database, userId: number) {
  const cookie = randomToken();
  const csrf = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await db
    .prepare("INSERT INTO sessions (hash, user_id, csrf, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(cookie), userId, csrf, iso(expires))
    .run();
  return { cookie, csrf, expires };
}

export type SessionRow = { user_id: number; login: string; csrf: string; expires_at: string };

/** 期限内のセッション。無い・期限切れなら null。 */
export async function findSession(db: D1Database, cookie: string): Promise<SessionRow | null> {
  return db
    .prepare(
      `SELECT s.user_id, u.login, s.csrf, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.hash = ? AND s.expires_at > ?`,
    )
    .bind(await sha256(cookie), iso(new Date()))
    .first<SessionRow>();
}

export async function deleteSession(db: D1Database, cookie: string): Promise<void> {
  await db
    .prepare("DELETE FROM sessions WHERE hash = ?")
    .bind(await sha256(cookie))
    .run();
}

export type Scope = "read" | "write";
export type TokenRow = { id: number; user_id: number; login: string; name: string; scope: Scope };

/** 個人用のトークンを作る。平文はこの戻り値の 1 回だけで、DB にはハッシュだけを置く。 */
export async function createToken(db: D1Database, userId: number, name: string, scope: Scope) {
  const token = randomToken("rmp_");
  const row = await db
    .prepare("INSERT INTO tokens (hash, user_id, name, scope) VALUES (?, ?, ?, ?) RETURNING id")
    .bind(await sha256(token), userId, name, scope)
    .first<{ id: number }>();
  return { id: row?.id as number, token, name, scope };
}

/** 失効していないトークン。無ければ null。 */
export async function findToken(db: D1Database, token: string): Promise<TokenRow | null> {
  return db
    .prepare(
      `SELECT t.id, t.user_id, u.login, t.name, t.scope FROM tokens t JOIN users u ON u.id = t.user_id
        WHERE t.hash = ? AND t.revoked_at IS NULL`,
    )
    .bind(await sha256(token))
    .first<TokenRow>();
}

export async function listTokens(db: D1Database) {
  const { results } = await db
    .prepare(
      `SELECT t.id, u.login, t.name, t.scope, t.created_at, t.revoked_at FROM tokens t
         JOIN users u ON u.id = t.user_id ORDER BY t.id`,
    )
    .all();
  return results;
}

/** 失効させる。あれば true。 */
export async function revokeToken(db: D1Database, id: number): Promise<boolean> {
  const r = await db
    .prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(iso(new Date()), id)
    .run();
  return r.meta.changes > 0;
}
