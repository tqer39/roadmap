// 認証と認可（設計書 6.2・6.3 の表、11 章の段 3 の受け入れ条件）。GitHub は偽の認可サーバー。
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "../index";
import { fakeGitHub } from "../test/github";
import { freshSample, makeToken, rows } from "../test/helpers";
import { sha256, sign } from "./crypto";

const ORIGIN = "https://roadmap.test";
let github: ReturnType<typeof fakeGitHub>;
beforeEach(async () => {
  await freshSample();
  github = fakeGitHub();
});
afterEach(() => github.restore());

type Vars = Record<string, string>;
const send = (path: string, init: RequestInit = {}, vars: Vars = {}, origin = ORIGIN) =>
  app.request(`${origin}${path}`, { redirect: "manual", ...init }, { ...env, ...vars });

const cookieOf = (res: Response, name: string) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1);

/** GitHub でサインインして、セッションの Cookie を得る。 */
async function signIn(login: string, id: number, vars: Vars = {}) {
  const start = await send("/login?next=/tasks", {}, vars);
  expect(start.status).toBe(302);
  const oauth = cookieOf(start, "__Host-roadmap_oauth") as string;
  const authorize = new URL(start.headers.get("location") as string);
  const code = github.approve(authorize.toString(), login, id);
  const state = authorize.searchParams.get("state");
  const res = await send(`/oauth/callback?code=${code}&state=${state}`, { headers: { cookie: oauth } }, vars);
  return { res, cookie: cookieOf(res, "__Host-roadmap_session") };
}

async function sessionOf(cookie: string, vars: Vars = {}) {
  const res = await send("/api/session", { headers: { cookie } }, vars);
  return { status: res.status, body: (await res.json()) as { login: string; admin: boolean; csrf: string } };
}

