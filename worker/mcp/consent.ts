// MCP の OAuth の同意の画面（/authorize。設計書 6.2）。画面と同じ GitHub のセッションと許可の一覧で
// 確かめてから、workers-oauth-provider にトークンを出させる。フォームは handle だけを運び、認可の要求は
// ライブラリがサーバー側に持つ（フォームから書き換えられない）。同意のハンドルが結び付くのはブラウザなので、
// 画面を出したときのセッションも csrf で結び付け、送るときに同じセッションかを確かめる。
import { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Context } from "hono";
import { sessionPrincipal } from "../auth";
import { contentSecurityPolicy } from "../security";
import { MCP_READ, MCP_WRITE, type McpProps } from "./server";

type C = Context<{ Bindings: Cloudflare.Env }>;

const helpers = (c: C) => (c.env as unknown as { OAUTH_PROVIDER: OAuthHelpers }).OAUTH_PROVIDER;
const esc = (v: string) => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers?: Headers) {
  const h = headers ?? new Headers();
  h.set("content-type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
      `<title>${esc(title)}</title><body style="font-family:sans-serif;max-width:36rem;margin:2rem auto">${body}</body></html>`,
    { status, headers: h },
  );
}

/** 失敗の扱い（ライブラリの consent-page.md の表）: 確かめたクライアントにだけ戻し、それ以外は画面に出す。 */
function handleError(e: unknown): Response {
  if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
  if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
    const message = e instanceof AuthorizationError ? e.description : "このアプリを確かめられませんでした";
    return page("認可できません", `<p>${esc(message)}</p>`, 400);
  }
  throw e;
}

export async function authorizePage(c: C): Promise<Response> {
  const p = await sessionPrincipal(c);
  if (!p) return c.redirect(`/login?next=${encodeURIComponent(c.req.url)}`);
  try {
    const oauth = helpers(c);
    const request = await oauth.parseAuthRequest(c.req.raw);
    const d = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    const who = d.clientDomain
      ? `<strong>${esc(d.clientDomain)}</strong> が公開しているアプリです。`
      : "このアプリは自分で名乗っています（名前は確かめられていません）。";
    const local = d.redirectIsLoopback
      ? "<p><strong>あなたのコンピューターの中のアプリに権限を渡します。</strong>今そのアプリからサインインを始めたときだけ続けてください。</p>"
      : "";
    const body = `<h1>${esc(d.clientName)} に roadmap を使わせますか</h1>
<p>${esc(p.login)} としてサインインしています。${who}権限は <strong>${esc(d.redirectHost)}</strong> に渡ります。</p>${local}
<form method="post">
<input type="hidden" name="handle" value="${esc(consent.handle)}">
<input type="hidden" name="session" value="${esc(p.csrf ?? "")}">
<p><label><input type="checkbox" checked disabled> 読む（${MCP_READ}）</label><br>
<label><input type="checkbox" name="scope" value="${MCP_WRITE}"> 書く（${MCP_WRITE}: タスクの追加・更新）</label></p>
<p><button name="decision" value="approve">許可する</button> <button name="decision" value="deny">断る</button></p>
</form>`;
    consent.headers.set("content-security-policy", contentSecurityPolicy(new URL(c.req.url), true));
    return page(`${d.clientName} の認可`, body, 200, consent.headers);
  } catch (e) {
    return handleError(e);
  }
}

export async function authorizeDecision(c: C): Promise<Response> {
  const p = await sessionPrincipal(c);
  if (!p) return page("サインインしてください", "<p>サインインの期限が切れました。もう一度始めてください。</p>", 401);
  try {
    const oauth = helpers(c);
    const form = await c.req.formData();
    const handle = String(form.get("handle") ?? "");
    // 画面を出した後にサインインし直した（別の人になったかもしれない）なら、何も渡さずにやり直させる。
    if (!p.csrf || form.get("session") !== p.csrf) {
      return page(
        "やり直してください",
        "<p>この画面を出した後にサインインが変わりました。アプリからもう一度始めてください。</p>",
        409,
      );
    }
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    // 読むは常に。書くは選んだときだけ。
    const scope = [MCP_READ, ...(form.getAll("scope").includes(MCP_WRITE) ? [MCP_WRITE] : [])];
    const approved = await oauth.approveConsent(c.req.raw, handle, { scope });
    const props: McpProps = { userId: p.userId, login: p.login, clientId: approved.request.clientId };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: String(p.userId),
      metadata: { login: p.login },
      scope: approved.request.scope,
      props,
    });
    approved.headers.set("location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    return handleError(e);
  }
}
