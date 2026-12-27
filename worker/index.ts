import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { type Context, Hono } from "hono";
import { type Board, PHASES } from "../shared/types";
import {
  type AuthEnv,
  callback,
  issueToken,
  liveSession,
  login,
  logout,
  requireAuth,
  revoke,
  session,
  tokens,
} from "./auth";
import { authConfigurationError } from "./auth/config";
import { type Hub, LIVE_HEADERS, localDate, type Outcome } from "./hub/hub";
import { authorizeDecision, authorizePage } from "./mcp/consent";
import { MCP_READ, MCP_WRITE, mcpApiHandler } from "./mcp/server";
import { OpError } from "./ops/fields";
import { notesBody, taskEvents } from "./ops/history";
import { loadModel } from "./ops/model";
import { initiativeSummaries, listTasks, nextTasks, showInitiative, showTask } from "./ops/read";
import { isAppPath } from "./routes";
import { httpsRedirect, securityHeaders } from "./security";

export { Hub } from "./hub/hub";

type C = Context<AuthEnv>;

const app = new Hono<AuthEnv>();

app.use("*", async (c, next) => {
  const error = authConfigurationError(c.req.raw, c.env);
  if (error) return error;
  await next();
});

/** 書き込みはすべて Hub を通す（設計書 4.1）。Hub は 1 つだけ。 */
const hub = (c: C): DurableObjectStub<Hub> => c.env.HUB.get(c.env.HUB.idFromName("hub"));

/** `roadmap sync` が書き込みに付ける見出し（src/roadmap/api.py と揃える）。 */
const SYNC_HEADER = "roadmap-sync";

/** 操作する主体（認証した情報から決める。自己申告は使わない。設計書 3.3）。 */
const actor = (c: C) => c.get("principal").actor;

function reply<T>(c: C, out: Outcome<T>) {
  if (!out.ok) {
    const { error, message, url } = out;
    return c.json({ error, message, ...(url ? { url } : {}) }, out.status as 400);
  }
  if (out.replayed) c.header("roadmap-replayed", "true");
  return c.json(out.result as object);
}

app.onError((e, c) => {
  if (e instanceof OpError) return c.json({ error: e.code, message: e.message }, e.status);
  console.error(e);
  return c.json({ error: "internal", message: "サーバーの中で失敗しました" }, 500);
});

// --- サインイン（証明を作る道。設計書 6.3） ---

app.get("/login", login);
app.get("/oauth/callback", callback);
app.post("/logout", logout);

// MCP の OAuth の同意の画面（/token・/register・/.well-known/* は OAuthProvider が受ける）
app.get("/authorize", authorizePage);
app.post("/authorize", authorizeDecision);

// 画面への知らせ（WebSocket）。Cookie だけを受けるので、/api/* の認可より前に置く（設計書 6.3）。
app.get("/api/live", async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "invalid", message: "WebSocket でつないでください" }, 426);
  }
  const live = await liveSession(c);
  if ("status" in live) {
    return c.json({ error: live.status === 401 ? "unauthorized" : "forbidden", message: "つなげません" }, live.status);
  }
  // 利用者の見出しは渡さず、確かめた値だけを載せた新しい要求にする。
  const headers = new Headers({
    upgrade: "websocket",
    [LIVE_HEADERS.session]: live.session,
    [LIVE_HEADERS.user]: String(live.userId),
  });
  return hub(c).fetch(new Request("https://hub/live", { headers }));
});

// /api/* はすべて認証と認可を通す。
app.use("/api/*", requireAuth);

app.get("/api/session", session);
app.get("/api/tokens", tokens);
app.post("/api/tokens", issueToken);
app.delete("/api/tokens/:id", revoke);
app.post("/api/sample", async (c) => reply(c, await hub(c).loadSample()));

// --- 読む ---

/** 画面が 1 回で読む全体。画面は /api/live の知らせを受けるたびにこれを取り直す。 */
app.get("/api/board", async (c) => {
  const m = await loadModel(c.env.DB);
  const board: Board = {
    today: localDate(new Date(), (c.env as OptionalVars).TIME_ZONE),
    me: actor(c),
    writable: c.get("principal").scope === "write",
    phases: [...PHASES],
    initiatives: [...m.initiatives.values()],
    tasks: [...m.tasks.values()],
    milestones: [...m.milestones.values()],
  };
  return c.json(board);
});

