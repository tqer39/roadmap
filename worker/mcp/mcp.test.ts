// MCP サーバー（11 章の段 4 の受け入れ条件）: クライアントが発見 → 登録 → 認可 → 一覧と更新までできる。
// 読むだけのトークンでは書くツールが断られる。サインインは画面のセッション（AUTH_DB に直に作る）。

import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it } from "vitest";
import { PHASES } from "../../shared/types";
import { challenge } from "../auth/github";
import worker from "../index";
import { freshSample, makeSession, rows } from "../test/helpers";

const ORIGIN = "https://roadmap.test";
const REDIRECT = "http://127.0.0.1:33418/callback";
const fetchWorker = (input: RequestInfo | URL, init?: RequestInit) =>
  exports.default.fetch(new Request(input, { redirect: "manual", ...init }));

beforeEach(freshSample);

type Grant = { token: string; clientId: string };

/** MCP のクライアントがする、発見から認可までの流れ。トークンと client_id を返す。 */
async function authorize(
  login: "owner" | "helper" | "stranger",
  allowWrite: boolean,
  clientId?: string,
): Promise<Grant> {
  // 1. 認証なしの /mcp は 401 で、保護された資源のメタデータの場所を教える
  const first = await fetchWorker(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(first.status).toBe(401);
  const challengeHeader = first.headers.get("www-authenticate") ?? "";
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challengeHeader)?.[1] as string;
  expect(metadataUrl).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);

  // 2. 資源のメタデータ → 認可サーバーのメタデータ
  const resource = (await (await fetchWorker(metadataUrl)).json()) as {
    resource: string;
    authorization_servers: string[];
  };
  expect(resource.resource).toBe(`${ORIGIN}/mcp`);
  const as = (await (
    await fetchWorker(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)
  ).json()) as { authorization_endpoint: string; token_endpoint: string; registration_endpoint: string };

  // 3. 動的なクライアントの登録（clientId を渡せば、登録済みのクライアントで同意し直す）
  const reg = clientId
    ? { client_id: clientId }
    : ((await (
        await fetchWorker(as.registration_endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "test agent",
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: "none",
          }),
        })
      ).json()) as { client_id: string });

  // 4. 認可の要求（PKCE）。画面でサインインしていれば同意の画面が出る
  const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const url = new URL(as.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: reg.client_id,
    redirect_uri: REDIRECT,
    state: "s1",
    code_challenge: await challenge(verifier),
    code_challenge_method: "S256",
    resource: resource.resource,
    scope: "mcp:read mcp:write",
  }).toString();
  const signedOut = await fetchWorker(url);
  expect(signedOut.status).toBe(302);
  expect(signedOut.headers.get("location")).toMatch(/^\/login\?next=/);

  const session = await makeSession(login);
  const consent = await fetchWorker(url, { headers: { cookie: session } });
  if (login === "stranger") {
    expect(consent.status).toBe(302);
    throw new Error("not allowed");
  }
  expect(consent.status).toBe(200);
  expect(consent.headers.get("content-security-policy")).toContain("script-src 'self';");
  expect(consent.headers.get("content-security-policy")).not.toContain("form-action");
  expect(consent.headers.get("x-frame-options")).toBe("DENY");
  expect(consent.headers.get("strict-transport-security")).toBe("max-age=31536000");
  const html = await consent.text();
  expect(html).toContain("test agent");
  expect(html).toContain("127.0.0.1");
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] as string;
  const consentCookie = consent.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

  // 5. 同意 → クライアントへ code
  const session_ = /name="session" value="([^"]+)"/.exec(html)?.[1] as string;
  const form = new URLSearchParams({ handle, session: session_, decision: "approve" });
  if (allowWrite) form.append("scope", "mcp:write");
  const approved = await fetchWorker(url.origin + url.pathname, {
    method: "POST",
    headers: {
      cookie: `${session}; ${consentCookie}`,
      "content-type": "application/x-www-form-urlencoded",
      origin: ORIGIN,
    },
    body: form,
  });
  expect(approved.status).toBe(302);
  const back = new URL(approved.headers.get("location") as string);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("s1");

  // 6. code をトークンに換える
  const token = (await (
    await fetchWorker(as.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: back.searchParams.get("code") as string,
        redirect_uri: REDIRECT,
        client_id: reg.client_id,
        code_verifier: verifier,
        resource: resource.resource,
      }),
    })
  ).json()) as { access_token: string; scope: string };
  expect(token.scope.split(" ").sort()).toEqual(allowWrite ? ["mcp:read", "mcp:write"] : ["mcp:read"]);
  return { token: token.access_token, clientId: reg.client_id };
}

