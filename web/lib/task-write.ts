/** 応答を失った場合も、同じ要求を再送できるよう操作 ID と引数をまとめて保持する。 */
const OPS = [
  "add_initiative",
  "edit_initiative",
  "add_task",
  "set_parent",
  "add_milestone",
  "edit_milestone",
  "remove_milestone",
] as const;
export type TaskWrite = {
  op: (typeof OPS)[number];
  op_id: string;
  actor: string;
  /** 作成画面の保持と再送には、改名・再利用されない GitHub の ID を使う。 */
  userId?: number;
  args: Record<string, unknown>;
};

type Journal = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const key = (id: string) => `roadmap:hierarchy:${id}`;

/** パネルを閉じても、同じタブで戻れば結果不明の要求を再送できる。 */
export function pendingWrite(id: string, journal?: Journal): TaskWrite | null {
  try {
    const value: unknown = JSON.parse((journal ?? sessionStorage).getItem(key(id)) ?? "null");
    if (!value || typeof value !== "object") return null;
    const request = value as Partial<TaskWrite>;
    if (
      !request.op ||
      !OPS.includes(request.op) ||
      typeof request.op_id !== "string" ||
      typeof request.actor !== "string" ||
      !request.args ||
      typeof request.args !== "object"
    )
      return null;
    return request as TaskWrite;
  } catch {
    return null;
  }
}

export function rememberWrite(id: string, request: TaskWrite | null, journal?: Journal): void {
  if (request) (journal ?? sessionStorage).setItem(key(id), JSON.stringify(request));
  else {
    try {
      (journal ?? sessionStorage).removeItem(key(id));
    } catch {
      // 確定した要求が残っても、再送は Hub が前の結果を返す。
    }
  }
}

export class WriteError extends Error {
  constructor(
    message: string,
    readonly confirmed: boolean,
    /** 直す先（Linear の Issue など）。 */
    readonly url: string | null = null,
  ) {
    super(message);
  }
}

export async function writeTask(request: TaskWrite, send: typeof fetch = fetch): Promise<void> {
  const session = await send("/api/session", { credentials: "same-origin" });
  // 再送前のサインイン失敗では、前回の操作の成否は確定しない。
  if (!session.ok) throw new WriteError("サインインを確認してから同じ内容を再送してください", false);
  const { csrf, login, userId } = (await session.json()) as { csrf: string | null; login: string; userId?: number };
  // Hub の再送照合はログイン名も使う。改名後は前の結果を新規作成扱いにしない。
  if (request.userId !== undefined && userId !== request.userId)
    throw new WriteError("保存を始めた利用者と異なります。元の利用者でボードの結果を確認してください", false);
  if (login !== request.actor)
    throw new WriteError(
      "保存時とログイン名が異なります。ボードで保存済みか確かめ、保留を解除してから必要な追加だけやり直してください",
      false,
    );
  if (!csrf) throw new WriteError("画面からサインインして同じ内容を再送してください", false);
  const response = await send(`/api/ops/${request.op}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify({ op_id: request.op_id, args: request.args }),
  });
  if (response.ok) return;
  const payload: unknown = await response.json().catch(() => null);
  const body = (payload && typeof payload === "object" ? payload : {}) as {
    message?: string;
    error?: string;
    url?: string;
  };
  // 認証・保守など Hub の再送照合より手前の拒否では、前回の送信の成否は分からない。
  const confirmed =
    !(request.userId !== undefined && body.error === "op_id_reused") &&
    [
      "invalid",
      "not_found",
      "version_conflict",
      "conflict",
      "linear_managed",
      "op_aborted",
      "op_id_reused",
      "write_failed",
    ].includes(body.error ?? "");
  throw new WriteError(
    request.userId !== undefined && body.error === "op_id_reused"
      ? "操作 ID の照合を確認できません。ボードで保存済みか確かめ、保留を解除してから必要な追加だけやり直してください"
      : body.error === "version_conflict"
        ? `${body.message ?? "版が違います"}。読み直してからやり直してください`
        : (body.message ?? `HTTP ${response.status}`),
    confirmed,
    typeof body.url === "string" ? body.url : null,
  );
}
