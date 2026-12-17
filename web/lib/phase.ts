import type { Task } from "../../shared/types";

export class PhaseSaveError extends Error {
  constructor(
    message: string,
    public readonly retrySame: boolean,
  ) {
    super(message);
  }
}

export async function readTask(id: string): Promise<Task> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(id)}`, { credentials: "same-origin" });
  if (!response.ok) throw new Error("最新の工程を読めませんでした。サインインと接続を確認してください。");
  return response.json() as Promise<Task>;
}

/** 応答を失ったときも、同じ操作を二重に書かずに再送できるよう要求を保持する。 */
export function phaseChange(task: Task, phase: string | null) {
  return { op_id: crypto.randomUUID(), args: { id: task.id, version: task.version, phase } };
}

export async function savePhase(change: ReturnType<typeof phaseChange>): Promise<Task> {
  const session = await fetch("/api/session", { credentials: "same-origin" });
  if (!session.ok)
    throw new PhaseSaveError("セッションを確認できませんでした。サインインと接続を確認して再送してください。", true);
  const { csrf } = (await session.json()) as { csrf: string };
  const response = await fetch("/api/ops/set_phase", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(change),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
    if (response.status === 401 || response.status === 403) {
      throw new PhaseSaveError("サインインと書き込みの権限を確認してから、同じ操作を再送してください。", true);
    }
    if (body?.error === "version_conflict") {
      throw new PhaseSaveError("ほかの更新と競合しました。最新の工程を読み直してください。", false);
    }
    if (body?.error === "op_aborted" || body?.error === "write_failed") {
      throw new PhaseSaveError("操作が中止されました。もう一度保存すると新しい操作でやり直します。", false);
    }
    if (body?.error === "maintenance") {
      // 認証・保守は操作の照合より前に断るため、再送より前の要求の成否は確定できない。
      throw new PhaseSaveError("保守のため書き込みを止めています。再開後に同じ操作を再送してください。", true);
    }
    if (response.status < 500) {
      throw new PhaseSaveError(body?.message ?? "保存を断られました。最新の工程を読み直してください。", false);
    }
    throw new PhaseSaveError(
      "保存を確認できませんでした。同じ操作を再送するか、最新の工程を読み直してください。",
      true,
    );
  }
  return response.json() as Promise<Task>;
}