async function connect({ token }: Grant): Promise<Client> {
  const client = new Client({ name: "test agent", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: (input, init) => exports.default.fetch(new Request(input, init)),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

const json = (r: { content: unknown }) => JSON.parse((r.content as { text: string }[])[0].text);

describe("MCP サーバー", () => {
  it("取り組みを発見・追加し、全項目の取得と同じ操作 ID での再送ができる", async () => {
    const client = await connect(await authorize("owner", true));
    expect((await client.listTools()).tools.some((tool) => tool.name === "add_initiative")).toBe(true);
    const args = {
      id: "new-garden",
      title: "新しい庭",
      summary: "季節の野菜を育てる",
      environment: "共有環境",
      target: "2027-04-01",
      links: ["https://example.com/garden"],
    };
    expect((await client.callTool({ name: "add_initiative", arguments: args })).isError).toBe(true);
    const op_id = crypto.randomUUID();
    const first = await client.callTool({ name: "add_initiative", arguments: { op_id, ...args } });
    expect(first.isError).toBeFalsy();
    const again = await client.callTool({ name: "add_initiative", arguments: { op_id, ...args } });
    expect(json(again)).toEqual(json(first));
    expect(json(await client.callTool({ name: "show_initiative", arguments: { id: args.id } }))).toMatchObject(args);
    expect(await rows("SELECT * FROM initiatives WHERE id = ?", args.id)).toHaveLength(1);
    expect(await rows("SELECT * FROM events WHERE op_id = ?", op_id)).toHaveLength(1);
    const duplicate = await client.callTool({
      name: "add_initiative",
      arguments: { op_id: crypto.randomUUID(), ...args },
    });
    expect(duplicate.isError).toBe(true);
    for (const change of [
      { id: "日本語" },
      { target: "2027-02-30" },
      { environment: "bad\nname" },
      { title: " " },
      { unknown: true },
    ]) {
      expect(
        (
          await client.callTool({
            name: "add_initiative",
            arguments: { op_id: crypto.randomUUID(), ...args, id: "invalid", ...change },
          })
        ).isError,
      ).toBe(true);
    }
    expect(await rows("SELECT * FROM initiatives WHERE id = 'invalid'")).toEqual([]);
    const minimal = await client.callTool({
      name: "add_initiative",
      arguments: { op_id: crypto.randomUUID(), id: "minimal", title: "最小の取り組み" },
    });
    expect(minimal.isError).toBeFalsy();
    expect(json(minimal)).toMatchObject({ id: "minimal", summary: "" });
    await client.close();
  });

  it("読み取り権限だけでは取り組みの追加を拒否し、データを変えない", async () => {
    const client = await connect(await authorize("helper", false));
    const result = await client.callTool({
      name: "add_initiative",
      arguments: { op_id: crypto.randomUUID(), id: "new-garden", title: "庭", summary: "目的" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("mcp:write");
    expect(await rows("SELECT * FROM initiatives WHERE id = 'new-garden'")).toEqual([]);
    expect(await rows("SELECT * FROM events")).toEqual([]);
    await client.close();
  });

  it("工程の候補を発見し、読み取り・変更・未設定への解除を引き継げる", async () => {
    const client = await connect(await authorize("owner", true));
    const tool = (await client.listTools()).tools.find((t) => t.name === "set_phase");
    for (const phase of PHASES) expect(JSON.stringify(tool?.inputSchema)).toContain(JSON.stringify(phase));
    expect(JSON.stringify(tool?.inputSchema)).toContain('"null"');
    let task = json(await client.callTool({ name: "show_task", arguments: { id: "T-3" } }));
    for (const name of ["set_phase", "add_task"]) {
      const invalid = await client.callTool({
        name,
        arguments: {
          op_id: crypto.randomUUID(),
          ...(name === "set_phase"
            ? { id: task.id, version: task.version }
            : { initiative: "garden", title: "工程の不正な追加" }),
          phase: "未知",
        },
      });
      expect(invalid.isError).toBe(true);
    }
    expect(await rows("SELECT * FROM events")).toEqual([]);
    const status = task.status;
    for (const phase of ["設計", "実装", "検証", null]) {
      const changed = await client.callTool({
        name: "set_phase",
        arguments: { op_id: crypto.randomUUID(), id: task.id, version: task.version, phase },
      });
      expect(changed.isError).toBeFalsy();
      task = json(await client.callTool({ name: "show_task", arguments: { id: task.id } }));
      expect(task).toMatchObject({ phase, status });
    }
    await client.close();
  });

  it("子の追加・子孫の取得・付け替え・循環の拒否を引き継げる", async () => {
    const client = await connect(await authorize("owner", true));
    const invoke = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const child = json(
      await invoke("add_task", {
        op_id: crypto.randomUUID(),
        initiative: "trip",
        title: "子の引き継ぎ",
        parent: "T-6",
      }),
    );
    const show = async (id: string) => json(await invoke("show_task", { id, tree: true }));
    expect((await show("T-5")).tree).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: child.id, parent: "T-6", version: 1 })]),
    );
    const cycle = await invoke("set_parent", { op_id: crypto.randomUUID(), id: "T-5", version: 1, parent: child.id });
    expect(cycle.isError).toBe(true);
    expect(JSON.stringify(cycle.content)).toContain("parent が循環しています");
    expect((await show("T-5")).parent).toBeNull();
    expect(
      (await invoke("set_parent", { op_id: crypto.randomUUID(), id: child.id, version: 1, parent: "T-8" })).isError,
    ).toBeFalsy();
    expect((await show("T-8")).children).toEqual([child.id]);
    expect((await show("T-6")).children).toEqual([]);
    expect(
      (await invoke("set_parent", { op_id: crypto.randomUUID(), id: child.id, version: 2, parent: null })).isError,
    ).toBeFalsy();
    expect((await show(child.id)).parent).toBeNull();
    await client.close();
  });

  it("取り組みの題名と目的を、読んだ版を付けて変えられる", async () => {
    const client = await connect(await authorize("owner", true));
    const invoke = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const show = async () => json(await invoke("show_initiative", { id: "garden" }));
    const before = await show();
    const args = { op_id: crypto.randomUUID(), id: "garden", version: before.version, summary: "新しい目的" };
    const edited = json(await invoke("edit_initiative", args));
    expect(edited).toMatchObject({ title: before.title, summary: "新しい目的", version: before.version + 1 });
    expect(json(await invoke("edit_initiative", args))).toEqual(edited);
    const stale = await invoke("edit_initiative", { ...args, op_id: crypto.randomUUID() });
    expect(stale.isError).toBe(true);
    expect(JSON.stringify(stale.content)).toContain("version_conflict");
    // 範囲外の欄は、黙って捨てずに断る
    const extra = { ...args, op_id: crypto.randomUUID(), version: edited.version, status: "done" };
    expect((await invoke("edit_initiative", extra)).isError).toBe(true);
    expect(await show()).toMatchObject(edited);
    await client.close();

    const reader = await connect(await authorize("helper", false));
    const denied = await reader.callTool({
      name: "edit_initiative",
      arguments: { ...args, op_id: crypto.randomUUID(), version: edited.version },
    });
    expect(JSON.stringify(denied.content)).toContain("mcp:write");
    expect(await rows("SELECT * FROM events")).toHaveLength(1);
    await reader.close();
  });

  it("マイルストーンを一覧・追加・変更・削除できる", async () => {
    const client = await connect(await authorize("owner", true));
    const run = async (name: string, args: Record<string, unknown>) => {
      const out = await client.callTool({ name, arguments: args });
      expect(out.isError).toBeFalsy();
      return json(out);
    };
    const op_id = () => crypto.randomUUID();
    const added = await run("add_milestone", { op_id: op_id(), initiative: "trip", name: "出発", date: "2027-07-20" });
    const args = { op_id: op_id(), id: added.id, version: added.version, name: "帰宅" };
    const edited = await run("edit_milestone", args);
    expect(await run("list_milestones", { initiative: "trip" })).toEqual([edited]);
    expect(edited).toMatchObject({ name: "帰宅", date: "2027-07-20", version: 2 });
    await run("remove_milestone", { op_id: op_id(), id: added.id, version: 2 });
    expect(await run("list_milestones", { initiative: "trip" })).toEqual([]);
  });

  it("発見 → 登録 → 認可 → ツールの一覧・読む・書くまでできる", async () => {
    const grant = await authorize("owner", true);
    const client = await connect(grant);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(["list_tasks", "next_tasks", "show_task", "add_task", "claim", "handoff"]),
    );

    await env.DB.prepare("UPDATE tasks SET notes_body = ? WHERE id = 'T-3'").bind("長いメモ").run();
    const shown = json(await client.callTool({ name: "show_task", arguments: { id: "T-3" } }));
    expect(shown).toMatchObject({ id: "T-3", notes_body: "長いメモ" });

    const tasks = json(await client.callTool({ name: "list_tasks", arguments: { initiative: "garden" } }));
    expect(tasks.map((t: { id: string }) => t.id)).toEqual(["T-2", "T-3"]);

    const op_id = crypto.randomUUID();
    const updated = await client.callTool({
      name: "set_status",
      arguments: { op_id, id: "T-3", version: 1, status: "in_progress" },
    });
    expect(updated.isError).toBeFalsy();
    expect(json(updated)).toMatchObject({ id: "T-3", status: "in_progress", version: 2 });
    expect(await rows("SELECT actor, op FROM events WHERE op_id = ?", op_id)).toEqual([
      { actor: `github:1/mcp:${grant.clientId}`, op: "set_status" },
    ]);

    // 完了日は落とさずに操作の層へ渡す
    const added = await client.callTool({
      name: "add_task",
      arguments: {
        op_id: crypto.randomUUID(),
        initiative: "garden",
        title: "苗",
        status: "done",
        completed: "2026-04-01",
      },
    });
    expect(json(added)).toMatchObject({ status: "done", completed: "2026-04-01" });

    // 操作の層の検証もそのまま通る（版が違えば断る）
    const stale = await client.callTool({
      name: "block",
      arguments: { op_id: crypto.randomUUID(), id: "T-3", version: 1, reason: "x" },
    });
    expect(stale.isError).toBe(true);
    await client.close();
  });

  it("Linear が正本の欄は、直す先の Issue を示して断る", async () => {
    const link = "https://linear.app/example/issue/ABC-1/title";
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO notes VALUES ('T-3', '同期元: linear:id-1\nLinear ABC-1')"),
      env.DB.prepare("INSERT INTO task_links VALUES ('T-3', 99, ?)").bind(link),
    ]);
    const client = await connect(await authorize("owner", true));
    expect(client.getInstructions()).toContain("linear_managed");
    const args = { id: "T-3", version: 1 };
    const res = await client.callTool({
      name: "set_status",
      arguments: { op_id: crypto.randomUUID(), ...args, status: "done" },
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("linear_managed");
    expect(JSON.stringify(res.content)).toContain(link);
    const phase = await client.callTool({
      name: "set_phase",
      arguments: { op_id: crypto.randomUUID(), ...args, phase: "実装" },
    });
    expect(phase.isError).toBeFalsy();
    await client.close();
  });

  it("読むだけのトークンでは、読むツールは通り、書くツールは断られて何も変わらない", async () => {
    const client = await connect(await authorize("helper", false));
    expect((await client.callTool({ name: "show_task", arguments: { id: "T-3" } })).isError).toBeFalsy();
    const res = await client.callTool({
      name: "claim",
      arguments: { op_id: crypto.randomUUID(), id: "T-3", version: 1 },
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("mcp:write");
    expect(await rows("SELECT * FROM events")).toEqual([]);
    await client.close();
  });

  it("書くツールは op_id が要り、同じ op_id の送り直しは二重に書かず同じ結果を返す", async () => {
    const client = await connect(await authorize("owner", true));
    const args = { initiative: "garden", title: "再送のテスト" };
    const missing = await client.callTool({ name: "add_task", arguments: args });
    expect(missing.isError).toBe(true);

    const op_id = crypto.randomUUID();
    const first = await client.callTool({ name: "add_task", arguments: { op_id, ...args } });
    const again = await client.callTool({ name: "add_task", arguments: { op_id, ...args } });
    expect(first.isError).toBeFalsy();
    expect(json(again)).toEqual(json(first));
    expect(await rows("SELECT id FROM tasks WHERE title = ?", args.title)).toHaveLength(1);
    expect(await rows("SELECT op_id FROM ops WHERE op_id = ?", op_id)).toHaveLength(1);
    await client.close();
  });

  it("同じ名前を名乗る別のクライアントは別の主体で、ほかのクライアントの op_id を使えない", async () => {
    const a = await authorize("owner", true);
    const b = await authorize("owner", true);
    expect(a.clientId).not.toBe(b.clientId);
    const ca = await connect(a);
    const cb = await connect(b);
    const op_id = crypto.randomUUID();
    const args = { op_id, id: "T-3", version: 1 };
    expect((await ca.callTool({ name: "claim", arguments: args })).isError).toBeFalsy();
    const reused = await cb.callTool({ name: "claim", arguments: args });
    expect(reused.isError).toBe(true);
    expect(JSON.stringify(reused.content)).toContain("op_id_reused");
    expect(await rows("SELECT actor FROM events WHERE op_id = ?", op_id)).toEqual([
      { actor: `github:1/mcp:${a.clientId}` },
    ]);
    await ca.close();
    await cb.close();
  });

  it("GitHub で改名して同意し直しても、同じクライアントなら担当と op_id を引き継ぐ", async () => {
    const before = await authorize("owner", true);
    const c1 = await connect(before);
    const op_id = crypto.randomUUID();
    // 次にできるタスク（T-6）を取る
    const { version } = json(await c1.callTool({ name: "show_task", arguments: { id: "T-6" } }));
    const args = { op_id, id: "T-6", version };
    const claimed = await c1.callTool({ name: "claim", arguments: args });
    expect(claimed.isError).toBeFalsy();
    await c1.close();

    await env.AUTH_DB.prepare("UPDATE users SET login = 'owner-renamed' WHERE id = 1").run();
    const after = await authorize("owner", true, before.clientId);
    const c2 = await connect(after);
    const next = json(await c2.callTool({ name: "next_tasks", arguments: {} }));
    expect(next.map((t: { id: string }) => t.id)).toContain("T-6");
    const again = await c2.callTool({ name: "claim", arguments: args });
    expect(again.isError).toBeFalsy();
    expect(json(again)).toEqual(json(claimed));
    expect(await rows("SELECT actor FROM events WHERE op_id = ?", op_id)).toEqual([
      { actor: `github:1/mcp:${before.clientId}` },
    ]);
    await c2.close();
  });

  it("同意の画面を出した後にサインインが変わったら、渡さずにやり直させる", async () => {
    const reg = (await (
      await fetchWorker(`${ORIGIN}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "agent", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
      })
    ).json()) as { client_id: string };
    const url = new URL(`${ORIGIN}/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: REDIRECT,
      state: "s",
      code_challenge: await challenge("v".repeat(43)),
      code_challenge_method: "S256",
      resource: `${ORIGIN}/mcp`,
    }).toString();
    const page = await fetchWorker(url, { headers: { cookie: await makeSession("owner") } });
    const html = await page.text();
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] as string;
    const consentCookie = page.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    // 同じブラウザで helper に入り直してから、古いタブの「許可する」を送る
    const res = await fetchWorker(`${ORIGIN}/authorize`, {
      method: "POST",
      headers: {
        cookie: `${await makeSession("helper")}; ${consentCookie}`,
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
      },
      body: new URLSearchParams({ handle: field("handle"), session: field("session"), decision: "approve" }),
    });
    expect(res.status).toBe(409);
    expect(res.headers.get("location")).toBeNull();
  });

  it("同意の画面は、クライアントが名乗った名前をエスケープして出す", async () => {
    const reg = (await (
      await fetchWorker(`${ORIGIN}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: '<script>alert("x")</script>',
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: "none",
        }),
      })
    ).json()) as { client_id: string };
    const url = new URL(`${ORIGIN}/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: REDIRECT,
      state: "s",
      code_challenge: await challenge("v".repeat(43)),
      code_challenge_method: "S256",
      resource: `${ORIGIN}/mcp`,
    }).toString();
    const res = await fetchWorker(url, { headers: { cookie: await makeSession("owner") } });
    const html = await res.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&#60;script&#62;");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  it("許可の一覧に無い人には同意の画面を出さず、サインインへ戻す", async () => {
    await expect(authorize("stranger", true)).rejects.toThrow("not allowed");
  });

  const toolsList = (token: string, headers: Record<string, string> = {}) =>
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

  it("一覧から外した人のトークンは、その時点で /mcp に通らない", async () => {
    const grant = await authorize("helper", true);
    expect((await worker.fetch(toolsList(grant.token), env, createExecutionContext())).status).toBe(200);
    const without = { ...env, ALLOWED_GITHUB_LOGINS: "Owner:1" };
    expect((await worker.fetch(toolsList(grant.token), without, createExecutionContext())).status).toBe(403);
  });

  it("Origin が付いていて自分のオリジンと違えば断る", async () => {
    const grant = await authorize("helper", true);
    expect((await exports.default.fetch(toolsList(grant.token, { origin: "https://evil.example" }))).status).toBe(403);
    expect((await exports.default.fetch(toolsList(grant.token, { origin: ORIGIN }))).status).toBe(200);
  });
});
