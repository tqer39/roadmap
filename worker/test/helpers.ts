// テストの下ごしらえ。D1 とストレージはテストの間で共有なので、各テストの前に空にしてから入れる。
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { sha256 } from "../auth/crypto";
import { loadSample } from "./seed";

const TABLES = [
  "events",
  "ops",
  "write_guard",
  "notes",
  "task_relations",
  "task_links",
  "task_deps",
  "tasks",
  "milestones",
  "initiative_links",
  "initiatives",
];

export const hub = () => env.HUB.get(env.HUB.idFromName("hub"));

/** テストの利用者（vitest.config.ts の ALLOWED_GITHUB_LOGINS と揃える。先頭の owner が管理者）。 */
export const USERS = { owner: 1, helper: 2, stranger: 3 } as const;
export type Login = keyof typeof USERS;

/** AUTH_DB に個人用のトークンを直に作る（アプリの発行の道は auth.test.ts で確かめる）。 */
export async function makeToken(login: Login, name: string, scope: "read" | "write" = "write"): Promise<string> {
  const token = `rmp_test_${login}_${name}_${scope}`;
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO users (id, login) VALUES (?, ?)").bind(USERS[login], login),
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO tokens (hash, user_id, name, scope) VALUES (?, ?, ?, ?)").bind(
      await sha256(token),
      USERS[login],
      name,
      scope,
    ),
  ]);
  return token;
}

/** 画面のセッションを AUTH_DB に直に作り、Cookie の見出しの値を返す（サインインの流れは auth.test.ts で確かめる）。 */
export async function makeSession(login: Login, expiresAt = "2099-01-01T00:00:00Z"): Promise<string> {
  const cookie = `session_${login}_${crypto.randomUUID()}`;
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT OR IGNORE INTO users (id, login) VALUES (?, ?)").bind(USERS[login], login),
    env.AUTH_DB.prepare("INSERT INTO sessions (hash, user_id, csrf, expires_at) VALUES (?, ?, ?, ?)").bind(
      await sha256(cookie),
      USERS[login],
      crypto.randomUUID(),
      expiresAt,
    ),
  ]);
  return `__Host-roadmap_session=${cookie}`;
}

/** owner の、名前 name の読み書きのトークンでの主体（events の actor）。 */
export const actorOf = (name: string) => `owner/${name}`;
export const bearer = async (name = "tester") => ({ authorization: `Bearer ${await makeToken("owner", name)}` });

/** D1 を空にしてサンプルを入れ、Hub のストレージも空にして起動し直す。 */
export async function freshSample(): Promise<void> {
  await env.AUTH_DB.batch(["sessions", "tokens", "users"].map((t) => env.AUTH_DB.prepare(`DELETE FROM ${t}`)));
  const db = env.DB;
  // 親子の参照があるので、子のタスクから消せるよう外部キーの検査を一時的に外す。
  await db.batch([db.prepare("PRAGMA defer_foreign_keys = ON"), ...TABLES.map((t) => db.prepare(`DELETE FROM ${t}`))]);
  await loadSample(db);
  await runInDurableObject(hub(), async (_obj, state) => {
    await state.storage.deleteAll();
  });
  await abortAllDurableObjects();
}

/** 認証なしで送る。 */
export const raw = (path: string, init?: RequestInit) => exports.default.fetch(`https://roadmap.test${path}`, init);

/** owner の読み書きのトークンで送る。 */
export async function call(path: string, init: RequestInit = {}) {
  return raw(path, { ...init, headers: { ...(await bearer()), ...(init.headers as Record<string, string>) } });
}

/**
 * 書き込みの操作を HTTP で送る。op_id を省くと毎回新しくする。
 * 既存のタスクとマイルストーンへの操作で version を省くと、今の版を読んで付ける（読んでから書く、の代わり）。
 */
export async function op(
  name: string,
  args: Record<string, unknown>,
  opts: { op_id?: string; actor?: string; sync?: boolean } = {},
): Promise<{ status: number; body: Record<string, unknown> & { error?: string; message?: string } }> {
  if (typeof args.id === "string" && /^[TM]-/.test(args.id) && !("version" in args)) {
    const table = args.id.startsWith("T-") ? "tasks" : "milestones";
    const now = await rows<{ version: number }>(`SELECT version FROM ${table} WHERE id = ?`, args.id);
    if (now.length) args = { ...args, version: now[0].version };
  }
  const res = await call(`/api/ops/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(await bearer(opts.actor)),
      ...(opts.sync ? { "roadmap-sync": "1" } : {}),
    },
    body: JSON.stringify({ op_id: opts.op_id ?? crypto.randomUUID(), args }),
  });
  return { status: res.status, body: await res.json() };
}

export async function rows<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results;
}

/** table への追記を失敗させる間だけ fn を動かす（D1 の書き込みの失敗の代わり）。 */
export async function withFailingInsert<T>(table: string, fn: () => Promise<T>): Promise<T> {
  await env.DB.prepare(
    `CREATE TRIGGER fail_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'internal-detail-xyz'); END`,
  ).run();
  try {
    return await fn();
  } finally {
    await env.DB.prepare("DROP TRIGGER fail_insert").run();
  }
}

export const withFailingEvents = <T>(fn: () => Promise<T>) => withFailingInsert("events", fn);
