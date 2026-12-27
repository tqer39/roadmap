// GitHub のサインイン（GitHub App。OAuth App でも同じ流れで動く）での利用者の識別（設計書 6.2）。テストでは偽の認可サーバーに向ける。
import { base64url, sha256 } from "./crypto";

type Vars = { GITHUB_CLIENT_ID: string; GITHUB_CLIENT_SECRET: string } & OptionalVars;

// 空の値は未設定として公式の宛先を使う。置き場所に道が付いていても（偽の認可サーバーの /api など）落とさないよう、文字列でつなぐ。
const oauthUrl = (env: Vars, path: string) =>
  `${(env.GITHUB_OAUTH_URL || "https://github.com").replace(/\/$/, "")}${path}`;
const apiUrl = (env: Vars, path: string) =>
  `${(env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "")}${path}`;

/** PKCE（S256）の code_challenge。 */
export async function challenge(verifier: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
}

export async function authorizeUrl(env: Vars, redirectUri: string, state: string, verifier: string) {
  const u = new URL(oauthUrl(env, "/login/oauth/authorize"));
  u.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: redirectUri,
    state,
    code_challenge: await challenge(verifier),
    code_challenge_method: "S256",
    allow_signup: "false",
  }).toString();
  return u.toString();
}

/** コールバックで受けた code をアクセストークンに換え、GET /user でログイン名と id を得る。 */
export async function fetchUser(
  env: Vars,
  code: string,
  redirectUri: string,
  verifier: string,
): Promise<{ id: number; login: string } | null> {
  const tokenRes = await fetch(oauthUrl(env, "/login/oauth/access_token"), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  const token = (await tokenRes.json().catch(() => ({}))) as { access_token?: string };
  if (!tokenRes.ok || !token.access_token) return null;
  const userRes = await fetch(apiUrl(env, "/user"), {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token.access_token}`,
      "user-agent": "roadmap",
    },
  });
  const user = (await userRes.json().catch(() => ({}))) as { id?: unknown; login?: unknown };
  if (!userRes.ok || typeof user.id !== "number" || typeof user.login !== "string") return null;
  return { id: user.id, login: user.login };
}

export { sha256 };
