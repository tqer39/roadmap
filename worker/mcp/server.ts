// MCP サーバー（設計書 3.2）。ツールは CLI のコマンドと 1 対 1 で、中身は操作の層と Hub を呼ぶだけ。
// /mcp の前で workers-oauth-provider がトークンを確かめ、ctx.props（同意の画面で入れたもの）と
// ctx.auth（トークンの範囲）を渡してくる。
import type { OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PHASES } from "../../shared/types";
import { permit } from "../auth";
import type { Outcome } from "../hub/hub";
import { notesBody } from "../ops/history";
import { loadModel } from "../ops/model";
import { initiativeSummaries, listTasks, nextTasks, showInitiative, showTask } from "../ops/read";

export const MCP_READ = "mcp:read";
export const MCP_WRITE = "mcp:write";

/**
 * 同意の画面で completeAuthorization に渡し、トークンごとに戻ってくる値。クライアントは名前（自己申告で
 * 重なりうる）ではなく、登録で振られた client_id で区別する。
 */
export type McpProps = { userId: number; login: string; clientId: string };

type Ctx = { env: Cloudflare.Env; actor: string; canWrite: boolean };

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });
const failure = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

const id = z.string().describe("タスクの id（T-<番号>）");
const version = z.number().int().describe("読んだときの版（show_task や list_tasks の version）");
const milestoneId = z.string().describe("マイルストーンの id（M-<番号>）");
const milestoneVersion = z.number().int().describe("読んだときの版（list_milestones の version）");
const opId = z
  .string()
  .uuid()
  .describe("やり直しで二重に書かないための UUID（必須）。応答が届かず送り直すときは同じ値を使う");
const nullableText = z.string().nullable().optional();
const completed = z.string().optional().describe("完了日（YYYY-MM-DD）。done・canceled だけ。省くと今日");
const phase = z.enum(PHASES).describe(`工程（${PHASES.join(" → ")}）。status とは独立`);
const workspace = z.object({ repo: z.string(), branch: z.string(), path: z.string().optional() });

/** 書くツールの引数。工程の候補を公開し、操作の層でもすべての値を検証する。 */
const WRITE_TOOLS: Record<string, { description: string; input: z.ZodRawShape }> = {
  add_initiative: {
    description: "取り組みを追加する。id は英小文字・数字・ハイフンの slug。同じ op_id で安全に再送できる",
    input: {
      id: z.string(),
      title: z.string(),
      summary: z.string().optional(),
      status: z.string().optional(),
      environment: z.string().optional(),
      target: z.string().optional(),
      links: z.array(z.string()).optional(),
    },
  },
  edit_initiative: {
    description: "取り組みの題名と目的を変える（渡したものだけ）。id は変えられない",
    input: {
      id: z.string().describe("取り組みの id"),
      version: z.number().int().describe("読んだときの版（show_initiative や list_initiatives の version）"),
      title: z.string().optional(),
      summary: z.string().optional().describe("目的"),
    },
  },
  add_task: {
    description: "タスクを追加する。parent に親タスクの id を付けると子を作る（取り組みは別でもよい）",
    input: {
      initiative: z.string(),
      title: z.string(),
      status: z.string().optional(),
      depends_on: z.array(z.string()).optional(),
      parent: z.string().optional(),
      blocked_reason: z.string().optional(),
      environment: z.string().optional(),
      phase: phase.optional(),
      start: z.string().optional(),
      due: z.string().optional(),
      estimate: z.number().int().optional(),
      links: z.array(z.string()).optional(),
      handoff: z
        .object({ context: z.string().optional(), next_step: z.string().optional(), workspace: workspace.optional() })
        .optional(),
      notes: z.string().optional(),
      completed,
    },
  },
  set_status: { description: "状態を変える", input: { id, version, status: z.string(), completed } },
  block: { description: "人・外部待ちの理由を付ける", input: { id, version, reason: z.string() } },
  unblock: { description: "待ちの理由を外す", input: { id, version } },
  depend: {
    description: "依存を足す（remove で外す）",
    input: { id, version, deps: z.array(z.string()), remove: z.boolean().optional() },
  },
  set_parent: {
    description: "親を付け替える（null で外す）。子孫はそのまま保持し、循環は断る",
    input: { id, version, parent: z.string().nullable() },
  },
  set_phase: {
    description: "工程を設定する（null で未設定に戻す。状態・依存は変えない）",
    input: { id, version, phase: phase.nullable() },
  },
  schedule: {
    description: "開始日・期限・見積もり日数を設定する（clear で消す）",
    input: {
      id,
      version,
      start: z.string().optional(),
      due: z.string().optional(),
      estimate: z.number().int().optional(),
      clear: z.array(z.enum(["start", "due", "estimate"])).optional(),
    },
  },
  handoff: {
    description: "引き継ぎ（なぜ・次の一手・作業の場所）を書く。null で消す",
    input: { id, version, context: nullableText, next_step: nullableText, workspace: workspace.nullable().optional() },
  },
  claim: { description: "担当を取る（担当が空のときだけ）", input: { id, version } },
  link: {
    description: "タスクか取り組みにリンクを足す（取り組みには version は要らない）",
    input: { id: z.string(), version: version.optional(), urls: z.array(z.string()) },
  },
  add_milestone: {
    description: "マイルストーン（取り組みの節目）を追加する。日付は YYYY-MM-DD",
    input: { initiative: z.string(), name: z.string(), date: z.string() },
  },
  edit_milestone: {
    description: "マイルストーンの名前・日付・取り組みを変える（渡したものだけ）",
    input: {
      id: milestoneId,
      version: milestoneVersion,
      initiative: z.string().optional(),
      name: z.string().optional(),
      date: z.string().optional(),
    },
  },
  remove_milestone: { description: "マイルストーンを消す", input: { id: milestoneId, version: milestoneVersion } },
};

