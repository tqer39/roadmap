import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../index";
import { freshSample, makeSession, makeToken, rows } from "../test/helpers";
import { LOCAL_COOKIE_SECRET } from "./config";

beforeEach(freshSample);

const send = (path: string, vars: Record<string, string>, init: RequestInit = {}, origin = "https://roadmap.test") =>
  worker.fetch(new Request(`${origin}${path}`, init), { ...env, ...vars }, createExecutionContext());

describe("公開先の認証設定", () => {
  it("DEV_LOGIN が無ければ localhost でも近道を使わず GitHub 認証へ進む", async () => {
    const vars = { ...env };
    delete (vars as OptionalVars).DEV_LOGIN;
    expect("DEV_LOGIN" in vars).toBe(false);
    for (const origin of ["https://roadmap.test", "http://localhost:5173"]) {
      const response = await worker.fetch(new Request(`${origin}/login`), vars, createExecutionContext());
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toMatch(/^https:\/\/fake-github\.test\//);
      expect(response.headers.getSetCookie().some((value) => value.startsWith("__Host-roadmap_session="))).toBe(false);
    }
  });

  it.each([
    "",
    "change-me-local-only",
    LOCAL_COOKIE_SECRET,
    "x".repeat(31),
    " ".repeat(64),
    ` \t${LOCAL_COOKIE_SECRET}\r\n`,
    `          change-me-local-only\n`,
    ` ${"x".repeat(31)} `,
  ])("空・公開例・長さ不足ではサインインと既存の認証も拒否する（%#）", async (secret) => {
    const cookie = await makeSession("owner");
    const token = await makeToken("owner", "configuration");
    const before = await rows("SELECT * FROM events");
    for (const [path, init] of [
      ["/login", {}],
      ["/oauth/callback", {}],
      ["/authorize", {}],
      ["/token", { method: "POST" }],
      ["/register", { method: "POST" }],
      ["/mcp", { method: "POST", headers: { authorization: `Bearer ${token}` } }],
      ["/api/session", { headers: { cookie } }],
      ["/api/board", { headers: { authorization: `Bearer ${token}` } }],
      ["/api/live", { headers: { cookie, upgrade: "websocket", origin: "https://roadmap.test" } }],
      ["/api/ops/set_status", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" }],
      ["/logout", { method: "POST", headers: { cookie } }],
    ] as [string, RequestInit][]) {
      const response = await send(path, { COOKIE_SECRET: secret }, init);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.has("set-cookie")).toBe(false);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ error: "configuration_error" });
      expect(text).toContain("COOKIE_SECRET");
      if (secret) expect(text).not.toContain(secret);
    }
    expect(await rows("SELECT * FROM events")).toEqual(before);
  });

  it.each([
    { GITHUB_OAUTH_URL: "https://evil.example" },
    { GITHUB_API_URL: "https://evil.example/api" },
    { GITHUB_OAUTH_URL: "http://github.com" },
    { GITHUB_OAUTH_URL: "not a url" },
    { GITHUB_OAUTH_URL: "https://github.com.evil.example" },
  ] as Record<string, string>[])("公開先で GitHub の接続先の上書きを拒否する（%o）", async (vars) => {
    const response = await send("/login", vars);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("GITHUB_OAUTH_URL");
  });

  it.each([
    { GITHUB_OAUTH_URL: "", GITHUB_API_URL: "" },
    { GITHUB_OAUTH_URL: "https://github.com", GITHUB_API_URL: "https://api.github.com" },
  ] as Record<string, string>[])("空や公式の宛先は拒否しない（%o）", async (vars) => {
    expect((await send("/login", vars)).status).toBe(302);
  });

  it.each([32, 43, 44, 64])("下限以上の %i 文字の鍵は拒否しない", async (length) => {
    const response = await send("/login", { COOKIE_SECRET: "k".repeat(length) });
    expect(response.status).toBe(302);
  });

  it("32 バイトの乱数を base64 または hex にした既存形式を拒否しない", async () => {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    for (const secret of [
      btoa(String.fromCharCode(...bytes)),
      [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""),
    ]) {
      expect((await send("/login", { COOKIE_SECRET: secret })).status).toBe(302);
    }
  });

  it.each([
    { ALLOWED_GITHUB_LOGINS: "dev:0" },
    { DEV_LOGIN: "dev" },
    { DEV_LOGIN: "dev", ALLOWED_GITHUB_LOGINS: "dev:0" },
  ] as Record<string, string>[])("開発用設定が残る公開先では既存利用者も入れない（%#）", async (vars) => {
    const cookie = await makeSession("owner");
    const token = await makeToken("owner", "development");
    const secret = { COOKIE_SECRET: "k".repeat(32), ...vars };
    for (const [path, init] of [
      ["/login", {}],
      ["/api/session", { headers: { cookie } }],
      ["/api/board", { headers: { authorization: `Bearer ${token}` } }],
    ] as [string, RequestInit][]) {
      expect((await send(path, secret, init)).status).toBe(503);
    }
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])("%s のサンプルログインは使える", async (host) => {
    const response = await send(
      "/login",
      { COOKIE_SECRET: LOCAL_COOKIE_SECRET, ALLOWED_GITHUB_LOGINS: "dev:0", DEV_LOGIN: "dev" },
      {},
      `http://${host}:5173`,
    );
    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie().some((value) => value.startsWith("__Host-roadmap_session="))).toBe(true);
  });

  it("転送用の見出しで localhost の例外を選べない", async () => {
    const response = await send(
      "/login",
      { COOKIE_SECRET: LOCAL_COOKIE_SECRET },
      { headers: { host: "localhost", "x-forwarded-host": "localhost" } },
    );
    expect(response.status).toBe(503);
  });
});
