const isLocal = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

// CSP の host-source は IPv6 と、127.0.0.1 以外の IPv4 を表せない（CSP 3 の URL 照合）。
const cspHost = (host: string) => !host.includes(":") && (!/^\d+\.\d+\.\d+\.\d+$/.test(host) || host === "127.0.0.1");

/** Cloudflare がルーティングした URL のホストだけを使い、転送用の見出しは信頼しない。 */
export function httpsRedirect(request: Request): Response | null {
  const url = new URL(request.url);
  if (url.protocol !== "http:" || isLocal(url)) return null;
  url.protocol = "https:";
  url.port = "";
  // 308 は POST のメソッドと本文を保つ。HTTP 側では認証も書き込みも行わない。
  return new Response(null, { status: 308, headers: { location: url.href, "cache-control": "no-store" } });
}

export function contentSecurityPolicy(url: URL, oauthConsent = false): string {
  const socketScheme = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = cspHost(url.hostname) ? `${socketScheme}//${url.host}` : socketScheme;
  // Vite の開発時だけ React Refresh のインラインスクリプトが要る。ビルド時には消える。
  const refresh = import.meta.env.DEV && isLocal(url) ? " 'unsafe-inline'" : "";
  return [
    "default-src 'none'",
    `script-src 'self'${refresh}`,
    // React の幅・座標の style 属性と、同意画面の style 属性に必要。
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self'",
    "font-src 'self'",
    `connect-src 'self' ${socket}`,
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    // Chrome はフォーム後の転送にも form-action を適用する。OAuth クライアントは
    // IPv6・独自スキーム・さらに別の場所への転送も使うため、同意画面では登録先の検証に任せる。
    ...(!oauthConsent ? ["form-action 'self'"] : []),
  ].join("; ");
}

export function securityHeaders(response: Response, url: URL): Response {
  // WebSocket の応答を作り直すと、ソケットや自動応答の設定を失うため、そのまま返す。
  if (response.status === 101) return response;
  const result = new Response(response.body, response);
  result.headers.set("x-content-type-options", "nosniff");
  result.headers.set("referrer-policy", "strict-origin-when-cross-origin");
  result.headers.set("x-frame-options", "DENY");
  if (url.protocol === "https:" && !isLocal(url)) {
    result.headers.set("strict-transport-security", "max-age=31536000");
  }
  // HTML が旧版と同じ ETag の場合も、キャッシュした画面へ CSP を届ける。
  if (
    (response.status === 304 || result.headers.get("content-type")?.includes("text/html")) &&
    !result.headers.has("content-security-policy")
  ) {
    result.headers.set("content-security-policy", contentSecurityPolicy(url));
  }
  return result;
}