function server(ctx: Ctx): McpServer {
  const s = new McpServer(
    { name: "roadmap", version: "0.1.0" },
    {
      instructions:
        "notes に「同期元: linear:」があるタスクは Linear が正本です。題名・状態・期限と、Issue どうしの依存・親子は、" +
        "ここでは変えられません（linear_managed）。返された Issue を Linear で変えてください。" +
        "開始日・見積もり・工程・待ちの理由・引き継ぎは、ここで書きます。",
    },
  );
  const model = () => loadModel(ctx.env.DB);

  s.registerTool("list_initiatives", { description: "取り組みの一覧と進み具合", inputSchema: z.object({}) }, async () =>
    text(initiativeSummaries(await model())),
  );
  s.registerTool(
    "show_initiative",
    {
      description: "取り組み 1 件とそのタスク",
      inputSchema: z.object({ id: z.string(), all: z.boolean().optional() }),
    },
    async (a) => text(showInitiative(await model(), a.id, { all: a.all })),
  );
  s.registerTool(
    "list_milestones",
    {
      description: "マイルストーンの一覧（日付の早い順）",
      inputSchema: z.object({ initiative: z.string().optional() }),
    },
    async (a) =>
      text([...(await model()).milestones.values()].filter((x) => !a.initiative || x.initiative === a.initiative)),
  );
  s.registerTool(
    "list_tasks",
    {
      description: "タスクの一覧（既定では done・canceled を除く）",
      inputSchema: z.object({
        initiative: z.string().optional(),
        status: z.array(z.string()).optional(),
        all: z.boolean().optional(),
        stuck: z.boolean().optional(),
      }),
    },
    async (a) => text(listTasks(await model(), a)),
  );
  s.registerTool(
    "next_tasks",
    {
      description: "次にできるタスク（依存が全部 done、待ちの理由なし、担当が空か自分）",
      inputSchema: z.object({ initiative: z.string().optional() }),
    },
    async (a) => text(nextTasks(await model(), a, ctx.actor)),
  );
  s.registerTool(
    "show_task",
    {
      description:
        "タスク 1 件。children は直接の子の id、tree=true で完了・別取り組みも含む全子孫を番号順の深さ優先で返す。parent と version で階層を引き継げる。notes_body は長いメモの本文",
      inputSchema: z.object({ id, tree: z.boolean().optional() }),
    },
    async (a) => {
      const task = showTask(await model(), a.id, { tree: a.tree });
      return text({ ...task, notes_body: await notesBody(ctx.env.DB, task.id) });
    },
  );

  for (const [name, tool] of Object.entries(WRITE_TOOLS)) {
    const shape = { op_id: opId, ...tool.input };
    s.registerTool(
      name,
      {
        description: tool.description,
        inputSchema: name.endsWith("_initiative") ? z.strictObject(shape) : z.object(shape),
      },
      async (input: Record<string, unknown>) => {
        // 読むだけのトークンでは書けない（同意の画面で mcp:write を選ばなかったもの）。
        if (!ctx.canWrite) return failure(`${name} には ${MCP_WRITE} の権限が要ります`);
        const { op_id, ...args } = input;
        const hub = ctx.env.HUB.get(ctx.env.HUB.idFromName("hub"));
        // RPC の戻り値の型は unknown の result を落とすので、Hub の Outcome として読む。
        const out = (await hub.apply({
          op: name,
          args,
          op_id: String(op_id),
          actor: ctx.actor,
        })) as unknown as Outcome;
        if (out.ok) return text(out.result);
        return failure(`${out.error}: ${out.message}`);
      },
    );
  }
  return s;
}

/** 主体のために作ったサーバーで、1 回の要求を処理する。 */
export const mcpApiHandler = {
  async fetch(request: Request, env: Cloudflare.Env, ctx: OAuthResourceContext<McpProps>): Promise<Response> {
    const props = ctx.props;
    // 許可の一覧は要求ごとに見る（外した人のトークンは、その時点で使えなくする。設計書 6.2）。
    if (!permit(env, props.userId)) {
      return Response.json({ error: "forbidden", message: "この roadmap を使えません" }, { status: 403 });
    }
    // MCP の仕様: Origin が付いていれば自分のオリジンと一致すること（設計書 6.3）。
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(request.url).origin) {
      return Response.json({ error: "forbidden", message: "Origin が違います" }, { status: 403 });
    }
    const c: Ctx = {
      env,
      // 担当や再送の照合に使う主体。GitHub の id と client_id で作り、改名しても変わらない。同じ人が
      // 許可した別のクライアントは別の主体になる。login は同意の画面に出すだけ。
      actor: `github:${props.userId}/mcp:${props.clientId}`,
      canWrite: ctx.auth.scope.includes(MCP_WRITE),
    };
    return createMcpHandler(() => server(c), { responseMode: "json" }).fetch(request);
  },
};
