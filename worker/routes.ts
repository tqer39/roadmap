/** SPA のフォールバックに渡さず、アプリと OAuthProvider が受ける道。 */
export const WORKER_FIRST = [
  "/api/*",
  "/mcp",
  "/mcp/*",
  "/login",
  "/logout",
  "/oauth/*",
  "/authorize",
  "/token",
  "/register",
  "/.well-known/*",
] as const;

export const isAppPath = (path: string) =>
  WORKER_FIRST.some((route) => (route.endsWith("/*") ? path.startsWith(route.slice(0, -1)) : path === route));