const flag = (c: C, key: string) => ["1", "true"].includes(c.req.query(key) ?? "");

app.get("/api/initiatives", async (c) => c.json(initiativeSummaries(await loadModel(c.env.DB))));

app.get("/api/initiatives/:id", async (c) =>
  c.json(showInitiative(await loadModel(c.env.DB), c.req.param("id"), { all: flag(c, "all") })),
);

app.get("/api/milestones", async (c) => c.json([...(await loadModel(c.env.DB)).milestones.values()]));

app.get("/api/tasks", async (c) =>
  c.json(
    listTasks(await loadModel(c.env.DB), {
      initiative: c.req.query("initiative"),
      status: c.req.queries("status"),
      all: flag(c, "all"),
      stuck: flag(c, "stuck"),
    }),
  ),
);

app.get("/api/tasks/:id/events", async (c) => c.json(await taskEvents(c.env.DB, c.req.param("id"))));

app.get("/api/tasks/:id", async (c) => {
  const task = showTask(await loadModel(c.env.DB), c.req.param("id"), { tree: flag(c, "tree") });
  return c.json({ ...task, notes_body: await notesBody(c.env.DB, task.id) });
});

app.get("/api/next", async (c) =>
  c.json(nextTasks(await loadModel(c.env.DB), { initiative: c.req.query("initiative") }, actor(c))),
);

// --- 書く ---

async function body(c: C): Promise<Record<string, unknown>> {
  const b: unknown = await c.req.json().catch(() => null);
  if (!b || typeof b !== "object" || Array.isArray(b))
    throw new OpError(400, "本文は JSON のオブジェクトにしてください");
  return b as Record<string, unknown>;
}

app.post("/api/ops/:op", async (c) => {
  const who = actor(c);
  const b = await body(c);
  return reply(
    c,
    await hub(c).apply({
      op: c.req.param("op"),
      args: b.args,
      op_id: String(b.op_id ?? ""),
      actor: who,
      // 権限ではなく、うっかり書き換えるのを防ぐための目印。トークンで動く同期だけが付け、画面からは受けない。
      sync: c.req.header(SYNC_HEADER) === "1" && !c.get("principal").csrf,
    }),
  );
});

// --- 保守のモード（設計書 4.2。管理者だけ） ---

app.get("/api/admin/maintenance", async (c) => c.json(await hub(c).status()));

app.post("/api/admin/maintenance/:action", async (c) => {
  const who = actor(c);
  const b = await body(c);
  const w = String(b.work_id ?? "");
  const h = hub(c);
  switch (c.req.param("action")) {
    case "close":
      return reply(c, await h.close(w));
    case "open":
      return reply(c, await h.open(w));
    case "release":
      return reply(c, await h.release(w));
    case "takeover":
      return reply(c, await h.takeover(String(b.from ?? ""), w, who));
    default:
      return c.json({ error: "not_found" }, 404);
  }
});

app.notFound((c) => c.json({ error: "not_found" }, 404));

export { app };

/**
 * /mcp と MCP の OAuth（設計書 3.2・6.3）。資源の URL は絶対 URL で要るが、デプロイ先のホストは
 * 前もって分からない（デプロイボタンで立てる人ごとに違う）ので、要求のオリジンごとに作って持つ。
 */
const providers = new Map<string, OAuthProvider<Cloudflare.Env>>();
function provider(origin: string): OAuthProvider<Cloudflare.Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Cloudflare.Env>({
      apiRoute: "/mcp",
      apiHandler: mcpApiHandler as never,
      defaultHandler: app as never,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      scopesSupported: [MCP_READ, MCP_WRITE],
      requiredScopes: [MCP_READ],
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: "roadmap" },
    });
    providers.set(origin, p);
  }
  return p;
}

export default {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext) {
    const redirect = httpsRedirect(request);
    if (redirect) return redirect;
    const url = new URL(request.url);
    // OAuthProvider が直接受ける MCP・token も、アプリと同じ設定検査を通す。
    if (isAppPath(url.pathname)) {
      const error = authConfigurationError(request, env);
      if (error) return securityHeaders(error, url);
    }
    const response = isAppPath(url.pathname)
      ? await provider(url.origin).fetch(request, env, ctx)
      : await env.ASSETS.fetch(request);
    return securityHeaders(response, url);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
