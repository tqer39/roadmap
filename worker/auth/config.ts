/** 公開される開発用の例。長くても本番の署名鍵には使わせない。 */
export const LOCAL_COOKIE_SECRET = "LOCAL_ONLY_DO_NOT_USE_IN_PRODUCTION";
export const COOKIE_SECRET_MIN_LENGTH = 32;

export function isLocalRequest(request: Request): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(request.url).hostname);
}

// GitHub の接続先の上書きは、公式の宛先か、公開網で解決されない予約名（.test）だけを許す。
const OFFICIAL_GITHUB_HOSTS = ["github.com", "api.github.com"];

function unsafeGithubOverride(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (typeof value !== "string") return true;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:") return true;
    return !(OFFICIAL_GITHUB_HOSTS.includes(url.hostname) || url.hostname.endsWith(".test"));
  } catch {
    return true;
  }
}

/** 認証を始める前に止める。転送用の見出しや秘密値を応答へ含めない。 */
export function authConfigurationError(request: Request, env: Cloudflare.Env): Response | null {
  if (isLocalRequest(request)) return null;
  const secret = env.COOKIE_SECRET;
  const normalized = typeof secret === "string" ? secret.trim() : "";
  const badSecret =
    [...normalized].length < COOKIE_SECRET_MIN_LENGTH ||
    normalized === LOCAL_COOKIE_SECRET ||
    normalized === "change-me-local-only";
  const devLogin = (env as OptionalVars).DEV_LOGIN;
  const devUser = (env.ALLOWED_GITHUB_LOGINS ?? "").split(",").some((entry) => /^[^:]+:0+$/.test(entry.trim()));
  const vars = env as OptionalVars;
  const badEndpoint = unsafeGithubOverride(vars.GITHUB_OAUTH_URL) || unsafeGithubOverride(vars.GITHUB_API_URL);
  if (!badSecret && !devLogin && !devUser && !badEndpoint) return null;
  return Response.json(
    {
      error: "configuration_error",
      message: badSecret
        ? "COOKIE_SECRET の設定が不正です。開発用の例を使わず、32 文字以上の新しい乱数を設定してください。"
        : badEndpoint
          ? "GitHub の接続先の上書きが残っています。GITHUB_OAUTH_URL と GITHUB_API_URL を空にしてください。"
          : "開発用の認証設定が残っています。DEV_LOGIN を空にし、許可一覧に実際の GitHub id を設定してください。",
    },
    { status: 503, headers: { "cache-control": "no-store" } },
  );
}
