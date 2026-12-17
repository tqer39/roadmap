import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "./index";
import { contentSecurityPolicy, securityHeaders } from "./security";

describe("HTTP は処理の前に HTTPS へ転送する", () => {
  it.each([
    "/",
    "/assets/app.js",
    "/tasks/T-1",
    "/api/board",
    "/login",
    "/authorize",
    "/mcp",
    "/.well-known/oauth-protected-resource/mcp",
  ])("%s のパスとクエリを保つ", async (path) => {
    const response = await exports.default.fetch(`http://roadmap.test${path}?a=%2F&b=2`, { redirect: "manual" });
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(`https://roadmap.test${path}?a=%2F&b=2`);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it.each(["HEAD", "POST", "PUT", "DELETE", "OPTIONS"])("%s も 308 で返し、HTTP 側で処理しない", async (method) => {
    // env を読めば失敗する。本文を読んで認証・書き込みの入口へ進んではいけない。
    const request = new Request("http://roadmap.test/api/ops/set_status", {
      method,
      ...(method === "HEAD" ? {} : { body: "この本文を処理しない" }),
    });
    const response = await worker.fetch(request, {} as Cloudflare.Env, createExecutionContext());
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://roadmap.test/api/ops/set_status");
    expect(request.bodyUsed).toBe(false);
  });

  it("Host・転送用の見出しや // で始まるパスで別のホストへ転送しない", async () => {
    const response = await exports.default.fetch("http://roadmap.test//elsewhere.test/a?next=https://elsewhere.test", {
      headers: {
        host: "elsewhere.test",
        "x-forwarded-host": "elsewhere.test",
        "x-forwarded-proto": "https",
        forwarded: "host=elsewhere.test;proto=https",
      },
      redirect: "manual",
    });
    expect(response.headers.get("location")).toBe("https://roadmap.test//elsewhere.test/a?next=https://elsewhere.test");
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])("%s の HTTP 開発はそのまま配信する", async (host) => {
    const response = await exports.default.fetch(`http://${host}:5173/api/session`, { redirect: "manual" });
    expect(response.status).toBe(401);
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.has("strict-transport-security")).toBe(false);
  });
});

describe("アセット・SPA と画面の見出し", () => {
  it.each(["/", "/tasks/T-1", "/assets/app.js"])(
    "%s をアセットの配信へ渡し、本文とキャッシュの見出しを保つ",
    async (path) => {
      const fetchAsset = vi.fn(
        async () =>
          new Response("画面またはアセット", {
            headers: {
              "content-type": "text/html; charset=utf-8",
              etag: '"v1"',
              "cache-control": "public, max-age=0, must-revalidate",
            },
          }),
      );
      const request = new Request(`https://roadmap.test${path}`);
      const response = await worker.fetch(
        request,
        { ...env, ASSETS: { fetch: fetchAsset } } as unknown as Cloudflare.Env,
        createExecutionContext(),
      );
      expect(fetchAsset).toHaveBeenCalledWith(request);
      expect(await response.text()).toBe("画面またはアセット");
      expect(response.headers.get("etag")).toBe('"v1"');
      expect(response.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
      expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      const policy = response.headers.get("content-security-policy") ?? "";
      expect(policy).toContain("script-src 'self';");
      expect(policy).toContain("connect-src 'self' wss://roadmap.test");
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).not.toContain("unsafe-eval");
    },
  );

  it("304 の状態・ETag・Cookie を保ち、キャッシュ済みの画面にも CSP を届ける", () => {
    const response = securityHeaders(
      new Response(null, { status: 304, headers: { etag: '"v1"', "set-cookie": "a=b; Secure; HttpOnly" } }),
      new URL("https://roadmap.test/a.js"),
    );
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"v1"');
    expect(response.headers.get("set-cookie")).toBe("a=b; Secure; HttpOnly");
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self';");
  });

  it("HTML でない通常の応答に CSP は付けない", () => {
    const response = securityHeaders(Response.json({ ok: true }), new URL("https://roadmap.test/api/board"));
    expect(response.headers.has("content-security-policy")).toBe(false);
  });

  it("WebSocket の応答をそのまま返す", () => {
    const pair = new WebSocketPair();
    const response = new Response(null, { status: 101, webSocket: pair[0] });
    expect(securityHeaders(response, new URL("https://roadmap.test/api/live"))).toBe(response);
  });

  it("通常の画面のフォームと WebSocket は同じオリジンに限る", () => {
    expect(contentSecurityPolicy(new URL("https://roadmap.test/"))).toContain("form-action 'self'");
    expect(contentSecurityPolicy(new URL("http://localhost:5173"))).toContain("connect-src 'self' ws://localhost:5173");
  });

  it("同意画面では IPv6・独自スキーム・多段のコールバック転送を form-action で止めない", () => {
    const policy = contentSecurityPolicy(new URL("https://roadmap.test/authorize"), true);
    expect(policy).not.toContain("form-action");
    expect(policy).toContain("script-src 'self';");
    expect(policy).toContain("frame-ancestors 'none'");
  });

  it.each([
    "/api/unknown",
    "/mcp/unknown",
    "/oauth/unknown",
    "/login",
    "/logout",
    "/authorize",
    "/token",
    "/register",
    "/.well-known/unknown",
  ])("%s を SPA に渡さない", async (path) => {
    const fetchAsset = vi.fn(
      async () => new Response("SPA に渡してはいけない", { headers: { "content-type": "text/html" } }),
    );
    await worker.fetch(
      new Request(`https://roadmap.test${path}`),
      { ...env, ASSETS: { fetch: fetchAsset } } as unknown as Cloudflare.Env,
      createExecutionContext(),
    );
    expect(fetchAsset).not.toHaveBeenCalled();
  });
});