describe("サインイン（GitHub の OAuth）", () => {
  it("許可の一覧にある人は入れ、先頭の人が管理者。GitHub には state と PKCE を送る", async () => {
    const { res, cookie } = await signIn("Owner", 1);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/tasks`);
    expect(cookie).toBeDefined();
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith("__Host-roadmap_session="));
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    expect((await sessionOf(cookie as string)).body).toMatchObject({ userId: 1, login: "Owner", admin: true });
    const helper = await signIn("helper", 2);
    expect(helper.cookie).toBeDefined();
    const helperSession = (await sessionOf(helper.cookie as string)).body;
    expect(helperSession).toMatchObject({ userId: 2, login: "helper" });
    expect(Object.keys(helperSession).sort()).toEqual(["admin", "csrf", "kind", "login", "scope", "userId"]);
  });

  it("一覧に無い人は入れない", async () => {
    const { res, cookie } = await signIn("stranger", 3);
    expect(res.status).toBe(403);
    expect(cookie).toBeUndefined();
  });

  it("ALLOWED_GITHUB_LOGINS が空なら、誰も入れない", async () => {
    for (const list of ["", " , "]) {
      const { res, cookie } = await signIn("Owner", 1, { ALLOWED_GITHUB_LOGINS: list });
      expect(res.status).toBe(403);
      expect(cookie).toBeUndefined();
    }
  });

  it("state が違う・OAuth の Cookie が無い・改ざんされているときは断る", async () => {
    const start = await send("/login");
    const oauth = cookieOf(start, "__Host-roadmap_oauth") as string;
    const authorize = new URL(start.headers.get("location") as string);
    const code = github.approve(authorize.toString(), "Owner", 1);
    const state = authorize.searchParams.get("state");
    for (const [q, cookie] of [
      [`code=${code}&state=other`, oauth],
      [`code=${code}&state=${state}`, ""],
      [`code=${code}&state=${state}`, `${oauth.slice(0, -2)}xx`],
    ]) {
      const res = await send(`/oauth/callback?${q}`, { headers: { cookie } });
      expect(res.status).toBe(400);
      expect(cookieOf(res, "__Host-roadmap_session")).toBeUndefined();
    }
  });

  it("サインインの後に戻る先は、確かめた同じオリジンの絶対 URL だけ", async () => {
    for (const [next, expected] of [
      ["//evil.example", "/"],
      ["https://evil.example/x", "/"],
      ["/\\evil.example", "/"],
      ["\\\\evil.example", "/"],
      ["/\t/evil.example", "/"],
      // 道が // で始まっても、返すのは自分のオリジンの絶対 URL（道だけを返すと別のオリジンと読まれうる）
      ["https://roadmap.test//evil.example/", "//evil.example/"],
      ["/.//evil.example", "//evil.example"],
      ["https://roadmap.test/tasks?a=1#t", "/tasks?a=1#t"],
      ["/tasks/../gantt?x=1", "/gantt?x=1"],
    ]) {
      const start = await send(`/login?next=${encodeURIComponent(next)}`);
      const authorize = new URL(start.headers.get("location") as string);
      const code = github.approve(authorize.toString(), "Owner", 1);
      const res = await send(`/oauth/callback?code=${code}&state=${authorize.searchParams.get("state")}`, {
        headers: { cookie: cookieOf(start, "__Host-roadmap_oauth") as string },
      });
      const location = res.headers.get("location") as string;
      expect([next, location]).toEqual([next, `${ORIGIN}${expected}`]);
      expect(new URL(location).origin).toBe(ORIGIN);
    }
  });

  it("OAuth のやり取りの期限が切れていれば、GitHub に問い合わせる前に断る", async () => {
    const start = await send("/login");
    const signed = decodeURIComponent((cookieOf(start, "__Host-roadmap_oauth") as string).split("=")[1]);
    const [state, verifier] = signed.split(" ");
    const past = Math.floor(Date.now() / 1000) - 1;
    const expired = await sign([state, verifier, past, "%2F"].join(" "), "test-cookie-secret");
    const before = github.calls();
    const res = await send(`/oauth/callback?code=x&state=${state}`, {
      headers: { cookie: `__Host-roadmap_oauth=${encodeURIComponent(expired)}` },
    });
    expect(res.status).toBe(400);
    expect(github.calls()).toBe(before);
  });

  it("判定は GitHub の id でする。同じ名前の別の id には権限が移らず、改名しても同じ id なら入れる", async () => {
    // 改名の後に別の人（id 99）が helper の名前を取っても入れない。
    expect((await signIn("helper", 99)).res.status).toBe(403);
    // その人の行と トークンが AUTH_DB にあっても通らない。
    await env.AUTH_DB.prepare("INSERT INTO users (id, login) VALUES (99, 'helper') ON CONFLICT (id) DO NOTHING").run();
    await env.AUTH_DB.prepare("INSERT INTO tokens (hash, user_id, name, scope) VALUES (?, 99, 'x', 'write')")
      .bind(await sha256("rmp_impostor"))
      .run();
    expect((await send("/api/session", { headers: { authorization: "Bearer rmp_impostor" } })).status).toBe(401);
    // helper（id 2）が改名しても、id で判定するので入れる。管理者は先頭の id の人だけ。
    const { cookie } = await signIn("helper-renamed", 2);
    expect((await sessionOf(cookie as string)).body).toMatchObject({ login: "helper-renamed", admin: false });
    expect((await signIn("Owner", 5)).res.status).toBe(403);
  });

  it.each([
    ["id の無い項目", "Owner, helper:2"],
    ["数でない id", "Owner:abc, helper:2"],
    ["空の項目", "Owner:1,, helper:2"],
    ["形の違う先頭（読み飛ばすと helper が管理者に繰り上がる）", "Owner 1, helper:2"],
  ])("一覧に %s があれば、設定の誤りとして誰も入れない", async (_label, list) => {
    const vars = { ALLOWED_GITHUB_LOGINS: list };
    expect((await signIn("helper", 2, vars)).res.status).toBe(403);
    expect((await signIn("Owner", 1, vars)).res.status).toBe(403);
    const token = await makeToken("helper", "cli");
    expect((await send("/api/session", { headers: { authorization: `Bearer ${token}` } }, vars)).status).toBe(401);
  });

  it("一覧から外すと、その時点でセッションもトークンも使えない", async () => {
    const { cookie } = await signIn("helper", 2);
    const token = await makeToken("helper", "cli");
    const without = { ALLOWED_GITHUB_LOGINS: "owner:1" };
    expect((await sessionOf(cookie as string, without)).status).toBe(401);
    expect((await send("/api/tasks", { headers: { authorization: `Bearer ${token}` } }, without)).status).toBe(401);
  });

  it("DEV_LOGIN の近道は localhost だけ", async () => {
    const vars = { DEV_LOGIN: "dev", ALLOWED_GITHUB_LOGINS: "dev:0" };
    const remote = await send("/login", {}, vars);
    expect(remote.status).toBe(503);
    expect(remote.headers.has("location")).toBe(false);
    const local = await send("/login?next=//evil.example", {}, vars, "http://localhost:5173");
    expect(local.headers.get("location")).toBe("http://localhost:5173/");
    expect(cookieOf(local, "__Host-roadmap_session")).toBeDefined();
  });

  it("サインアウトは POST で、Origin と CSRF を確かめてからセッションを消す", async () => {
    const { cookie } = await signIn("Owner", 1);
    const { csrf } = (await sessionOf(cookie as string)).body;
    expect(
      (await send("/logout", { method: "POST", headers: { cookie: cookie as string, origin: ORIGIN } })).status,
    ).toBe(403);
    const ok = await send("/logout", {
      method: "POST",
      headers: { cookie: cookie as string, origin: ORIGIN, "x-csrf-token": csrf },
    });
    expect(ok.status).toBe(200);
    expect((await sessionOf(cookie as string)).status).toBe(401);
  });
});

describe("道ごとの認可（6.3 の表）", () => {
  const opBody = (version: number) =>
    JSON.stringify({ op_id: crypto.randomUUID(), args: { id: "T-3", phase: "調査", version } });

  it("証明が無ければ /api/* は 401", async () => {
    for (const path of ["/api/initiatives", "/api/tasks", "/api/session", "/api/admin/maintenance"]) {
      expect((await send(path)).status).toBe(401);
    }
    expect((await send("/api/ops/set_phase", { method: "POST", body: opBody(1) })).status).toBe(401);
  });

  it("Cookie の読み込みは、Origin が付いていれば自分のオリジンと一致すること", async () => {
    const { cookie } = await signIn("helper", 2);
    const h = { cookie: cookie as string };
    expect((await send("/api/tasks", { headers: h })).status).toBe(200);
    expect((await send("/api/tasks", { headers: { ...h, origin: ORIGIN } })).status).toBe(200);
    expect((await send("/api/tasks", { headers: { ...h, origin: "https://evil.example" } })).status).toBe(403);
  });

  it("Cookie の書き込みは、CSRF トークンと Origin の一致が要る（無い・null は拒否）", async () => {
    const { cookie } = await signIn("helper", 2);
    const { csrf } = (await sessionOf(cookie as string)).body;
    const post = (headers: Record<string, string>) =>
      send("/api/ops/set_phase", {
        method: "POST",
        headers: { cookie: cookie as string, "content-type": "application/json", ...headers },
        body: opBody(1),
      });
    expect((await post({ origin: ORIGIN })).status).toBe(403);
    expect((await post({ "x-csrf-token": csrf })).status).toBe(403);
    expect((await post({ "x-csrf-token": csrf, origin: "null" })).status).toBe(403);
    expect((await post({ "x-csrf-token": "x", origin: ORIGIN })).status).toBe(403);
    expect((await post({ "x-csrf-token": csrf, origin: ORIGIN })).status).toBe(200);
    expect(await rows("SELECT actor FROM events")).toEqual([{ actor: "helper" }]);
  });

  it("読むだけのトークンは読めて、書くと 403。トークンは URL のクエリでは受けない", async () => {
    const token = await makeToken("helper", "viewer", "read");
    const auth = { authorization: `Bearer ${token}` };
    expect((await send("/api/tasks", { headers: auth })).status).toBe(200);
    const res = await send("/api/ops/set_phase", { method: "POST", headers: auth, body: opBody(1) });
    expect(res.status).toBe(403);
    expect((await send(`/api/tasks?access_token=${token}`)).status).toBe(401);
    expect((await send(`/api/tasks?token=${token}`)).status).toBe(401);
  });

  it("トークンを付けたら Cookie は見ない（証明を混ぜない）", async () => {
    const { cookie } = await signIn("Owner", 1);
    const res = await send("/api/session", { headers: { cookie: cookie as string, authorization: "Bearer wrong" } });
    expect(res.status).toBe(401);
  });

  it("トークンの発行と失効は、画面でサインインした管理者だけ。平文は発行の 1 回だけで DB はハッシュ", async () => {
    const admin = (await signIn("Owner", 1)).cookie as string;
    const { csrf } = (await sessionOf(admin)).body;
    const write = (cookie: string, csrfToken: string, path: string, init: RequestInit = {}) =>
      send(path, { method: "POST", ...init, headers: { cookie, origin: ORIGIN, "x-csrf-token": csrfToken } });

    const issued = await write(admin, csrf, "/api/tokens", {
      body: JSON.stringify({ name: "laptop", scope: "write" }),
    });
    expect(issued.status).toBe(201);
    expect(issued.headers.get("cache-control")).toBe("no-store");
    const { id, token } = (await issued.json()) as { id: number; token: string };
    expect(token).toMatch(/^rmp_/);
    const stored = JSON.stringify(await env.AUTH_DB.prepare("SELECT * FROM tokens").all());
    expect(stored).not.toContain(token);
    const list = await send("/api/tokens", { headers: { cookie: admin } });
    expect(list.headers.get("cache-control")).toBe("no-store");
    expect(JSON.stringify(await list.json())).not.toContain(token);

    const auth = { authorization: `Bearer ${token}` };
    expect((await send("/api/session", { headers: auth })).status).toBe(200);
    // 管理者のトークンでも、発行の道は Cookie だけ
    expect((await send("/api/tokens", { method: "POST", headers: auth, body: "{}" })).status).toBe(403);
    expect((await send("/api/tokens", { headers: auth })).status).toBe(403);
    expect((await send(`/api/tokens/${id}`, { method: "DELETE", headers: auth })).status).toBe(403);
    // 管理者でない人の Cookie では発行できない
    const helper = (await signIn("helper", 2)).cookie as string;
    const helperCsrf = (await sessionOf(helper)).body.csrf;
    const denied = await write(helper, helperCsrf, "/api/tokens", {
      body: JSON.stringify({ name: "x", scope: "read" }),
    });
    expect(denied.status).toBe(403);
    expect((await send("/api/tokens", { headers: { cookie: helper } })).status).toBe(403);
    expect(
      (
        await send(`/api/tokens/${id}`, {
          method: "DELETE",
          headers: { cookie: helper, origin: ORIGIN, "x-csrf-token": helperCsrf },
        })
      ).status,
    ).toBe(403);
    for (const method of ["POST", "DELETE"]) {
      const path = method === "POST" ? "/api/tokens" : `/api/tokens/${id}`;
      const invalidHeaders: Record<string, string>[] = [
        { cookie: admin, origin: ORIGIN },
        { cookie: admin, origin: "https://other.test", "x-csrf-token": csrf },
      ];
      for (const headers of invalidHeaders) {
        expect(
          (
            await send(path, {
              method,
              headers,
              body: method === "POST" ? JSON.stringify({ name: "x", scope: "read" }) : undefined,
            })
          ).status,
        ).toBe(403);
      }
    }

    const revoked = await send(`/api/tokens/${id}`, {
      method: "DELETE",
      headers: { cookie: admin, origin: ORIGIN, "x-csrf-token": csrf },
    });
    expect(revoked.status).toBe(200);
    expect((await send("/api/session", { headers: auth })).status).toBe(401);
  });

  it("サンプルの投入は管理者の Cookie だけで、空の DB にだけ入る", async () => {
    await env.DB.batch(
      ["task_links", "task_deps", "tasks", "milestones", "initiatives"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    );
    const helper = (await signIn("helper", 2)).cookie as string;
    const hc = (await sessionOf(helper)).body.csrf;
    const post = (cookie: string, csrf: string) =>
      send("/api/sample", { method: "POST", headers: { cookie, origin: ORIGIN, "x-csrf-token": csrf } });
    expect((await post(helper, hc)).status).toBe(403);
    const admin = (await signIn("Owner", 1)).cookie as string;
    const ac = (await sessionOf(admin)).body.csrf;
    expect(await (await post(admin, ac)).json()).toEqual({ loaded: true });
    expect(await (await post(admin, ac)).json()).toEqual({ loaded: false });
  });

  it("保守の道は管理者だけ", async () => {
    const helper = { authorization: `Bearer ${await makeToken("helper", "cli")}` };
    const owner = { authorization: `Bearer ${await makeToken("owner", "cli")}` };
    expect((await send("/api/admin/maintenance", { headers: helper })).status).toBe(403);
    expect((await send("/api/admin/maintenance", { headers: owner })).status).toBe(200);
  });
});
