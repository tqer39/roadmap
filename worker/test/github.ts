// テスト用の偽の GitHub（OAuth の認可サーバーと GET /user）。global の fetch を差し替えて使う。
import { vi } from "vitest";
import { challenge } from "../auth/github";

type Grant = { login: string; id: number; challenge: string };

export function fakeGitHub() {
  const grants = new Map<string, Grant>();
  const tokens = new Map<string, { login: string; id: number }>();
  let calls = 0;
  const realFetch = globalThis.fetch;
  const handler = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== "https://fake-github.test") return realFetch(input, init);
    calls++;
    if (url.pathname === "/login/oauth/access_token" && req.method === "POST") {
      const b = (await req.json()) as Record<string, string>;
      const g = grants.get(b.code);
      // client の秘密と、PKCE（code_verifier から作った値が authorize で受けた値と一致）を確かめる。
      if (!g || b.client_id !== "test-client" || b.client_secret !== "test-secret") {
        return Response.json({ error: "bad_verification_code" });
      }
      if ((await challenge(b.code_verifier ?? "")) !== g.challenge) return Response.json({ error: "invalid_grant" });
      grants.delete(b.code);
      const access = `gho_${crypto.randomUUID()}`;
      tokens.set(access, { login: g.login, id: g.id });
      return Response.json({ access_token: access, token_type: "bearer" });
    }
    if (url.pathname === "/api/user") {
      const u = tokens.get((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
      return u ? Response.json(u) : Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    return new Response("not found", { status: 404 });
  };
  vi.stubGlobal("fetch", handler);
  return {
    /** 利用者が GitHub で許可した、とする。authorize の URL から challenge を受け取り、code を返す。 */
    approve(authorizeUrl: string, login: string, id: number): string {
      const u = new URL(authorizeUrl);
      const code = crypto.randomUUID();
      grants.set(code, { login, id, challenge: u.searchParams.get("code_challenge") ?? "" });
      return code;
    },
    /** 偽の GitHub が受けた要求の数。 */
    calls: () => calls,
    restore: () => vi.unstubAllGlobals(),
  };
}
